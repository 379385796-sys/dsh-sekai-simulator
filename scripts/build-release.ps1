# DSH Sekai Simulator 发行构建脚本（Windows PowerShell 5.1 / pwsh 7 通用）
# 用法： powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-release.ps1
# 产出： release\local-dsh-sekai-simulator-<version>.tgz、release\SHA256SUMS.txt、release\release-lock-<version>.json
param(
  [string]$OutDir = "release",
  [string]$NodeExe = "",
  [string]$PnpmMjs = ""
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

function Find-Node {
  param([string]$Explicit)
  if ($Explicit -and (Test-Path $Explicit)) { return $Explicit }
  $candidates = @(
    (Join-Path $env:USERPROFILE ".dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe")
  )
  if ($env:DSH_HOME) {
    $candidates += (Join-Path $env:DSH_HOME "dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe")
  }
  foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { return $c } }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw "找不到 node。请用 -NodeExe 指定，或安装 Node 24。"
}

function Find-Pnpm {
  param([string]$Node, [string]$Explicit)
  if ($Explicit -and (Test-Path $Explicit)) { return $Explicit }
  $candidates = @(
    (Join-Path $env:USERPROFILE ".dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs")
  )
  if ($env:DSH_HOME) {
    $candidates += (Join-Path $env:DSH_HOME "dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs")
  }
  foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { return $c } }
  $cmd = Get-Command pnpm -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw "找不到 pnpm。请用 -PnpmMjs 指定 pnpm.mjs 或 pnpm 可执行文件。"
}

$node = Find-Node $NodeExe
$pnpm = Find-Pnpm $node $PnpmMjs
$pkg = Get-Content "package.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $pkg.version
"使用 node: $node"
"使用 pnpm: $pnpm"
"构建版本: $($pkg.name)@$version"

if (Test-Path $OutDir) { Remove-Item -Recurse -Force $OutDir }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

& $node $pnpm pack --pack-destination $OutDir
if ($LASTEXITCODE -ne 0) { throw "pnpm pack 失败（exit $LASTEXITCODE）" }

$tgz = Get-ChildItem (Join-Path $OutDir "*.tgz") | Select-Object -First 1
if (-not $tgz) { throw "未生成 tgz" }
$sha = (Get-FileHash $tgz.FullName -Algorithm SHA256).Hash.ToLower()

# 结构检查（含 tarball 内容）
& $node "scripts/check-package.mjs" --tarball $tgz.FullName
if ($LASTEXITCODE -ne 0) { throw "包结构检查失败" }

# 规则清单哈希
$ruleManifest = Join-Path $repo "production-rules\manifest.json"
$ruleSha = (Get-FileHash $ruleManifest -Algorithm SHA256).Hash.ToLower()
$pkgSha = (Get-FileHash (Join-Path $repo "package.json") -Algorithm SHA256).Hash.ToLower()

# 宿主版本（可选探测）
$hostVersion = $env:DSH_HOST_VERSION
if (-not $hostVersion) {
  $installDir = $env:DSH_INSTALL_DIR
  if ($installDir) {
    $hostPkg = Join-Path $installDir "package.json"
    if (Test-Path $hostPkg) { $hostVersion = (Get-Content $hostPkg -Raw -Encoding UTF8 | ConvertFrom-Json).version }
  }
}
if (-not $hostVersion) { $hostVersion = "0.2.2-rc.5" }

$sums = "{0}  {1}" -f $sha, $tgz.Name
Set-Content -Path (Join-Path $OutDir "SHA256SUMS.txt") -Value $sums -Encoding ascii

$lock = [ordered]@{
  name = $pkg.name
  version = $version
  build = "simulation-core-beta1"
  packageJsonSha256 = $pkgSha
  tarball = $tgz.Name
  tarballBytes = $tgz.Length
  tarballSha256 = $sha
  ruleManifestSha256 = $ruleSha
  host = [ordered]@{ desktop = $hostVersion }
  builtAt = (Get-Date).ToString("yyyy-MM-ddTHH:mm:sszzz")
}
$lock | ConvertTo-Json -Depth 5 | Set-Content -Path (Join-Path $OutDir "release-lock-$version.json") -Encoding utf8

""
"=== 发行完成 ==="
"tarball : $($tgz.FullName)"
"bytes   : $($tgz.Length)"
"sha256  : $sha"
"rule    : $ruleSha"
"lock    : $(Join-Path $OutDir "release-lock-$version.json")"
"sums    : $(Join-Path $OutDir "SHA256SUMS.txt")"
