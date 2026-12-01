#!/usr/bin/env node
// View Transitions check + frame recorder (mock core, headless Chromium).
// Phone (390px): chat open slide + back; image viewer morph open/close.
// Two-pane (1100px): chat-to-chat crossfade; category chip crossfade.
// Asserts every transition ran under its html[data-vt] kind, that reduced
// motion starts none, and that no page error was thrown. With --shots DIR
// it slows animations 10x (CDP Animation.setPlaybackRate) and writes frame
// PNGs per scene (and a GIF per scene when ffmpeg is on PATH).
// Usage: node scripts/e2e-view-transitions.mjs [--shots DIR]
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { chromium } from 'playwright'

const appRoot = fileURLToPath(new URL('../app/', import.meta.url))
const args = process.argv.slice(2)
const shotsAt = args.indexOf('--shots')
const shots = shotsAt >= 0 ? args[shotsAt + 1] : null
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([/\\])+/, '')
  const file = join(appRoot, path || 'index.html')
  if (!file.startsWith(appRoot) || !existsSync(file)) { res.writeHead(404); return res.end() }
  res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' })
  res.end(readFileSync(file))
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${server.address().port}/index.html`
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
const errors = []

async function newPage(viewport, { reducedMotion = 'no-preference' } = {}) {
  const page = await browser.newPage({ viewport, reducedMotion })
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => {
    localStorage.setItem('velta-mock', '1')
    window.__vt = []
    const start = document.startViewTransition?.bind(document)
    if (start) document.startViewTransition = (cb) => { window.__vt.push(document.documentElement.dataset.vt || '?'); return start(cb) }
  })
  await page.goto(url)
  await page.locator('.chat-item').first().waitFor({ timeout: 15000 })
  return page
}

// Record a scene: slow animations, act, grab frames for `ms` (real time).
async function scene(page, name, act, ms = 2600) {
  const kinds0 = (await page.evaluate(() => window.__vt.length))
  let cdp = null
  if (shots) {
    cdp = await page.context().newCDPSession(page)
    await cdp.send('Animation.enable')
    await cdp.send('Animation.setPlaybackRate', { playbackRate: 0.1 })
  }
  const frames = []
  await act()
  if (shots) {
    const dir = join(shots, name)
    mkdirSync(dir, { recursive: true })
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const f = join(dir, `${String(frames.length).padStart(2, '0')}.png`)
      await page.screenshot({ path: f })
      frames.push(f)
    }
    await cdp.send('Animation.setPlaybackRate', { playbackRate: 1 })
    try {
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', '6', '-i', join(dir, '%02d.png'),
        '-vf', 'scale=iw/2:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse', join(shots, `${name}.gif`)])
    } catch {}
  } else {
    await page.waitForTimeout(400)
  }
  return (await page.evaluate(() => window.__vt)).slice(kinds0)
}

try {
  // ---- phone ----
  const phone = await newPage({ width: 390, height: 800 })
  let kinds = await scene(phone, 'phone-chat-open', () => phone.locator('.chat-item', { hasText: 'Ada Byron' }).first().click())
  assert.ok(kinds.includes('chat-open'), `phone open ran a chat-open transition (${kinds})`)
  await phone.locator('#chat-view').waitFor({ state: 'visible' })
  await phone.waitForTimeout(600)
  assert.equal(await phone.evaluate(() => document.documentElement.dataset.vt), undefined, 'data-vt cleared after the slide')
  assert.ok(await phone.locator('.msg-row').count() > 3, 'history painted after the slide')
  // Image viewer morph from a bubble picture, if this mock chat has one.
  // Mock chats get random picture messages; walk the list to find one.
  const img = phone.locator('.msg-image .img-wrap img').last()
  const total = await phone.locator('.chat-item').count()
  for (let i = 0; i < total && !(await img.count()); i++) {
    if (await phone.locator('#btn-back').isVisible()) await phone.locator('#btn-back').click()
    await phone.waitForTimeout(400)
    await phone.locator('.chat-item').nth(i).click()
    try { await phone.locator('#chat-view').waitFor({ state: 'visible', timeout: 3000 }) } catch { await phone.keyboard.press('Escape'); continue }
    await phone.waitForTimeout(500)
    for (let k = 0; k < 4 && !(await img.count()); k++) {
      await phone.evaluate(() => { const s = document.querySelector('.history-scroll'); if (s) s.scrollTop = 0 })
      await phone.waitForTimeout(400)
    }
  }
  if (await img.count()) {
    await img.evaluate(el => el.decode?.().catch(() => {}))
    await img.scrollIntoViewIfNeeded()
    kinds = await scene(phone, 'phone-media-open', () => img.click())
    assert.ok(kinds.includes('media-open'), `viewer open morph (${kinds})`)
    await phone.locator('.lightbox').waitFor()
    await phone.waitForTimeout(600)
    kinds = await scene(phone, 'phone-media-close', () => phone.keyboard.press('Escape'))
    assert.ok(kinds.includes('media-close'), `viewer close morph (${kinds})`)
    await phone.waitForTimeout(600)
    assert.equal(await phone.locator('.lightbox').count(), 0)
  } else {
    console.log('note: no picture bubble in the first screen of this mock chat; media scenes skipped')
  }
  assert.equal(await phone.evaluate(() => document.querySelectorAll('[style*="view-transition-name"]').length), 0, 'no element keeps a name')
  kinds = await scene(phone, 'phone-chat-back', () => phone.locator('#btn-back').click())
  assert.ok(kinds.includes('chat-back'), `phone back ran a chat-back transition (${kinds})`)
  await phone.waitForTimeout(600)
  assert.equal(await phone.evaluate(() => document.querySelector('.app').classList.contains('chat-open')), false)

  // ---- two-pane ----
  const wide = await newPage({ width: 1100, height: 760 })
  await wide.locator('.chat-item').nth(0).click()
  await wide.locator('#chat-view').waitFor({ state: 'visible' })
  await wide.waitForTimeout(800)
  kinds = await scene(wide, 'wide-chat-switch', () => wide.locator('.chat-item').nth(1).click(), 2200)
  assert.ok(kinds.includes('chat-swap'), `two-pane switch crossfades the pane (${kinds})`)
  await wide.waitForTimeout(600)
  assert.ok(await wide.locator('.msg-row').count() > 3, 'history painted after the crossfade')
  assert.ok(!kinds.includes('chat-open'), 'no phone slide on two-pane')
  const chip = wide.locator('.chat-cats button[data-cat]:not([hidden]):not(.active)').first()
  if (await chip.count()) {
    kinds = await scene(wide, 'wide-category', () => chip.click(), 1800)
    assert.ok(kinds.includes('chat-cats'), `category switch crossfades the list (${kinds})`)
  }

  // ---- reduced motion: nothing animates, everything still works ----
  const calm = await newPage({ width: 390, height: 800 }, { reducedMotion: 'reduce' })
  await calm.locator('.chat-item', { hasText: 'Ada Byron' }).first().click()
  await calm.locator('#chat-view').waitFor({ state: 'visible' })
  await calm.locator('#btn-back').click()
  await calm.waitForTimeout(400)
  assert.deepEqual(await calm.evaluate(() => window.__vt), [], 'reduced motion: no view transitions')
  assert.equal(await calm.evaluate(() => document.querySelector('.app').classList.contains('chat-open')), false)

  assert.deepEqual(errors, [])
  console.log('OK: view transitions (phone slide, viewer morph, two-pane crossfade, chips, reduced motion)')
} finally {
  await browser.close()
  server.close()
}
