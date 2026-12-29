# Release test gate for DSH Sekai Simulator (T-03; Windows PowerShell 5.1 / pwsh 7 compatible; pure ASCII).
#
# Runs before packaging from scripts/build-release.ps1:
#   1. dependency alignment preflight (package.json <-> pnpm-lock.yaml <-> installed test env)
#   2. the full source/test/*.test.mjs suite, serially, with the environment required by AGENTS.md:
#        SEKAI_RULE_INTEGRITY_TEST=1
#        D1B_RUNTIME_REQUIRE=<repo>/node_modules/@deepseek-ai/dsh-llm/package.json
# Any failure throws, so the caller aborts before creating a staging directory or tarball.
# There is intentionally no skip switch and no filter: every *.test.mjs file in source/test runs.
# The two environment variables are restored to their previous values after the run.
param(
  [string]$RepoRoot = "",
  [string]$NodeExe = ""
)

$ErrorActionPreference = "Stop"

if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }
if (-not (Test-Path -LiteralPath $RepoRoot -PathType Container)) {
  throw "test gate: repo root not found: $RepoRoot"
}
$repo = (Resolve-Path -LiteralPath $RepoRoot).Path

if (-not $NodeExe) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { throw "test gate: node not found; pass -NodeExe or put Node 24 on PATH." }
  $NodeExe = $cmd.Source
}
if (-not (Test-Path -LiteralPath $NodeExe)) {
  throw "test gate: node executable not found: $NodeExe"
}

$d1bRuntime = Join-Path $repo "node_modules\@deepseek-ai\dsh-llm\package.json"
if (-not (Test-Path -LiteralPath $d1bRuntime)) {
  throw "test gate: missing $d1bRuntime; install test dependencies (including host peers) before building."
}
$testDir = Join-Path $repo "source\test"
if (-not (Test-Path -LiteralPath $testDir -PathType Container)) {
  throw "test gate: test directory not found: $testDir"
}
# Sorted by file name and passed explicitly so ordering does not depend on glob/filesystem order.
$testFiles = @(Get-ChildItem -LiteralPath $testDir -File | Where-Object { $_.Name -like "*.test.mjs" } | Sort-Object Name | ForEach-Object { $_.FullName })
if ($testFiles.Count -eq 0) { throw "test gate: no source/test/*.test.mjs files found" }

$prevEap = $ErrorActionPreference

"test gate : dependency alignment preflight"
# Windows PowerShell 5.1 treats native stderr warnings as terminating errors;
# relax temporarily and judge only by exit code.
$ErrorActionPreference = "Continue"
& $NodeExe (Join-Path $PSScriptRoot "check-dependencies.mjs") --root $repo
$depCode = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($depCode -ne 0) { throw "test gate: dependency alignment check failed (exit $depCode); no package was produced" }

"test gate : $($testFiles.Count) files (full source/test/*.test.mjs suite, serial)"
$prevRuleIntegrity = $env:SEKAI_RULE_INTEGRITY_TEST
$prevD1bRuntime = $env:D1B_RUNTIME_REQUIRE
$testCode = 1
try {
  $env:SEKAI_RULE_INTEGRITY_TEST = "1"
  $env:D1B_RUNTIME_REQUIRE = $d1bRuntime
  $ErrorActionPreference = "Continue"
  & $NodeExe --test --test-reporter=tap --test-concurrency=1 @testFiles
  $testCode = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $prevEap
  if ($null -eq $prevRuleIntegrity) { Remove-Item Env:SEKAI_RULE_INTEGRITY_TEST -ErrorAction SilentlyContinue } else { $env:SEKAI_RULE_INTEGRITY_TEST = $prevRuleIntegrity }
  if ($null -eq $prevD1bRuntime) { Remove-Item Env:D1B_RUNTIME_REQUIRE -ErrorAction SilentlyContinue } else { $env:D1B_RUNTIME_REQUIRE = $prevD1bRuntime }
}
if ($testCode -ne 0) { throw "test gate: full source/test/*.test.mjs suite failed (exit $testCode); no package was produced" }
"test gate : PASS"
