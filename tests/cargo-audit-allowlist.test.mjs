// Keeps tools/audit-allowlist.txt (cargo-audit on the three shipping shell/CLI
// locks) and core/deny.toml [advisories].ignore (cargo-deny on core / velta-core)
// from drifting apart, and pins curve25519-dalek >=4.1.4 in build locks.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('..', import.meta.url)
const read = (rel) => readFileSync(new URL(rel, root), 'utf8')

// cargo-deny gates informational unmaintained advisories; cargo-audit's exit
// code does not, so those two IDs intentionally appear only in deny.toml.
const DENY_ONLY_UNMAINTAINED = ['RUSTSEC-2026-0440', 'RUSTSEC-2026-0543']

function allowlistIds() {
  const ids = read('tools/audit-allowlist.txt')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('RUSTSEC-'))
    .map((l) => l.split(/\s+/)[0])
  return ids
}

function denyIgnoreIds() {
  const toml = read('core/deny.toml').replace(/\r\n/g, '\n')
  const start = toml.indexOf('[advisories]')
  const bodyStart = toml.indexOf('ignore = [', start)
  const bodyEnd = toml.indexOf('\n]', bodyStart)
  assert.ok(start >= 0 && bodyStart > start && bodyEnd > bodyStart, 'deny.toml [advisories].ignore found')
  const lines = toml.slice(bodyStart, bodyEnd).split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
  return [...lines.matchAll(/"(RUSTSEC-\d{4}-\d{4})"/g)].map((m) => m[1])
}

test('audit-allowlist and core/deny.toml ignore sets match modulo documented unmaintained IDs', () => {
  const al = allowlistIds()
  const dn = denyIgnoreIds()
  assert.equal(new Set(al).size, al.length, 'no duplicate IDs in audit-allowlist.txt')
  assert.equal(new Set(dn).size, dn.length, 'no duplicate IDs in deny.toml ignore')
  for (const id of DENY_ONLY_UNMAINTAINED) assert.ok(!al.includes(id), `${id} must not be needed in cargo-audit allowlist`)
  const expectedDeny = [...new Set([...al, ...DENY_ONLY_UNMAINTAINED])].sort()
  assert.deepEqual([...dn].sort(), expectedDeny)
})

test('curve25519-dalek 4.1.3 (RUSTSEC-2026-0620) is neither locked nor allowlisted anywhere', () => {
  assert.ok(!allowlistIds().includes('RUSTSEC-2026-0620'), '0620 absent from audit-allowlist.txt')
  assert.ok(!denyIgnoreIds().includes('RUSTSEC-2026-0620'), '0620 absent from core/deny.toml')
  const locks = [
    'core/Cargo.lock',
    'velta-app/src-tauri/Cargo.lock',
    'velta-kmp/native/rpc-shim/Cargo.lock',
    'packages/velta-cli/Cargo.lock',
    'packages/velta-xfer/Cargo.lock',
  ]
  for (const lock of locks) {
    const txt = read(lock).replace(/\r\n/g, '\n')
    assert.doesNotMatch(txt, /\[\[package\]\]\nname = "curve25519-dalek"\nversion = "4\.1\.3"/, `${lock} has no curve25519-dalek 4.1.3 package`)
    assert.doesNotMatch(txt, /"curve25519-dalek 4\.1\.3"/, `${lock} has no curve25519-dalek 4.1.3 dependency refs`)
  }
})
