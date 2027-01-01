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

const SMOKE_CAP_TEST_BYTES = 40 * 1024 * 1024 // 40 MiB vs 32 MiB reader cap
let chunkServerFinished = false
const server = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    // #799 step 2: binary-cap test endpoints on the page origin (CORS-free).
    if (urlPath === '/smoke-http-ok') {
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.end('smoke-http-bytes')
      return
    }
    if (urlPath === '/smoke-big-cl') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(SMOKE_CAP_TEST_BYTES),
      })
      res.flushHeaders()
      const t = setTimeout(() => {
        try {
          res.end()
        } catch {}
      }, 10_000)
      t.unref?.()
      return
    }
    if (urlPath === '/smoke-chunked') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      const chunk = Buffer.alloc(1024 * 1024, 65)
      let i = 0
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(timer)
          return
        }
        i++
        res.write(chunk)
        if (i >= SMOKE_CAP_TEST_BYTES / chunk.length) {
          chunkServerFinished = true
          clearInterval(timer)
          res.end()
        }
      }, 15)
      res.on('close', () => clearInterval(timer))
      return
    }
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

      // #799 step 2: direct wasm-bindgen byte methods (no base64/JSON) and
      // bounded wasm HTTP streaming (Content-Length pre-check + stream abort).
      const binResult = await page.evaluate(async () => {
        const origin = location.origin
        const accountId = await window.rpc.request('add_account')
        try {
          const r = await window.core.http_get_bytes(accountId, `${origin}/smoke-http-ok`)
          const isU8 = Array.isArray(r) && r[0] instanceof Uint8Array
          const okText = isU8 && new TextDecoder().decode(r[0]) === 'smoke-http-bytes'

          const t0 = performance.now()
          let clErr = ''
          try {
            await window.core.http_get_bytes(accountId, `${origin}/smoke-big-cl`)
          } catch (e) {
            clErr = String(e?.message ?? e)
          }
          const clMs = Math.round(performance.now() - t0)

          let chunkErr = ''
          try {
            await window.core.http_get_bytes(accountId, `${origin}/smoke-chunked`)
          } catch (e) {
            chunkErr = String(e?.message ?? e)
          }

          let wxErr = ''
          try {
            await window.core.webxdc_blob_bytes(accountId, 999999, 'icon.png')
          } catch (e) {
            wxErr = String(e?.message ?? e)
          }

          return {
            exported:
              typeof window.core.http_get_bytes === 'function' &&
              typeof window.core.webxdc_blob_bytes === 'function',
            isU8,
            okText,
            mimetype: r?.[1] || '',
            clMs,
            clErr,
            chunkErr,
            wxErr,
          }
        } finally {
          await window.rpc.request('remove_account', [accountId]).catch(() => {})
        }
      })
      const binOk =
        binResult.exported &&
        binResult.isU8 &&
        binResult.okText &&
        binResult.mimetype === 'text/plain' &&
        /exceeds/i.test(binResult.clErr) &&
        binResult.clMs < 4000 &&
        /exceeds/i.test(binResult.chunkErr) &&
        !chunkServerFinished &&
        binResult.wxErr.length > 0
      if (!binOk) {
        console.error('FAIL: binary byte-method smoke failed:', JSON.stringify({ ...binResult, chunkServerFinished }))
        failed = true
      } else {
        console.log(
          `OK: direct http_get_bytes/webxdc_blob_bytes binary path; over-cap CL rejected in ${binResult.clMs} ms, chunked stream aborted early`,
        )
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
