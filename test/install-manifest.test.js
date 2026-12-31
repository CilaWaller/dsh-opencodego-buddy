import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

const root = new URL('..', import.meta.url)
const at = (rel) => new URL(rel, root)
/** Strip a BOM before parsing: PowerShell-written files carry one. */
const text = (rel) => readFileSync(at(rel), 'utf8').replace(/^\uFEFF/, '')

const pkg = JSON.parse(text('package.json'))
const installer = text('INSTALL-Windows.ps1')

/**
 * One PowerShell array literal → the list of quoted entries in it.
 *
 * The installer is the only install path for the self-contained zip, and its
 * copy list is a hand-written third list next to the imports and `files`. It
 * drifted once already (1.10.0 added `usage-ledger.js` and the installer was
 * never told), which breaks a fresh install outright — `index.js` imports it
 * statically, so the bundle fails to resolve and the settings page never
 * appears. These tests keep the three lists honest.
 */
function psArray(name) {
  const pattern = name === 'files'
    ? /\$files = @\(([^)]*)\)\s*\|/s
    : new RegExp(`\\$${name} = @\\(([^)]*)\\)`, 's')
  const match = installer.match(pattern)
  assert.ok(match, `INSTALL-Windows.ps1 declares $${name}`)
  return new Set([...match[1].matchAll(/'([^']*)'/g)].map((m) => m[1]))
}

const REQUIRED = psArray('required')
const COPIED = psArray('files')

/** Files whose relative imports define what the host half needs at runtime. */
const SOURCES = ['index.js', 'catalog.js', 'commandcode.js', 'nvidia.js', 'free-probe.js', 'providers.js', 'usage-ledger.js', 'typert.host.js', 'client.js', 'free-methods.js', 'opendesign.js']

const imports = new Set()
for (const source of SOURCES) {
  assert.ok(existsSync(at(source)), `${source} exists`)
  for (const match of text(source).matchAll(/from\s+'\.\/([^']+)'/g)) imports.add(match[1])
  for (const match of text(source).matchAll(/^\s*import\s+'\.\/([^']+)'/gm)) imports.add(match[1])
}

test('install manifest: every imported module is copied by the installer', () => {
  const missing = [...imports].filter((file) => !COPIED.has(file)).sort()
  assert.deepEqual(missing, [], `the installer copies these: ${missing.join(', ')}`)
})

test('install manifest: every imported module is required to be present', () => {
  const missing = [...imports].filter((file) => !REQUIRED.has(file)).sort()
  assert.deepEqual(missing, [], `the installer requires these: ${missing.join(', ')}`)
})

test('install manifest: every imported module is in package.json files', () => {
  const missing = [...imports].filter((file) => !pkg.files.includes(file)).sort()
  assert.deepEqual(missing, [], `package.json files lists these: ${missing.join(', ')}`)
})

test('install manifest: the license ships with the install', () => {
  assert.ok(COPIED.has('LICENSE'), 'the installer copies LICENSE')
  assert.ok(pkg.files.includes('LICENSE'), 'package.json files lists LICENSE')
})

test('install manifest: package.json files covers everything the installer copies', () => {
  const missing = [...COPIED].filter((file) => !pkg.files.includes(file)).sort()
  assert.deepEqual(missing, [], `files is missing: ${missing.join(', ')}`)
})

test('install manifest: every files entry exists on disk', () => {
  for (const entry of pkg.files) {
    if (entry.includes('*')) {
      const dir = at(entry.split('*')[0])
      assert.ok(existsSync(dir), `${entry} (glob) has a directory`)
    } else {
      assert.ok(existsSync(at(entry)), `files lists ${entry}, which exists`)
    }
  }
})

test('install manifest: the installer never hardcodes a version', () => {
  // The synopsis used to carry v1.9.2 while the plugin shipped 1.10.1. The
  // version is read from package.json at runtime now, so it cannot drift.
  assert.doesNotMatch(installer, /v\d+\.\d+\.\d+/, 'no stale version literal in the installer')
  assert.match(installer, /\$pluginVersion = \(/, 'the installer reads the version at runtime')
})

test('install manifest: the installer has a UTF-8 BOM', () => {
  // PowerShell 5.1 decodes a BOM-less .ps1 as GBK: the Chinese help text
  // shatters into mojibake and the script no longer parses at all.
  const head = readFileSync(at('INSTALL-Windows.ps1')).subarray(0, 3)
  assert.deepEqual([...head], [0xEF, 0xBB, 0xBF], 'INSTALL-Windows.ps1 starts with a UTF-8 BOM')
})

test('install manifest: the changelog leads with the shipped version', () => {
  const top = text('docs/CHANGELOG.md').match(/^## (\d+\.\d+\.\d+)/m)
  assert.ok(top, 'the changelog has a version entry')
  assert.equal(top[1], pkg.version, `changelog leads with ${pkg.version}`)
})

test('install manifest: no shipped file carries a local absolute path', () => {
  // The packaging helper once hard-coded `C:/Users/<name>/.dsh/profiles/...`.
  // A home path names the machine it came from, so it must never reach git.
  const shipped = [...SOURCES, 'package.json', 'INSTALL-Windows.ps1', 'INSTALL.md',
    'README.md', 'awesome-entry.yml', 'cordis.patch.yml', 'LICENSE',
    'locale/en.json', 'locale/zh.json', 'docs/CHANGELOG.md', 'docs/DETAIL.md']
  for (const file of shipped) {
    const body = text(file)
    assert.doesNotMatch(body, /[A-Za-z]:[\\/]Users[\\/][^`\s'"]+/, `${file} carries no home path`)
    assert.doesNotMatch(body, /BIT_FD/, `${file} carries no local user name`)
  }
})
