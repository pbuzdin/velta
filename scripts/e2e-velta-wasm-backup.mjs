// #331: wasm backup import/export without sqlcipher_export.
// Headless Chromium, same harness as smoke-velta-wasm.mjs. No relay.
// Checks: a passphrase is refused with a clear error; a SQLCipher-looking
// payload is refused; failed imports (future backup_version, DB without config
// table) leave the prior live DB rows and open pool untouched; a plaintext
// SQLite tar is attempted without the "no such function: sqlcipher_export" crash.
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'

const root = process.env.PACKAGE_ROOT
  ? process.env.PACKAGE_ROOT
  : fileURLToPath(new URL('../packages/velta-wasm', import.meta.url))
// Bound each RPC inside page.evaluate: a core task panic/abort without a
// reply otherwise leaves page.evaluate awaiting forever (no Playwright
// timeout applies to an async function that never settles).
const RPC_TIMEOUT_MS = 90_000
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
}

const dir = await mkdtemp(join(tmpdir(), 'velta-backup-331-'))
const py = `
import sqlite3, tarfile, os
from pathlib import Path
base = Path(${JSON.stringify(dir)})
db = base / "dc_database_backup.sqlite"
con = sqlite3.connect(db)
con.execute("CREATE TABLE config (keyname TEXT PRIMARY KEY, value TEXT)")
con.execute("INSERT INTO config VALUES ('backup_version', '2')")
con.commit()
con.close()
plain = base / "plain.tar"
with tarfile.open(plain, "w", format=tarfile.USTAR_FORMAT) as t:
    t.add(db, arcname="dc_database_backup.sqlite")
enc = base / "encrypted.tar"
blob = base / "enc.sqlite"
blob.write_bytes(os.urandom(64) + b"not-sqlite")
with tarfile.open(enc, "w", format=tarfile.USTAR_FORMAT) as t:
    t.add(blob, arcname="dc_database_backup.sqlite")

# Valid SQLite header but future backup_version and foreign displayname: must
# fail version check in staging without touching live pool or live config.
future_db = base / "future_inner.sqlite"
fc = sqlite3.connect(future_db)
fc.execute("CREATE TABLE config (keyname TEXT PRIMARY KEY, value TEXT)")
fc.execute("INSERT INTO config VALUES ('backup_version', '999999')")
fc.execute("INSERT INTO config VALUES ('displayname', 'Foreign Backup Name')")
fc.commit()
fc.close()
fut = base / "future.tar"
with tarfile.open(fut, "w", format=tarfile.USTAR_FORMAT) as t:
    t.add(future_db, arcname="dc_database_backup.sqlite")

# Valid SQLite header, no config table: fails staging queries after import.
nocfg_db = base / "nocfg_inner.sqlite"
nc = sqlite3.connect(nocfg_db)
nc.execute("CREATE TABLE other_tbl (x TEXT)")
nc.execute("INSERT INTO other_tbl VALUES ('x')")
nc.commit()
nc.close()
nocfg = base / "nocfg.tar"
with tarfile.open(nocfg, "w", format=tarfile.USTAR_FORMAT) as t:
    t.add(nocfg_db, arcname="dc_database_backup.sqlite")
print("ok")
`
const built = spawnSync('python3', ['-c', py], { encoding: 'utf8' })
if (built.status !== 0) {
  console.error('FAIL: could not build fixture tars:', built.stderr || built.stdout)
  process.exit(2)
}
const plainTar = await readFile(join(dir, 'plain.tar'))
const encTar = await readFile(join(dir, 'encrypted.tar'))
const futureTar = await readFile(join(dir, 'future.tar'))
const nocfgTar = await readFile(join(dir, 'nocfg.tar'))

const server = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    const path = normalize(join(root, urlPath))
    if (!path.startsWith(root)) throw new Error('traversal')
    const data = await readFile(path)
    res.setHeader('content-type', types[extname(path)] ?? 'application/octet-stream')
    res.end(data)
  } catch {
    res.statusCode = 404
    res.end('not found')
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const launch = process.env.CHROMIUM_BIN
  ? { executablePath: process.env.CHROMIUM_BIN }
  : {}
const browser = await chromium.launch(launch)
const page = await browser.newPage()
page.on('console', (m) => {
  const t = m.text()
  if (/error|warn|panic|failed|Failed|sqlcipher/i.test(t)) console.log('[page]', t.slice(0, 500))
})
page.on('pageerror', (e) => console.error('[pageerror]', e.message))

let failed = false

try {
  await page.goto(`http://127.0.0.1:${port}/example/index.html`)
  await page.waitForFunction(() => window.__systemInfo || window.__bootError, null, {
    timeout: 180_000,
  })
  const bootErr = await page.evaluate(() => window.__bootError)
  if (bootErr) throw new Error(`boot failed: ${bootErr}`)
  console.log('core booted; running backup import cases…')

  const result = await page.evaluate(async ({ plain, enc, future, nocfg, rpcTimeoutMs }) => {
    const rpcOnce = (method, params) => {
      let timer
      return Promise.race([
        window.rpc.request(method, params),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${rpcTimeoutMs} ms`)), rpcTimeoutMs)
        }),
      ]).finally(() => clearTimeout(timer))
    }
    const rpc = (method, params) =>
      rpcOnce(method, params).catch((e) => {
        const msg = e?.message || (typeof e === 'string' ? e : JSON.stringify(e))
        const err = new Error(`${method}: ${msg}`)
        err.cause = e
        throw err
      })
    const writeTar = (path, b64) => {
      const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      window.core.fs_mkdirp(path.slice(0, path.lastIndexOf('/')) || '/')
      window.core.fs_write(path, bin)
    }
    const collect = (e) => {
      const s = e?.message || (typeof e === 'string' ? e : JSON.stringify(e))
      return s
    }

    const id = await rpc('add_account')
    await rpc('set_config', [id, 'displayname', 'Live Original Name'])

    writeTar('/backup/import/future.tar', future)
    let futureErr
    try {
      await rpc('import_backup', [id, '/backup/import/future.tar', null])
      futureErr = 'CALL_SUCCEEDED'
    } catch (e) {
      futureErr = collect(e)
    }
    // Also proves pool is still open and queryable after the failed import.
    let futureLiveName
    try {
      futureLiveName = await rpc('get_config', [id, 'displayname'])
    } catch (e) {
      futureLiveName = 'READ_ERR:' + collect(e)
    }

    writeTar('/backup/import/nocfg.tar', nocfg)
    let nocfgErr
    try {
      await rpc('import_backup', [id, '/backup/import/nocfg.tar', null])
      nocfgErr = 'CALL_SUCCEEDED'
    } catch (e) {
      nocfgErr = collect(e)
    }
    let nocfgLiveName
    try {
      nocfgLiveName = await rpc('get_config', [id, 'displayname'])
    } catch (e) {
      nocfgLiveName = 'READ_ERR:' + collect(e)
    }

    await rpc('set_config', [id, 'displayname', null])
    writeTar('/backup/import/secret.tar', plain)
    let passphraseErr
    try {
      await rpc('import_backup', [id, '/backup/import/secret.tar', 'secret'])
      passphraseErr = 'CALL_SUCCEEDED'
    } catch (e) {
      passphraseErr = collect(e)
    }

    writeTar('/backup/import/encrypted.tar', enc)
    let encryptedErr
    try {
      await rpc('import_backup', [id, '/backup/import/encrypted.tar', null])
      encryptedErr = 'CALL_SUCCEEDED'
    } catch (e) {
      encryptedErr = collect(e)
    }

    writeTar('/backup/import/plain.tar', plain)
    let plainErr = null
    let plainOk = false
    try {
      await rpc('import_backup', [id, '/backup/import/plain.tar', null])
      plainOk = true
    } catch (e) {
      plainErr = collect(e)
    }

    let exportErr = null
    try {
      await rpc('export_backup', [id, '/backup/export', null])
    } catch (e) {
      exportErr = collect(e)
    }

    return {
      passphraseErr, encryptedErr, plainOk, plainErr, exportErr,
      futureErr, futureLiveName, nocfgErr, nocfgLiveName,
    }
  }, {
    plain: plainTar.toString('base64'),
    enc: encTar.toString('base64'),
    future: futureTar.toString('base64'),
    nocfg: nocfgTar.toString('base64'),
    rpcTimeoutMs: RPC_TIMEOUT_MS,
  })

  const bad = (name, msg, pred) => {
    if (!pred) {
      console.error(`FAIL: ${name}: ${msg}`)
      failed = true
    } else {
      console.log(`OK: ${name}`)
    }
  }

  bad(
    'passphrase import is refused clearly',
    result.passphraseErr,
    /Passphrase-protected backups are not supported in the browser/i.test(result.passphraseErr)
      && !/sqlcipher_export/i.test(result.passphraseErr),
  )
  bad(
    'future backup_version import fails without replacing live DB (pool still open)',
    `err=${result.futureErr} live=${result.futureLiveName}`,
    result.futureErr !== 'CALL_SUCCEEDED' && result.futureLiveName === 'Live Original Name',
  )
  bad(
    'post-import schema failure (no config table) leaves prior live DB and open pool',
    `err=${result.nocfgErr} live=${result.nocfgLiveName}`,
    result.nocfgErr !== 'CALL_SUCCEEDED' && result.nocfgLiveName === 'Live Original Name',
  )
  bad(
    'encrypted (non-SQLite) import is refused clearly',
    result.encryptedErr,
    /encrypted and cannot be imported in the browser/i.test(result.encryptedErr)
      && !/sqlcipher_export/i.test(result.encryptedErr),
  )
  if (result.plainOk) {
    console.log('OK: plaintext SQLite tar imported (no sqlcipher_export)')
  } else {
    const msg = result.plainErr || 'unknown error'
    if (/sqlcipher_export/i.test(msg)) {
      console.error('FAIL: plaintext import still hits sqlcipher_export:', msg)
      failed = true
    } else {
      // Migrations or schema may still fail on this minimal fixture; the
      // point is we got past the wasm SQLite path.
      console.log('OK: plaintext import left sqlcipher_export behind; later error:', msg.slice(0, 300))
    }
  }
  if (result.exportErr && /sqlcipher_export/i.test(result.exportErr)) {
    console.error('FAIL: export still hits sqlcipher_export:', result.exportErr)
    failed = true
  } else if (!result.exportErr) {
    console.log('OK: export_backup completed')
  } else {
    console.log('OK: export did not call sqlcipher_export; error:', result.exportErr.slice(0, 200))
  }
} catch (e) {
  console.error('FAIL:', e.message)
  failed = true
} finally {
  await browser.close()
  server.close()
  await rm(dir, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
