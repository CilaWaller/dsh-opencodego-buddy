// 发布前校验：包内容、字节一致性、编码、安装行为、PII。
//
// 用法：node scripts/verify.cjs [zip 路径]
//   默认 <仓库上级>/_archives/opencodego-buddy-<version>.zip（version 读 package.json）
//
// 与 node --test 的分工：测试守的是源码不漂移，本脚本守的是**打出来的包真的能装**。
// 1.10.1 的事故正在后者——包内容全对，安装脚本却不拷 usage-ledger.js。所以除了
// 「包里有什么」，这里还解包出 INSTALL-Windows.ps1 并按它的拷贝名单算一遍覆盖率。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')

const repo = process.env.REPO_ROOT ? path.resolve(process.env.REPO_ROOT) : path.resolve(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'))
const zip = path.resolve(process.argv[2] || path.join(repo, '..', '_archives', `opencodego-buddy-${pkg.version}.zip`))
const staging = path.join(os.tmpdir(), `opencodego-buddy-verify-${pkg.version}`)

let failures = 0
const check = (ok, label, detail = '') => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

if (!fs.existsSync(zip)) {
  console.error(`zip not found: ${zip}`)
  process.exit(2)
}

// ── unpack ──────────────────────────────────────────────────────────────
fs.rmSync(staging, { recursive: true, force: true })
fs.mkdirSync(staging, { recursive: true })
execFileSync('powershell', ['-NoProfile', '-Command', `
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::ExtractToDirectory('${zip.replace(/\//g, '\\')}', '${staging.replace(/\//g, '\\')}')
`], { stdio: 'inherit' })

const root = path.join(staging, 'opencodego-buddy')
check(fs.existsSync(root), 'the archive has a single root folder', path.basename(root))

// ── 1. every manifest file is present ───────────────────────────────────
const pkgPacked = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
console.log('\n[1] package.json files vs package contents')
for (const pattern of pkgPacked.files) {
  if (pattern.includes('*')) {
    const dir = path.join(root, path.dirname(pattern))
    const ext = pattern.slice(pattern.lastIndexOf('/') + 1).replace('*', '')
    const hits = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(ext)) : []
    check(hits.length > 0, `files[] ${pattern}`, `${hits.length} file(s)`)
  } else {
    check(fs.existsSync(path.join(root, pattern)), `files[] ${pattern}`)
  }
}
for (const extra of ['package.json', 'INSTALL-Windows.ps1', 'INSTALL.md', 'LICENSE']) {
  check(fs.existsSync(path.join(root, extra)), extra)
}

// ── 2. the installer actually copies what the host imports ──────────────
// 这是 1.10.1 事故的直接复现点：包里有 usage-ledger.js，$files 里没有。
// 只验「包里有」不够，必须按安装脚本的拷贝名单算覆盖率。
console.log('\n[2] the installer copies every runtime import')
const installer = fs.readFileSync(path.join(root, 'INSTALL-Windows.ps1'), 'utf8').replace(/^\uFEFF/, '')
const bom = fs.readFileSync(path.join(root, 'INSTALL-Windows.ps1')).subarray(0, 3)
check(bom[0] === 0xef && bom[1] === 0xbb && bom[2] === 0xbf, 'the installer has a UTF-8 BOM')
check(!/v\d+\.\d+\.\d+/.test(installer), 'the installer hardcodes no version')

function psArray(name) {
  const pattern = name === 'files'
    ? /\$files = @\(([^)]*)\)\s*\|/s
    : new RegExp(`\\$${name} = @\\(([^)]*)\\)`, 's')
  const match = installer.match(pattern)
  return match ? new Set([...match[1].matchAll(/'([^']*)'/g)].map((m) => m[1])) : new Set()
}
const copied = psArray('files')
const required = psArray('required')
for (const source of ['index.js', 'catalog.js', 'commandcode.js', 'nvidia.js', 'typert.host.js', 'client.js', 'usage-ledger.js']) {
  const body = fs.readFileSync(path.join(root, source), 'utf8').replace(/^\uFEFF/, '')
  const imports = [...body.matchAll(/from\s+'\.\/([^']+)'/g)].map((m) => m[1])
  for (const imported of imports) {
    check(copied.has(imported), `the installer copies ${imported}`, `imported by ${source}`)
    check(required.has(imported), `the installer requires ${imported}`)
  }
}
check(copied.has('LICENSE'), 'the installer copies LICENSE')

// ── 3. byte-identical to the repo ───────────────────────────────────────
console.log('\n[3] package bytes match the repo')
const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const mismatched = []
for (const file of pkgPacked.files.flatMap((pattern) => (pattern.includes('*')
  ? fs.readdirSync(path.join(repo, path.dirname(pattern))).filter((n) => n.endsWith(pattern.slice(pattern.lastIndexOf('/') + 1).replace('*', ''))).map((n) => path.join(path.dirname(pattern), n))
  : (fs.statSync(path.join(repo, pattern)).isDirectory()
    ? fs.readdirSync(path.join(repo, pattern)).map((n) => path.join(pattern, n))
    : [pattern])))) {
  const a = path.join(repo, file)
  const b = path.join(root, file)
  if (!fs.existsSync(b)) { mismatched.push(`${file} (absent)`); continue }
  if (sha(a) !== sha(b)) mismatched.push(file)
}
check(mismatched.length === 0, 'every packed file is byte-identical to the repo', mismatched.join(', '))

// ── 4. encoding: Chinese must survive the round trip ────────────────────
console.log('\n[4] encoding')
const zh = JSON.parse(fs.readFileSync(path.join(root, 'locale/zh.json'), 'utf8'))
check(zh.meta.description.includes('刷新页') && zh.meta.description.includes('用量卡'),
  'locale/zh.json keeps its Chinese text', zh.meta.description.slice(0, 24))
const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
check(client.includes('用量') && client.includes('一键探活'), 'client.js keeps its Chinese strings')
const det = fs.readFileSync(path.join(root, 'docs/DETAIL.md'), 'utf8')
check(det.includes('用量页') && det.includes('柱状图'), 'docs/DETAIL.md keeps its Chinese text')
const yml = fs.readFileSync(path.join(root, 'awesome-entry.yml'), 'utf8')
check(yml.includes('探活') && yml.includes('用量'), 'awesome-entry.yml keeps its Chinese text')
for (const file of ['locale/zh.json', 'client.js', 'docs/DETAIL.md', 'awesome-entry.yml', 'docs/CHANGELOG.md']) {
  check(!fs.readFileSync(path.join(root, file), 'utf8').includes('\uFFFD'), `${file} has no replacement characters`)
}

// ── 5. awesome-entry.yml parses and has no colon trap ───────────────────
console.log('\n[5] awesome-entry.yml')
// 冒号陷阱：`en: 'text with: colon'` 里未被引号包住的冒号+空格会被 YAML 解析成
// 嵌套 key，整段描述散掉。CI 的 validate job 只认远端字节，所以本地必须真解析。
// 装了 js-yaml 用它；没装就用下面这个只覆盖本文件形态的小解析器（同样会拒绝陷阱）。
const yamlLoad = (() => {
  try { return require('js-yaml').load } catch { /* not installed — fall back below */ }
  return null
})()

function parseEntryYaml(text) {
  const out = {}
  let parent = null
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').replace(/\s+$/, '')
    if (!line.trim()) continue
    const m = line.match(/^(\s*)([A-Za-z_][\w-]*):(?:\s+(.*))?$/)
    if (!m) throw new Error(`not a key/value line: ${line}`)
    const [, indent, key, rest] = m
    const value = (rest ?? '').trim()
    if (value.startsWith("'")) {
      // Single-quoted YAML scalar: '' is an escaped quote, and the value may
      // safely contain ': '.
      const body = value.slice(1)
      let scalar = ''
      let closed = false
      for (let i = 0; i < body.length; i += 1) {
        if (body[i] === "'") {
          if (body[i + 1] === "'") { scalar += "'"; i += 1; continue }
          closed = true
          break
        }
        scalar += body[i]
      }
      if (!closed) throw new Error(`unterminated quoted value for ${key}`)
      if (indent.length === 0) out[key] = scalar
      else parent[key] = scalar
      continue
    }
    if (value === '') {
      parent = {}
      out[key] = parent
      continue
    }
    // Unquoted scalar: a colon followed by a space here would start a nested
    // mapping, i.e. exactly the awesome-dsh-plugin rejection this file hit once.
    if (/:(\s|$)/.test(value)) {
      throw new Error(`unquoted colon+space in ${key}: ${value.slice(0, 40)}`)
    }
    if (indent.length === 0) out[key] = value
    else parent[key] = value
  }
  return out
}

const entry = yamlLoad ? yamlLoad(yml) : parseEntryYaml(yml)
check(entry?.name === 'CilaWaller/opencodego-buddy', 'name', String(entry?.name))
check(entry?.url === 'https://github.com/CilaWaller/opencodego-buddy', 'url', String(entry?.url))
check(entry?.category === 'model', 'category', String(entry?.category))
check(String(entry?.icon).startsWith('https://raw.githubusercontent.com/'), 'icon is a GitHub raw link')
check(typeof entry?.description?.en === 'string' && entry.description.en.length > 80, 'en description',
  `${entry?.description?.en?.length ?? 0} chars`)
check(typeof entry?.description?.zh === 'string' && entry.description.zh.length > 40, 'zh description',
  `${entry?.description?.zh?.length ?? 0} chars`)

// 阴性对照：证明"冒号陷阱"这一关是活的。
const rejectsColonTrap = (() => {
  try {
    parseEntryYaml("name: 'CilaWaller/opencodego-buddy'\ncategory: model\nnote: text with: colon\n")
    return false
  } catch { return true }
})()
check(rejectsColonTrap, 'the colon trap is rejected (negative control)')

// ── 6. the version agrees everywhere ────────────────────────────────────
console.log('\n[6] version')
check(pkgPacked.version === pkg.version, 'package.json version matches the repo', pkgPacked.version)
const changelogTop = fs.readFileSync(path.join(root, 'docs/CHANGELOG.md'), 'utf8').match(/^## (\d+\.\d+\.\d+)/m)
check(changelogTop?.[1] === pkg.version, 'the changelog leads with the shipped version', String(changelogTop?.[1]))
check(pkgPacked.files.includes('usage-ledger.js') && fs.existsSync(path.join(root, 'usage-ledger.js')),
  'the ledger module is packed')

// ── 7. PII scan ─────────────────────────────────────────────────────────
console.log('\n[7] personal data scan')
const patterns = [
  [/\b(?:nvapi|sk|gho|ghp|github_pat)_[A-Za-z0-9_-]{12,}/, 'an API-key-shaped token'],
  [/\bBearer\s+[A-Za-z0-9._-]{20,}/, 'a bearer header'],
  [/yj043037/, 'the workspace OpenWrt password'],
  [/\b1234\b/, 'the workspace V100 password'],
  [/BIT_FD/, 'the local user name'],
  [/\b[A-Za-z]:\\?Users?\\[^\s'"]+/i, 'an absolute home path'],
  // npm spec like `pkg@1.2.3` is not an email address; require a two-or-more
  // character domain TLD after a dot in the host part.
  [/[\w.+-]+@[\w-]+\.[A-Za-z]{2,}/, 'an email address'],
]
// The owner name is legitimate in exactly three places: the listing metadata
// (which names the repository), the LICENSE copyright line, and the public
// repository URL npm stores in package.json. Anywhere else it would be a
// stray personal detail.
const OWNER_ALLOWED = new Set(['awesome-entry.yml', 'LICENSE', 'package.json'])
const textFiles = []
const walk = (dir) => {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name)
    if (item.isDirectory()) walk(full)
    else if (!/\.(png|ico|jpg|svg|zip)$/.test(item.name)) textFiles.push(full)
  }
}
walk(root)
const pii = []
for (const file of textFiles) {
  const text = fs.readFileSync(file, 'utf8')
  for (const [re, label] of patterns) {
    if (re.test(text)) pii.push(`${path.relative(root, file)}: ${label}`)
  }
  const rel = path.relative(root, file).replace(/[/\\]/g, '/')
  if (!OWNER_ALLOWED.has(rel) && /CilaWaller/i.test(text)) pii.push(`${rel}: the repository owner`)
}
check(pii.length === 0, `no personal data in ${textFiles.length} text files`, pii.join('; '))

fs.rmSync(staging, { recursive: true, force: true })
console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`)
process.exit(failures === 0 ? 0 : 1)
