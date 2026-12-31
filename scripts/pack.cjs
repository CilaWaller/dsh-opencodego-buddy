// 打包成自包含 zip：只含运行时必需文件，清单来自 package.json 的 files。
//
// 用法：node scripts/pack.cjs [输出目录]
//   输出目录默认 <仓库上级>/_archives；产物名 opencodego-buddy-<version>.zip
//   REPO_ROOT=<目录> 可指定要打包的源码树（默认仓库本身），用于从某个提交
//   的干净工作树打包发布物，与正在进行中的编辑互不干扰。
//
// 打包前必须满足（否则直接抛错）：
//   1. files 里每条都在磁盘上（glob 至少命中一个）；
//   2. index.js / nvidia.js / typert.host.js / client.js 的相对导入全部在包里；
//   3. INSTALL-Windows.ps1 带 UTF-8 BOM（编辑工具会剥掉它，先跑 scripts/add-bom.cjs）；
//   4. node --test 全绿（本脚本不代跑，见 .github/workflows）。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const repo = process.env.REPO_ROOT ? path.resolve(process.env.REPO_ROOT) : path.resolve(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'))
const version = pkg.version
const outDir = path.resolve(process.argv[2] || path.join(repo, '..', '_archives'))
const out = path.join(outDir, `opencodego-buddy-${version}.zip`)

// The manifest lists directories; expand them into their files.
function expand(pattern) {
  if (!pattern.includes('*')) {
    const full = path.join(repo, pattern)
    if (!fs.existsSync(full)) throw new Error(`files[] missing on disk: ${pattern}`)
    if (fs.statSync(full).isDirectory()) {
      return fs.readdirSync(full).map((name) => path.join(pattern, name))
    }
    return [pattern]
  }
  const dir = pattern.slice(0, pattern.lastIndexOf('/'))
  const ext = pattern.slice(pattern.lastIndexOf('/') + 1).replace('*', '')
  return fs.readdirSync(path.join(repo, dir))
    .filter((name) => name.endsWith(ext))
    .map((name) => path.join(dir, name))
}

const files = [...new Set(pkg.files.flatMap(expand))].sort()

// 导入集合 ⊆ 打包集合。1.10.1 的事故就是这一步没人守：usage-ledger.js 在包里，
// 安装脚本却不拷它，全新安装整个 bundle 解析失败。打包时再查一次，双保险。
const SOURCES = ['index.js', 'catalog.js', 'commandcode.js', 'nvidia.js', 'free-probe.js', 'providers.js', 'typert.host.js', 'client.js', 'usage-ledger.js', 'free-methods.js', 'opendesign.js']
for (const source of SOURCES) {
  const body = fs.readFileSync(path.join(repo, source), 'utf8').replace(/^\uFEFF/, '')
  for (const match of body.matchAll(/from\s+'\.\/([^']+)'/g)) {
    if (!files.includes(match[1])) throw new Error(`imported but not packed: ${match[1]}`)
  }
}
for (const extra of ['package.json', 'INSTALL-Windows.ps1', 'INSTALL.md', 'LICENSE']) {
  if (!files.includes(extra)) throw new Error(`not packed: ${extra}`)
}
const bom = fs.readFileSync(path.join(repo, 'INSTALL-Windows.ps1')).subarray(0, 3)
if (!(bom[0] === 0xef && bom[1] === 0xbb && bom[2] === 0xbf)) {
  throw new Error('INSTALL-Windows.ps1 has no UTF-8 BOM — run: node scripts/add-bom.cjs INSTALL-Windows.ps1')
}

console.log(`packing opencodego-buddy ${version}`)
for (const file of files) console.log('  ', file)

// CI 只跑前置校验、不产出 zip：PACK_CHECK_ONLY=1 node scripts/pack.cjs
if (process.env.PACK_CHECK_ONLY === '1') {
  console.log('pack preconditions passed (PACK_CHECK_ONLY=1 — nothing written)')
  process.exit(0)
}

// Stage outside the repo so the working tree stays clean. The zip keeps a
// single root folder (opencodego-buddy/) so an unzip lands one folder, the
// same shape every earlier release had. Zip through .NET's ZipFile rather
// than tar: tar silently dropped three of the eighteen files (the installer
// and its guide), which would have shipped a package that cannot install itself.
const packTmp = path.join(os.tmpdir(), `opencodego-buddy-pack-${version}`)
const staging = path.join(packTmp, 'opencodego-buddy')
fs.rmSync(packTmp, { recursive: true, force: true })
for (const file of files) {
  const dest = path.join(staging, file)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(path.join(repo, file), dest)
}

fs.mkdirSync(outDir, { recursive: true })
fs.rmSync(out, { force: true })

const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = '${packTmp.replace(/\//g, '\\')}'
$out = '${out.replace(/\//g, '\\')}'
$zip = [IO.Compression.ZipFile]::Open($out, 'Create')
try {
  Get-ChildItem -LiteralPath $root -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($root.Length + 1).Replace('\\', '/')
    [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally { $zip.Dispose() }
`
execFileSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'inherit' })
fs.rmSync(packTmp, { recursive: true, force: true })

console.log(`packed -> ${out} (${fs.statSync(out).size} bytes, ${files.length} files)`)
