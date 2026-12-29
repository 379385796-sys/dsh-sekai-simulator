# DSH Sekai Simulator release build script (Windows PowerShell 5.1 / pwsh 7 compatible; pure ASCII)
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-release.ps1
# Before packaging, the script runs the dependency alignment check and the full
# source/test/*.test.mjs suite with the required test environment; any failure aborts
# the build. There is intentionally no skip switch, and no existing directory is
# deleted recursively.
# Output: release\local-dsh-sekai-simulator-<version>.tgz, release\SHA256SUMS.txt, release\release-lock-<version>.json
# Also written: release\SOURCE_CORRESPONDENCE-<version>.json (tgz entries <-> worktree bytes, git baseline).
# Audit evidence (TAP, gate audit, package audit) goes to .release-audit\v<version>\ (gitignored, never packaged).
# Existing assets of the same version (tgz, lock, correspondence) are never overwritten.
param(
  [string]$OutDir = "release",
  [string]$NodeExe = "",
  [string]$PnpmMjs = "",
  [string]$GitBaseline = "6b0c955"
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
# Audit evidence stays in the development environment, outside release\ and outside the tgz.
$auditDir = Join-Path $repo (".release-audit\v" + $version)
& (Join-Path $PSScriptRoot "release-test-gate.ps1") -RepoRoot $repo -NodeExe $node -AuditDir $auditDir -AuditTag ("v" + $version + "-test-gate")
if ($LASTEXITCODE -ne 0) { throw "release test gate failed" }
# Stable per-version gate audit snapshot (same bytes as the tagged TAP audit) referenced by
# AGENTS.md / CHANGELOG as .release-audit/v<version>/v<version>.audit.json.
$gateAuditSrc = Join-Path $auditDir ("v" + $version + "-test-gate.audit.json")
if (-not (Test-Path -LiteralPath $gateAuditSrc)) { throw "release test gate audit missing: $gateAuditSrc" }
Copy-Item -LiteralPath $gateAuditSrc -Destination (Join-Path $auditDir ("v" + $version + ".audit.json")) -Force

# Refuse to overwrite existing release assets of this version (v1.1.2 assets stay frozen).
$protectedNames = @("local-dsh-sekai-simulator-$version.tgz", "release-lock-$version.json", "SOURCE_CORRESPONDENCE-$version.json")
$existingAssets = @($protectedNames | Where-Object { Test-Path -LiteralPath (Join-Path $OutDir $_) })
if ($existingAssets.Count -gt 0) { throw ("refusing to overwrite existing release assets in $OutDir : " + ($existingAssets -join ", ")) }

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
$packageAuditOut = Join-Path $auditDir ("package-audit-v" + $version + ".json")
$ErrorActionPreference = "Continue"
& $node "scripts/check-package.mjs" --tarball $tgz.FullName --audit-out $packageAuditOut
$checkCode = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($checkCode -ne 0) { throw "package structure check failed" }

# Source correspondence: every tgz entry is recomputed against the current worktree and git baseline.
$corrStagePath = Join-Path $stage ("SOURCE_CORRESPONDENCE-" + $version + ".json")
$ErrorActionPreference = "Continue"
& $node "scripts/release-correspondence.mjs" $tgz.FullName --repo $repo --baseline $GitBaseline --out $corrStagePath
$corrCode = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($corrCode -ne 0 -or -not (Test-Path -LiteralPath $corrStagePath)) { throw "source correspondence failed (tgz content is not the current worktree)" }
$corrObj = Get-Content -LiteralPath $corrStagePath -Raw -Encoding UTF8 | ConvertFrom-Json

# Rule manifest hash
$ruleManifest = Join-Path $repo "production-rules\manifest.json"
$ruleSha = (Get-FileHash $ruleManifest -Algorithm SHA256).Hash.ToLower()
# packageJsonSha256 targets the packaged package/package.json bytes inside the tgz (pnpm pack normalizes trailing newline).
# sourcePackageJsonSha256 records the repo source package.json bytes separately; verify-release checks each target.
$pkgSha = (& $node "scripts/tarball-entry-sha256.mjs" $tgz.FullName "package/package.json").Trim()
if ($LASTEXITCODE -ne 0 -or -not $pkgSha) { throw "failed to hash packaged package/package.json" }
$sourcePkgSha = (Get-FileHash (Join-Path $repo "package.json") -Algorithm SHA256).Hash.ToLower()

# Host version: the release is declared and verified against engines.dsh only.
$hostVersion = $pkg.engines.dsh
if (-not $hostVersion) { throw "package.json engines.dsh is missing" }
if ($env:DSH_HOST_VERSION -and $env:DSH_HOST_VERSION -ne $hostVersion) {
  throw "DSH_HOST_VERSION=$($env:DSH_HOST_VERSION) does not match declared engines.dsh=$hostVersion"
}

$finalTgz = Join-Path $OutDir $tgz.Name
Copy-Item -LiteralPath $tgz.FullName -Destination $finalTgz
Copy-Item -LiteralPath $corrStagePath -Destination (Join-Path $OutDir ("SOURCE_CORRESPONDENCE-" + $version + ".json"))
if (Test-Path -LiteralPath $corrStagePath) { Remove-Item -LiteralPath $corrStagePath -Force -ErrorAction SilentlyContinue }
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
  sourceCorrespondence = $corrObj
  builtAt = (Get-Date).ToString("yyyy-MM-ddTHH:mm:sszzz")
}
$lockJson = ($lock | ConvertTo-Json -Depth 10) -replace "`r`n", "`n"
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
"corr    : $(Join-Path $OutDir "SOURCE_CORRESPONDENCE-$version.json")"
"audit   : $auditDir"
