// Headless Chromium smoke: get_system_info + memfs roundtrip on 2.62 side-tree artifact.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = process.env.PACKAGE_ROOT
  ? process.env.PACKAGE_ROOT
  : fileURLToPath(new URL('../packages/velta-wasm', import.meta.url))
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
}

const server = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    const path = normalize(join(root, urlPath))
    if (!path.startsWith(root)) throw new Error('traversal')
    const data = await readFile(path)
    res.setHeader('content-type', types[extname(path)] ?? 'application/octet-stream')
    // SharedArrayBuffer / OPFS not required for ephemeral smoke
    res.end(data)
  } catch {
    res.statusCode = 404
    res.end('not found')
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const browser = await chromium.launch(
  process.env.CHROMIUM_BIN ? { executablePath: process.env.CHROMIUM_BIN } : {},
)
const page = await browser.newPage()
page.on('console', (m) => console.log('[page]', m.text().slice(0, 400)))
page.on('pageerror', (e) => console.error('[pageerror]', e.message))

let failed = false
try {
  const proxy = process.env.WS_PROXY_URL
  const q = proxy ? `?proxy=${encodeURIComponent(proxy)}` : ''
  await page.goto(`http://127.0.0.1:${port}/example/index.html${q}`)
  await page.waitForFunction(() => window.__systemInfo || window.__bootError, null, {
    timeout: 180_000,
  })
  const err = await page.evaluate(() => window.__bootError)
  if (err) {
    console.error('FAIL: boot error:', err)
    failed = true
  } else {
    const info = await page.evaluate(() => window.__systemInfo)
    if (!info || !info.deltachat_core_version) {
      console.error('FAIL: unexpected get_system_info:', JSON.stringify(info))
      failed = true
    } else {
      console.log(
        `OK: core ${info.deltachat_core_version} answered get_system_info (sqlite ${info.sqlite_version ?? '?'}, arch ${info.arch ?? '?'})`,
      )
      const fsOk = await page.evaluate(() => window.__fsOk === true)
      if (!fsOk) {
        console.error('FAIL: memfs roundtrip marker missing')
        failed = true
      } else {
        console.log('OK: memfs side channel roundtrip')
      }
      // #1077: iroh-backed backup-transfer and WebXDC realtime RPCs are
      // compile-gated out on wasm32 and must fail fast instead of hanging.
      const gateResult = await page.evaluate(async () => {
        const accountId = await window.rpc.request('add_account')
        const results = []
        const expectUnsupported = [
          ['provide_backup', [accountId]],
          ['get_backup_qr', [accountId]],
          ['accept_backup', [accountId]],
          ['get_accept_backup_qr', [accountId]],
          ['get_accept_backup_qr_svg', [accountId]],
          ['send_webxdc_realtime_advertisement', [accountId, 1]],
          ['send_webxdc_realtime_data', [accountId, 1, [1, 2, 3]]],
        ]
        try {
          for (const [method, params] of expectUnsupported) {
            const t0 = performance.now()
            try {
              await window.rpc.request(method, params)
              results.push({ method, ok: false, reason: 'unexpectedly succeeded' })
            } catch (e) {
              const ms = Math.round(performance.now() - t0)
              const msg = String(e?.message ?? e)
              const ok = /not supported in PWA/i.test(msg) && ms < 5000
              results.push({ method, ok, ms, msg })
            }
          }
          await window.rpc.request('leave_webxdc_realtime', [accountId, 1])
          results.push({ method: 'leave_webxdc_realtime', ok: true, msg: 'no-op' })
        } finally {
          await window.rpc.request('remove_account', [accountId]).catch(() => {})
        }
        return results
      })
      const bad = gateResult.filter((r) => !r.ok)
      if (bad.length) {
        console.error('FAIL: wasm32 compile-gate RPC checks failed:', JSON.stringify(bad))
        failed = true
      } else {
        console.log(`OK: ${gateResult.length} wasm32-gated iroh RPCs failed fast / no-op'd`)
      }
    }
  }
} catch (e) {
  console.error('FAIL:', e.message)
  failed = true
} finally {
  await browser.close()
  server.close()
}
process.exit(failed ? 1 : 0)
