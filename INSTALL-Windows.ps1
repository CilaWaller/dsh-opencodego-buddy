<#
.SYNOPSIS
  安装 / 卸载 opencodego-buddy（DSH desktop profile）。

.USAGE
  安装：
    1) 解压整个安装包到一个文件夹
    2) 在该文件夹打开 PowerShell，运行：
         powershell -ExecutionPolicy Bypass -File .\INSTALL-Windows.ps1
    3) 完全退出并重启 DSH 一次，打开 设置 -> 模型目录刷新 验证

  卸载：
       .\INSTALL-Windows.ps1 -Uninstall

  若你的 profile 不在默认位置，用 -ProfileDir 指定：
       .\INSTALL-Windows.ps1 -ProfileDir "D:\some\.dsh\profiles\myprofile"
#>
param(
  [string]$ProfileDir = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop'),
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$src = $PSScriptRoot
$dst = Join-Path $ProfileDir '.profile-src\opencodego-buddy'
$pkgPath = Join-Path $ProfileDir 'package.json'
$pluginName = 'opencodego-buddy'

if (-not (Test-Path -LiteralPath $ProfileDir)) {
  $profilesRoot = Join-Path $env:USERPROFILE '.dsh\profiles'
  $found = if (Test-Path -LiteralPath $profilesRoot) {
    (Get-ChildItem -LiteralPath $profilesRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }) -join "`n  "
  } else { '(无)' }
  throw "找不到 DSH profile：$ProfileDir`n当前检测到的 profile：`n  $found`n请用 -ProfileDir 参数指定正确目录。"
}
if (-not (Test-Path -LiteralPath $pkgPath)) {
  throw "profile 缺少 package.json：$pkgPath"
}
Write-Host "目标 profile: $ProfileDir"

# 版本号从安装包里的 package.json 读，脚本里不再硬编码——写死的版本号会随
# 功能演进悄悄过期（上一个补丁版之前，这里一直停在更早的版本号上）。
$pluginVersion = 'unknown'
try {
  $pluginVersion = (Get-Content -LiteralPath (Join-Path $src 'package.json') -Raw -Encoding UTF8 |
    ConvertFrom-Json).version
} catch {
  throw "无法读取 $src\package.json 的 version 字段：$($_.Exception.Message)"
}
Write-Host "插件版本: $pluginVersion"

# DSH 自带的 node/pnpm（用于 pnpm install 与无损改写 package.json）
$rtBase = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies'
$node = Join-Path $rtBase 'node\bin\node.exe'
$pnpm = Join-Path $rtBase 'pnpm\bin\pnpm.mjs'
$hasNode = (Test-Path -LiteralPath $node) -and (Test-Path -LiteralPath $pnpm)

function Invoke-PnpmInstall {
  if (-not $hasNode) {
    Write-Warning "未在 $rtBase 找到 DSH 自带的 node/pnpm。`n请稍后手动执行：`n  pnpm install --dir `"$ProfileDir`" --config.file-link=copy --no-frozen-lockfile"
    return
  }
  Write-Host '使用 DSH 的 pnpm 安装...'
  & $node $pnpm install --dir $ProfileDir --config.file-link=copy --no-frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw "pnpm install 失败，退出码 $LASTEXITCODE" }
}

# 用 Node 改写 profile 的 package.json：只增删本插件相关字段，保持 2 空格缩进，
# 避免 ConvertTo-Json 把整个文件重排（旧做法会丢失原有格式）。
$mutatorSource = @'
const fs = require('fs')
const [pkgPath, mode, name] = process.argv.slice(2)
const raw = fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, '')
const pkg = JSON.parse(raw)
if (mode === 'install') {
  pkg.dependencies = pkg.dependencies || {}
  pkg.dependencies[name] = 'file:./.profile-src/' + name
  pkg.dsh = pkg.dsh || {}
  pkg.dsh.profile = pkg.dsh.profile || {}
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
  if (!bundles.includes(name)) bundles.push(name)
  pkg.dsh.profile.bundles = bundles
} else {
  if (pkg.dependencies) delete pkg.dependencies[name]
  if (pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)) {
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== name)
  }
}
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
'@

# Windows PowerShell 5.1 没有 utf8NoBOM，用 .NET 写无 BOM 的 UTF-8。
function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $utf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false
  [System.IO.File]::WriteAllText($Path, $Text, $utf8)
}

function Edit-ProfilePackage([string]$Mode) {
  if ($hasNode) {
    $scriptPath = Join-Path $env:TEMP 'opencodego-buddy-profile-pkg.cjs'
    Write-Utf8NoBom $scriptPath $mutatorSource
    & $node $scriptPath $pkgPath $Mode $pluginName
    if ($LASTEXITCODE -ne 0) { throw "改写 profile package.json 失败，退出码 $LASTEXITCODE" }
    return
  }

  # 兜底：没有 DSH node 时用 PowerShell 改写（会重排 JSON 格式）。
  $pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($Mode -eq 'install') {
    if (-not $pkg.dependencies) { $pkg | Add-Member -NotePropertyName 'dependencies' -NotePropertyValue ([ordered]@{}) }
    $pkg.dependencies | Add-Member -NotePropertyName $pluginName `
      -NotePropertyValue "file:./.profile-src/$pluginName" -Force
    if (-not $pkg.dsh) { $pkg | Add-Member -NotePropertyName 'dsh' -NotePropertyValue ([ordered]@{}) }
    if (-not $pkg.dsh.profile) { $pkg.dsh | Add-Member -NotePropertyName 'profile' -NotePropertyValue ([ordered]@{}) }
    $bundles = @($pkg.dsh.profile.bundles)
    if ($bundles -notcontains $pluginName) { $bundles = @($bundles) + @($pluginName) }
    $pkg.dsh.profile.bundles = $bundles
  } else {
    if ($pkg.dependencies -and $pkg.dependencies.PSObject.Properties[$pluginName]) {
      $pkg.dependencies.PSObject.Properties.Remove($pluginName)
    }
    if ($pkg.dsh -and $pkg.dsh.profile) {
      $pkg.dsh.profile.bundles = @($pkg.dsh.profile.bundles) | Where-Object { $_ -ne $pluginName }
    }
  }
  $tmp = "$pkgPath.tmp"
  $jsonText = $pkg | ConvertTo-Json -Depth 20
  Write-Utf8NoBom $tmp ($jsonText + "`n")
  Move-Item -LiteralPath $tmp -Destination $pkgPath -Force
}

function Backup-File([string]$Path) {
  if (Test-Path -LiteralPath $Path) {
    $backup = "$Path.bak-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
    Copy-Item -LiteralPath $Path -Destination $backup -Force
    Write-Host "已备份：$backup"
  }
}

if ($Uninstall) {
  Write-Host '卸载 opencodego-buddy...'
  Backup-File $pkgPath
  Edit-ProfilePackage 'uninstall'
  if (Test-Path -LiteralPath $dst) {
    Remove-Item -LiteralPath $dst -Recurse -Force
    Write-Host "已删除：$dst"
  }
  Invoke-PnpmInstall
  Write-Host ''
  Write-Host '卸载完成。请完全退出并重启 DSH。'
  Write-Host '（状态文件 ~/.dsh/opencodego-buddy-state.json、~/.dsh/commandcode-buddy-state.json 与 ~/.dsh/nvidia-buddy-state.json 保留，如需清理可手动删除。）'
  return
}

# 1) 校验安装包完整
$required = @(
  'package.json', 'index.js', 'client.js', 'typert.host.js', 'methods.js',
  'nvidia.js', 'nv-methods.js', 'free-methods.js', 'usage-ledger.js', 'catalog.js', 'commandcode.js',
  'providers.js', 'free-probe.js', 'opendesign.js',
  'cordis.patch.yml', 'icon.svg', 'INSTALL-Windows.ps1', 'INSTALL.md', 'README.md', 'LICENSE'
)
foreach ($name in $required) {
  if (-not (Test-Path -LiteralPath (Join-Path $src $name))) {
    throw "插件文件不完整：$src 下缺少 $name，请解压整个安装包后再运行。"
  }
}
# 分发包的 manifest（package.json 的 files）列出的每个文件都必须在场：一个缺失
# 的资源会让 Plugin Manager 显示空的图标或失败的详情页，而不是亮着的报错。
$manifest = Get-Content -LiteralPath (Join-Path $src 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($pattern in $manifest.files) {
  # files 里的 glob 只需检查存在性；文档/语言包这类整目录复制即可。
  if ($pattern -notmatch '\*' -and -not (Test-Path -LiteralPath (Join-Path $src $pattern))) {
    throw "package.json 的 files 声明了 $pattern，但安装包里没有它。"
  }
}
# 2) 只复制真正随插件运行的目录，把源码里的测试、备份、临时文件留在原处
$districts = @('docs', 'locale')
$files = @(
  'package.json', 'index.js', 'client.js', 'typert.host.js', 'methods.js',
  'nvidia.js', 'nv-methods.js', 'free-methods.js', 'usage-ledger.js', 'catalog.js', 'commandcode.js',
  'providers.js', 'free-probe.js', 'opendesign.js',
  'cordis.patch.yml', 'icon.svg', 'INSTALL-Windows.ps1', 'INSTALL.md', 'README.md', 'LICENSE'
) | Where-Object { Test-Path -LiteralPath (Join-Path $src $_) }
# 拷贝清单必须覆盖运行时导入集合（test/install-manifest.test.js 也守这件事）：
# index.js 静态导入 usage-ledger.js，漏拷它会让整个 bundle 解析失败。这条
# 检查在 $files 赋值之后——放在它前面时 $files 还是 $null，任何条目都会误报。
foreach ($name in $required) {
  if ($files -notcontains $name) {
    throw "拷贝清单漏了运行时文件 $name（在完整性清单里但不会复制）。"
  }
}
New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
if (Test-Path -LiteralPath $dst) {
  $old = "$dst.bak"
  if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
  Move-Item -LiteralPath $dst -Destination $old
  Write-Host "旧版本已移动到：$old"
}
New-Item -ItemType Directory -Path $dst -Force | Out-Null
foreach ($file in $files) {
  Copy-Item -LiteralPath (Join-Path $src $file) -Destination $dst -Force
}
foreach ($dir in $districts) {
  if (Test-Path -LiteralPath (Join-Path $src $dir)) {
    Copy-Item -LiteralPath (Join-Path $src $dir) -Destination $dst -Recurse -Force
  }
}
Write-Host "已复制插件到：$dst（$($files.Count) 个文件 + $($districts.Count) 个目录）"

# 3) 更新 profile 的 package.json（dependencies + bundles）
Backup-File $pkgPath
Edit-ProfilePackage 'install'
Write-Host '已更新 profile 的 package.json'

# 4) 安装依赖
Invoke-PnpmInstall

# 5) pnpm 认为 file: 依赖"没变"时会跳过整个 resolution step，node_modules 里的
#    副本就停留在旧版——而 DSH 加载的恰恰是那份。所以这里必须把 .profile-src
#    的最新内容强制同步过去，并逐文件哈希校验；差一个文件就报错退出。
$nmDst = Join-Path $ProfileDir 'node_modules\opencodego-buddy'
if (Test-Path -LiteralPath $nmDst) { Remove-Item -LiteralPath $nmDst -Recurse -Force }
New-Item -ItemType Directory -Path $nmDst -Force | Out-Null
foreach ($item in (Get-ChildItem -LiteralPath $dst -Recurse -File)) {
  $rel = $item.FullName.Substring($dst.Length + 1)
  $target = Join-Path $nmDst $rel
  New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
  Copy-Item -LiteralPath $item.FullName -Destination $target -Force
}
$mismatch = 0
foreach ($item in (Get-ChildItem -LiteralPath $nmDst -Recurse -File)) {
  $rel = $item.FullName.Substring($nmDst.Length + 1)
  $ref = Join-Path $dst $rel
  if ((Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash -ne
      (Get-FileHash -LiteralPath $ref -Algorithm SHA256).Hash) { $mismatch += 1 }
}
if ($mismatch -gt 0) { throw "node_modules 同步后仍有 $mismatch 个文件与 .profile-src 不一致" }
Write-Host "已同步 node_modules 副本（逐文件哈希校验通过）"

Write-Host ''
Write-Host '安装完成。请打开 DSH，进入 设置 -> 模型目录刷新 验证面板是否出现。'
Write-Host '若设置里没出现，完全退出并重启 DSH 一次（首次加载新 bundle 可能需要）。'
