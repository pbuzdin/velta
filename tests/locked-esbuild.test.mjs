import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { extractNpmTarball, installLockedEsbuild, verifySriIntegrity } from '../scripts/locked-esbuild.mjs'

function tarEntry(name, body, type = '0', mode = '0000644\0') {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  const h = Buffer.alloc(512, 0)
  h.write(name, 0, 'utf8')
  h.write(mode, 100, 'latin1')
  h.write('0000000\0', 108, 'latin1')
  h.write('0000000\0', 116, 'latin1')
  h.write(sizeOctal(data.length), 124, 'latin1')
  h.write('00000000000\0', 136, 'latin1')
  h.fill(32, 148, 156)
  h.write(type, 156, 'latin1')
  h.write('ustar\0', 257, 'latin1')
  h.write('00', 263, 'latin1')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += h[i]
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1')
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512, 0)
  return Buffer.concat([h, data, pad])
}

function sizeOctal(n) {
  return n.toString(8).padStart(11, '0') + '\0'
}

function makeTgz(files) {
  const parts = files.map(([name, body]) => tarEntry(name, body))
  parts.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(parts))
}

const sri = (buf) => 'sha512-' + createHash('sha512').update(buf).digest('base64')

function fixture() {
  const plat = `@esbuild/${process.platform}-${process.arch}`
  const esbTgz = makeTgz([
    ['package/package.json', JSON.stringify({ name: 'esbuild', version: '0.25.1', main: 'index.js' })],
    ['package/index.js', 'module.exports = { kind: "esbuild-ok" };\n'],
  ])
  const platTgz = makeTgz([
    ['package/package.json', JSON.stringify({ name: plat, version: '0.25.1' })],
    ['package/bin/esbuild', 'fake-binary'],
  ])
  const lock = {
    packages: {
      'node_modules/esbuild': {
        version: '0.25.1',
        resolved: 'https://registry.example/esbuild-0.25.1.tgz',
        integrity: sri(esbTgz),
        optionalDependencies: { [plat]: '0.25.1' },
      },
      [`node_modules/${plat}`]: {
        version: '0.25.1',
        resolved: `https://registry.example/${encodeURIComponent(plat)}.tgz`,
        integrity: sri(platTgz),
        os: [process.platform],
        cpu: [process.arch],
      },
    },
  }
  return { lock, esbTgz, platTgz, plat }
}

test('verifySriIntegrity accepts exact sha512 and rejects mismatch or non-sha512', () => {
  const b = Buffer.from('hello')
  assert.doesNotThrow(() => verifySriIntegrity(b, sri(b)))
  assert.throws(() => verifySriIntegrity(Buffer.from('hellO'), sri(b)), /integrity check failed/)
  assert.throws(() => verifySriIntegrity(b, 'sha1-abc'), /non-sha512/)
})

test('installLockedEsbuild downloads pinned URLs, verifies SRI and lays out packages without npm', async () => {
  const { lock, esbTgz, platTgz, plat } = fixture()
  const dir = mkdtempSync(join(tmpdir(), 'velta-locked-esb-'))
  try {
    const urls = []
    const fetchImpl = async (url) => {
      urls.push(url)
      const isMain = url.endsWith('esbuild-0.25.1.tgz')
      return new Response(isMain ? esbTgz : platTgz)
    }
    const mod = await installLockedEsbuild({ lock, version: '0.25.1', cacheDir: dir, fetchImpl })
    assert.equal(mod.kind, 'esbuild-ok')
    assert.deepEqual(urls, [lock.packages['node_modules/esbuild'].resolved, lock.packages[`node_modules/${plat}`].resolved])
    assert.equal(readFileSync(join(dir, 'node_modules', plat, 'bin', 'esbuild'), 'utf8'), 'fake-binary')
    assert.ok(!existsSync(join(dir, '.install-')), 'staging dirs cleaned')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('installLockedEsbuild refuses tampered tarball before touching cache', async () => {
  const { lock, esbTgz, platTgz } = fixture()
  const bad = Buffer.concat([esbTgz, Buffer.from('tamper')])
  const dir = mkdtempSync(join(tmpdir(), 'velta-locked-esb-bad-'))
  try {
    await assert.rejects(
      installLockedEsbuild({
        lock,
        version: '0.25.1',
        cacheDir: dir,
        fetchImpl: async (url) => new Response(url.includes('esbuild-0.25.1') ? bad : platTgz),
      }),
      /integrity check failed/,
    )
    assert.equal(existsSync(join(dir, 'node_modules', 'esbuild')), false, 'no partial package left in cache')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('extractNpmTarball rejects tar-slip paths and link entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'velta-locked-esb-slip-'))
  try {
    const slip = makeTgz([['package/../../evil.txt', 'owned']])
    assert.throws(() => extractNpmTarball(slip, join(dir, 'pkg')), /unsafe path|escapes destination/)
    assert.equal(existsSync(join(dir, 'evil.txt')), false)
    const linkTar = gzipSync(Buffer.concat([tarEntry('package/link', 'target', '2'), Buffer.alloc(1024, 0)]))
    assert.throws(() => extractNpmTarball(linkTar, join(dir, 'pkg2')), /non-regular entry/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('build-pwa uses integrity-locked fallback without npm install shell commands', () => {
  const src = readFileSync(new URL('../scripts/build-pwa.mjs', import.meta.url), 'utf8')
  assert.match(src, /installLockedEsbuild/)
  assert.doesNotMatch(src, /execFileSync\('npm'/)
  assert.doesNotMatch(src, /--no-package-lock/)
})

test('extractNpmTarball preserves executable mode on package binaries (EACCES fix)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'velta-esbuild-mode-'))
  try {
    const tgz = gzipSync(Buffer.concat([
      tarEntry('package/bin/esbuild', 'ELF-fake-binary', '0', '0000755\0'),
      tarEntry('package/index.js', 'module.exports = {}\n', '0', '0000644\0'),
      Buffer.alloc(1024, 0),
    ]))
    extractNpmTarball(tgz, dir)
    assert.ok(existsSync(join(dir, 'bin/esbuild')))
    if (process.platform !== 'win32') {
      const mode = statSync(join(dir, 'bin/esbuild')).mode & 0o777
      assert.equal(mode, 0o755, `esbuild binary must keep 0755 mode, got ${mode.toString(8)}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
