#!/usr/bin/env node
// Geometry check for the thread reply disc (#1054): hug the bubble, align the
// sharp corners, keep the 44x44 hit box and sticker radii. Uses CDP box models
// because getBoundingClientRect cannot read a ::before pseudo-element.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const appRoot = fileURLToPath(new URL('../app/', import.meta.url))
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2',
}
const server = createServer((req, res) => {
  const rel = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([/\\])+/, '')
  const file = join(appRoot, rel || 'index.html')
  if (!file.startsWith(appRoot) || !existsSync(file)) { res.writeHead(404); return res.end() }
  res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' })
  res.end(readFileSync(file))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})

let checked = 0
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 } })
  const page = await context.newPage()
  await page.addInitScript(() => localStorage.setItem('velta-mock', '1'))
  await page.goto(`${origin}/index.html`)
  await page.locator('.chat-item', { hasText: 'Ada Byron' }).first().click({ timeout: 15000 })
  await page.locator('#chat-view').waitFor({ state: 'visible' })
  await page.waitForTimeout(800)
  // Bubble entrance animation translates rects mid-flight — freeze before measuring.
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' })

  const cdp = await context.newCDPSession(page)
  const doc = await cdp.send('DOM.getDocument', { depth: 0 })
  const rootNodeId = doc.root.nodeId
  let tagSeq = 0

  const measure = async loc => {
    const tag = `g${++tagSeq}`
    await loc.evaluate((el, t) => el.setAttribute('data-geom', t), tag)
    await loc.scrollIntoViewIfNeeded()
    const dom = await loc.evaluate(row => {
      const btn = row.querySelector('.msg-thread-btn')
      const svg = btn.querySelector('svg')
      const bubble = row.querySelector('.bubble')
      const cs = getComputedStyle(bubble)
      const b = bubble.getBoundingClientRect(), s = svg.getBoundingClientRect(), hit = btn.getBoundingClientRect()
      return {
        b: { left: b.left, right: b.right, bottom: b.bottom },
        s: { cx: s.left + s.width / 2 },
        hit: { left: hit.left, right: hit.right, w: hit.width, h: hit.height },
        radii: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomLeftRadius, cs.borderBottomRightRadius],
      }
    })
    const q = await cdp.send('DOM.querySelector', { nodeId: rootNodeId, selector: `[data-geom="${tag}"] .msg-thread-btn` })
    const desc = await cdp.send('DOM.describeNode', { nodeId: q.nodeId })
    const pseudo = (desc.node.pseudoElements || []).find(p => p.pseudoType === 'before')
    assert.ok(pseudo, `::before disc exists on ${tag}`)
    const bm = await cdp.send('DOM.getBoxModel', { backendNodeId: pseudo.backendNodeId })
    const quad = bm.model.border
    const xs = [quad[0], quad[2], quad[4], quad[6]], ys = [quad[1], quad[3], quad[5], quad[7]]
    const d = { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) }
    const dcX = (d.left + d.right) / 2
    const discOnRight = dcX > (dom.b.left + dom.b.right) / 2
    const gapH = Math.max(dom.b.left - d.right, d.left - dom.b.right)
    const facingIndex = discOnRight ? 3 : 2
    const otherIndex = discOnRight ? 2 : 3
    return {
      hitW: dom.hit.w, hitH: dom.hit.h,
      discInHit: d.left >= dom.hit.left - 0.5 && d.right <= dom.hit.right + 0.5,
      gapH, bottomDiff: dom.b.bottom - d.bottom,
      facingR: parseFloat(dom.radii[facingIndex]) || 0,
      otherR: parseFloat(dom.radii[otherIndex]) || 0,
      iconDx: Math.abs(dom.s.cx - dcX),
      allRadii: dom.radii,
    }
  }

  const checkBubble = (label, r) => {
    try {
      assert.ok(Math.abs(r.hitW - 44) < 0.5 && Math.abs(r.hitH - 44) < 0.5, `${label}: hit box ${r.hitW}x${r.hitH}`)
      assert.ok(r.discInHit, `${label}: disc stays inside hit box`)
      assert.ok(Math.abs(r.gapH - 2) < 0.5, `${label}: disc-to-bubble gap ${r.gapH} != 2px`)
      assert.ok(Math.abs(r.bottomDiff) < 0.5, `${label}: bottom misalignment ${r.bottomDiff}px`)
      assert.equal(r.facingR, 0, `${label}: bubble corner facing disc must be sharp`)
      assert.ok(r.otherR > 0, `${label}: non-facing bottom corner keeps its radius`)
      assert.ok(r.iconDx < 0.5, `${label}: icon horizontally off disc center by ${r.iconDx}px`)
    } catch (err) {
      err.message = `${label}: ${err.message}`
      throw err
    }
    checked++
  }

  const realCount = await page.locator('.msg-row.has-thread').count()
  assert.ok(realCount > 0, 'Ada chat renders real thread buttons')

  for (const theme of ['dark', 'light', 'brutal']) {
    await page.evaluate(t => {
      document.documentElement.dataset.theme = t
      delete document.documentElement.dataset.amoled
    }, theme)
    for (const dir of ['ltr', 'rtl']) {
      await page.evaluate(d => { document.documentElement.dir = d }, dir)
      for (let i = 0; i < realCount; i++) {
        const loc = page.locator('.msg-row.has-thread').nth(i)
        const sticker = await loc.evaluate(row => row.querySelector('.bubble').classList.contains('sticker'))
        if (sticker) continue
        checkBubble(`${theme}/${dir} real row ${i}`, await measure(loc))
      }

      await page.evaluate(() => {
        const sc = document.getElementById('history-scroll')
        const wrap = document.createElement('div')
        wrap.id = 'thread-geom-cases'
        const mk = (name, out, cls, len, thread = true) => {
          const row = document.createElement('div')
          row.dataset.caseName = name
          row.className = `msg-row ${thread ? 'has-thread' : ''} ${cls}${out ? ' out' : ''}`
          const btn = `<button type="button" class="msg-thread-btn" data-act="thread" aria-label="Show 2 replies"><svg viewBox="0 0 24 24" width="16" height="16"><path d="M3 3h18v14H3z" fill="currentColor"/></svg></button>`
          const bubble = `<div class="bubble${cls.includes('sticker') ? ' sticker' : ''}"><div class="msg-text">${len ? 'hello world '.repeat(len) : 'hi'}</div><span class="msg-meta">12:00</span></div>`
          row.innerHTML = thread ? `<div class="msg-thread-line">${out ? btn + bubble : bubble + btn}</div>` : bubble
          wrap.appendChild(row)
        }
        mk('in-short', false, '', 0); mk('out-short', true, '', 0)
        mk('in-long', false, '', 40); mk('out-long', true, '', 40)
        mk('in-avatar-long', false, 'with-avatar', 40); mk('out-avatar-long', true, 'with-avatar', 40)
        mk('in-sticker', false, 'sticker', 0, true); mk('out-sticker', true, 'sticker', 0, true)
        mk('ref-sticker-in', false, 'sticker', 0, false); mk('ref-sticker-out', true, 'sticker', 0, false)
        sc.appendChild(wrap)
      })
      const cases = page.locator('#thread-geom-cases .msg-row.has-thread')
      const n = await cases.count()
      assert.equal(n, 8, '8 synthetic thread cases')
      for (let i = 0; i < n; i++) {
        const loc = cases.nth(i)
        const name = await loc.evaluate(el => el.dataset.caseName)
        const r = await measure(loc)
        if (name.includes('sticker')) {
          const refSel = name.includes('out') ? 'ref-sticker-out' : 'ref-sticker-in'
          const refRadii = await page.locator(`#thread-geom-cases .msg-row[data-case-name="${refSel}"] .bubble`).evaluate(el => {
            const c = getComputedStyle(el)
            return [c.borderTopLeftRadius, c.borderTopRightRadius, c.borderBottomLeftRadius, c.borderBottomRightRadius]
          })
          assert.deepEqual(r.allRadii, refRadii, `${theme}/${dir} ${name}: sticker radii unchanged`)
          assert.equal(r.gapH, 2, `${theme}/${dir} ${name}: sticker disc still hugs at 2px`)
          assert.equal(r.hitW, 44)
          checked++
        } else checkBubble(`${theme}/${dir} ${name}`, r)
      }
      await page.evaluate(() => document.getElementById('thread-geom-cases')?.remove())
    }
  }
  console.log(`OK: thread button geometry — ${checked} checks across real and synthetic rows`)
} finally {
  await browser.close()
  await new Promise(resolve => server.close(resolve))
}
