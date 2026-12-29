# DSH Sekai Simulator release build script (Windows PowerShell 5.1 / pwsh 7 compatible; pure ASCII)
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-release.ps1
# Before packaging, the script runs the dependency alignment check and the full
# source/test/*.test.mjs suite with the required test environment; any failure aborts
# the build. There is intentionally no skip switch, and no existing directory is
# deleted recursively.
# Output: release\local-dsh-sekai-simulator-<version>.tgz, release\SHA256SUMS.txt, release\release-lock-<version>.json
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
  throw "node not found. Pass -NodeExe or install Node 24."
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
  throw "pnpm not found. Pass -PnpmMjs or install pnpm."
}

$node = Find-Node $NodeExe
$pnpm = Find-Pnpm $node $PnpmMjs
$pkg = Get-Content "package.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $pkg.version
"using node : $node"
"using pnpm : $pnpm"
"building   : $($pkg.name)@$version"

# ---- Release test gate (T-03): unconditional, before any staging or packaging ----
# scripts/release-test-gate.ps1 runs the dependency alignment preflight and then the
# full source/test/*.test.mjs suite (sorted, serial, --test-concurrency=1) with
# SEKAI_RULE_INTEGRITY_TEST=1 and D1B_RUNTIME_REQUIRE pointing at the repo's
# node_modules/@deepseek-ai/dsh-llm/package.json. Any failure throws here, before
# release\ or .pack-* is created. There is intentionally no skip switch.
$prevEap = $ErrorActionPreference
& (Join-Path $PSScriptRoot "release-test-gate.ps1") -RepoRoot $repo -NodeExe $node

if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Force -Path $OutDir | Out-Null }
$stage = Join-Path $OutDir ('.pack-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $stage -ErrorAction Stop | Out-Null

# Windows PowerShell 5.1 treats native stderr warnings as terminating errors;
# relax temporarily and judge only by exit code.
$ErrorActionPreference = "Continue"
& $node $pnpm pack --pack-destination $stage
$packCode = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($packCode -ne 0) { throw "pnpm pack failed (exit $packCode)" }

$tgz = Get-ChildItem (Join-Path $stage "*.tgz") | Select-Object -First 1
if (-not $tgz) { throw "no tgz produced" }
$tgzBytes = $tgz.Length
$sha = (Get-FileHash $tgz.FullName -Algorithm SHA256).Hash.ToLower()

# Structure check (including tarball contents)
$ErrorActionPreference = "Continue"
& $node "scripts/check-package.mjs" --tarball $tgz.FullName
$checkCode = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($checkCode -ne 0) { throw "package structure check failed" }

# Rule manifest hash
$ruleManifest = Join-Path $repo "production-rules\manifest.json"
$ruleSha = (Get-FileHash $ruleManifest -Algorithm SHA256).Hash.ToLower()
# packageJsonSha256 targets the packaged package/package.json bytes inside the tgz (pnpm pack normalizes trailing newline).
# sourcePackageJsonSha256 records the repo source package.json bytes separately; verify-release checks each target.
$pkgSha = (& $node "scripts/tarball-entry-sha256.mjs" $tgz.FullName "package/package.json").Trim()
if ($LASTEXITCODE -ne 0 -or -not $pkgSha) { throw "failed to hash packaged package/package.json" }
$sourcePkgSha = (Get-FileHash (Join-Path $repo "package.json") -Algorithm SHA256).Hash.ToLower()

# Host version (optional probe)
$hostVersion = $env:DSH_HOST_VERSION
if (-not $hostVersion) {
  $installDir = $env:DSH_INSTALL_DIR
  if ($installDir) {
    $hostPkg = Join-Path $installDir "package.json"
    if (Test-Path $hostPkg) { $hostVersion = (Get-Content $hostPkg -Raw -Encoding UTF8 | ConvertFrom-Json).version }
  }
}
if (-not $hostVersion) { $hostVersion = "0.4.0-rc.1" }

$finalTgz = Join-Path $OutDir $tgz.Name
Copy-Item -LiteralPath $tgz.FullName -Destination $finalTgz -Force
# Non-destructive cleanup: remove only the tarball produced by this run and its
# now-empty unique staging directory. Never delete recursively or touch existing dirs.
if (Test-Path -LiteralPath $tgz.FullName) { Remove-Item -LiteralPath $tgz.FullName -Force -ErrorAction SilentlyContinue }
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue }
$ruleManifestObj = Get-Content $ruleManifest -Raw -Encoding UTF8 | ConvertFrom-Json
$worldManifest = Join-Path $repo "production-world\manifest.json"
$worldManifestObj = Get-Content $worldManifest -Raw -Encoding UTF8 | ConvertFrom-Json
$worldManifestSha = (Get-FileHash $worldManifest -Algorithm SHA256).Hash.ToLower()
$worldFiles = @($worldManifestObj.files | ForEach-Object {
  [ordered]@{ id = $_.id; path = $_.path; sha256 = $_.sha256 }
})

$sums = "{0}  {1}" -f $sha, $tgz.Name
[IO.File]::WriteAllText((Join-Path $OutDir "SHA256SUMS.txt"), $sums + "`n", (New-Object Text.UTF8Encoding($false)))

$lock = [ordered]@{
  name = $pkg.name
  version = $version
  build = "phase06-v$version"
  rulePackId = $ruleManifestObj.id
  rulePackVersion = $ruleManifestObj.version
  rulePackFiles = @($ruleManifestObj.files | ForEach-Object { $_.path })
  packageJsonSha256 = $pkgSha
  sourcePackageJsonSha256 = $sourcePkgSha
  tarball = $tgz.Name
  tarballBytes = $tgzBytes
  tarballSha256 = $sha
  ruleManifestSha256 = $ruleSha
  worldAddendum = [ordered]@{
    id = $worldManifestObj.id
    version = $worldManifestObj.version
    manifestSha256 = $worldManifestSha
    sectionTextSha256 = $worldManifestObj.sectionTextSha256
    sourceFrozenSha256 = $worldManifestObj.sourceFrozenFile.sha256
    files = $worldFiles
  }
  host = [ordered]@{ desktop = $hostVersion }
  builtAt = (Get-Date).ToString("yyyy-MM-ddTHH:mm:sszzz")
}
$lockJson = ($lock | ConvertTo-Json -Depth 6) -replace "`r`n", "`n"
[IO.File]::WriteAllText((Join-Path $OutDir "release-lock-$version.json"), $lockJson + "`n", (New-Object Text.UTF8Encoding($false)))

$ErrorActionPreference = "Continue"
& $node "scripts/verify-release.mjs" --dir $OutDir --version $version
$verifyCode = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($verifyCode -ne 0) { throw "release artifact verification failed" }

""
"=== release build complete ==="
"tarball : $($tgz.FullName)"
"bytes   : $tgzBytes"
"sha256  : $sha"
"rule    : $ruleSha"
"lock    : $(Join-Path $OutDir "release-lock-$version.json")"
"sums    : $(Join-Path $OutDir "SHA256SUMS.txt")"
