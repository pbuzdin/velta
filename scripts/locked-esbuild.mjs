// Integrity-verified esbuild fallback installer for scripts/build-pwa.mjs.
// Downloads the exact esbuild and platform binary tarballs recorded in
// velta-app/package-lock.json, verifies each tarball's sha512 SRI integrity
// BEFORE extracting, extracts regular files safely (no links, no traversal),
// and never spawns npm (no npm lifecycle scripts, no lockfile resolution, no
// Windows npm.cmd lookup failure).
import { createHash, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

export function verifySriIntegrity(buf, integrity) {
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
    throw new Error('locked esbuild package has missing or non-sha512 integrity')
  }
  const expected = Buffer.from(integrity.slice('sha512-'.length), 'base64')
  const actual = createHash('sha512').update(buf).digest()
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new Error('esbuild tarball integrity check failed (sha512 mismatch with package-lock.json)')
  }
}

function safeRelPath(raw) {
  const rel = posix.normalize(raw)
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || rel.startsWith('/') || rel.includes('\\') || /^[A-Za-z]:/.test(rel)) {
    throw new Error(`unsafe path in npm tarball: ${raw}`)
  }
  return rel
}

/** Extract regular files/dirs of an npm .tgz (package/ prefix) into destDir. */
export function extractNpmTarball(tgz, destDir) {
  const tar = gunzipSync(tgz)
  const rootAbs = resolve(destDir)
  let off = 0
  let longName = null
  let paxName = null
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512)
    if (h.every((b) => b === 0)) break
    let sum = 0
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]
    const chk = Number.parseInt(h.subarray(148, 156).toString('latin1').replace(/\0.*$/, '').trim() || '0', 8)
    if (chk !== sum) throw new Error('corrupt npm tarball header checksum')
    const rawName = h.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = h.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const size = Number.parseInt(h.subarray(124, 136).toString('latin1').replace(/\0.*$/, '').trim() || '0', 8)
    const type = h[156]
    off += 512
    if (!Number.isSafeInteger(size) || size < 0 || off + size > tar.length) throw new Error('bad entry size in npm tarball')
    const data = tar.subarray(off, off + size)
    off += Math.ceil(size / 512) * 512

    if (type === 76) { // GNU longname 'L'
      longName = data.toString('utf8').replace(/\0+$/, '')
      continue
    }
    if (type === 120 || type === 103) { // PAX header 'x' / global 'g'
      const body = data.toString('utf8')
      for (const line of body.split('\n')) {
        const m = /^\d+ path=(.+)$/.exec(line)
        if (m && type === 120) paxName = m[1]
      }
      continue
    }

    let name = paxName || longName || (prefix ? `${prefix}/${rawName}` : rawName)
    longName = null
    paxName = null
    if (name === 'package' || name.startsWith('package/')) name = name.slice('package'.length).replace(/^\//, '')
    if (!name || name.endsWith('/')) {
      if (name) mkdirSync(join(rootAbs, safeRelPath(name.slice(0, -1))), { recursive: true })
      continue
    }
    if (type !== 0 && type !== 48 && type !== 53) {
      throw new Error(`unsupported non-regular entry in npm tarball: ${name} (type ${type})`)
    }
    const outPath = resolve(rootAbs, safeRelPath(name))
    if (outPath !== rootAbs && !outPath.startsWith(rootAbs + sep)) {
      throw new Error(`tar entry escapes destination: ${name}`)
    }
    if (type === 53) {
      mkdirSync(outPath, { recursive: true })
    } else {
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, data)
      // Preserve tar file mode (npm platform esbuild bin is 0o755) — writeFileSync
      // alone creates 0o666 & ~umask which drops +x and makes spawn fail EACCES.
      const modeField = h.subarray(100, 108).toString('latin1').replace(/\0.*$/, '').trim()
      const parsedMode = modeField ? Number.parseInt(modeField, 8) : 0o644
      const fileMode = Number.isFinite(parsedMode) ? (parsedMode & 0o777) : 0o644
      chmodSync(outPath, fileMode)
    }
  }
}

function findPlatformEntry(lock, esbEntry, platform = process.platform, arch = process.arch) {
  const suffix = `${platform}-${arch}`
  const candidates = [
    ...Object.keys(esbEntry.optionalDependencies || {}).map((name) => [name, lock.packages?.[`node_modules/${name}`]]),
    [`@esbuild/${suffix}`, lock.packages?.[`node_modules/@esbuild/${suffix}`]],
  ]
  for (const [name, entry] of candidates) {
    if (!entry) continue
    if (entry.os && !entry.os.includes(platform)) continue
    if (entry.cpu && !entry.cpu.includes(arch)) continue
    if (name.endsWith(suffix) || (entry.os?.includes(platform) && entry.cpu?.includes(arch))) return [name, entry]
  }
  throw new Error(`package-lock.json has no @esbuild platform package for ${suffix}`)
}

async function fetchVerifiedPackage(fetchImpl, entry, label) {
  if (!entry?.resolved || !entry?.integrity || !entry?.version) {
    throw new Error(`locked ${label} entry is missing resolved/integrity/version`)
  }
  const res = await fetchImpl(entry.resolved)
  if (!res || !res.ok) throw new Error(`HTTP ${res?.status} fetching ${label} from ${entry.resolved}`)
  const buf = Buffer.from(await res.arrayBuffer())
  verifySriIntegrity(buf, entry.integrity)
  return buf
}

/** Install integrity-locked esbuild into cacheDir and return its module export. */
export async function installLockedEsbuild({ lock, version, cacheDir, fetchImpl = globalThis.fetch, log = () => {} }) {
  const esbEntry = lock?.packages?.['node_modules/esbuild']
  if (!esbEntry || esbEntry.version !== version) {
    throw new Error(`package-lock.json esbuild entry does not match pinned version ${version}`)
  }
  const [platName, platEntry] = findPlatformEntry(lock, esbEntry)
  if (platEntry.version !== version) throw new Error(`locked ${platName} version differs from esbuild ${version}`)

  mkdirSync(cacheDir, { recursive: true })
  const staging = mkdtempSync(join(cacheDir, '.install-'))
  try {
    log(`fetching locked esbuild tarballs for ${platName}@${version}`)
    const [esbTgz, platTgz] = await Promise.all([
      fetchVerifiedPackage(fetchImpl, esbEntry, 'esbuild'),
      fetchVerifiedPackage(fetchImpl, platEntry, platName),
    ])
    const rels = [
      ['node_modules/esbuild', esbTgz, esbEntry.version],
      [`node_modules/${platName}`, platTgz, platEntry.version],
    ]
    for (const [rel, tgz, expectedVersion] of rels) {
      const dest = join(staging, rel)
      mkdirSync(dest, { recursive: true })
      extractNpmTarball(tgz, dest)
      const manifest = JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8'))
      if (manifest.version !== expectedVersion) {
        throw new Error(`extracted ${rel} version ${manifest.version} != locked ${expectedVersion}`)
      }
    }
    writeFileSync(join(staging, 'package.json'), '{"private":true}\n')
    mkdirSync(join(cacheDir, 'node_modules', '@esbuild'), { recursive: true })
    writeFileSync(join(cacheDir, 'package.json'), '{"private":true}\n')
    for (const [rel] of rels) {
      rmSync(join(cacheDir, rel), { recursive: true, force: true })
      renameSync(join(staging, rel), join(cacheDir, rel))
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return createRequire(join(cacheDir, 'package.json'))('esbuild')
}
