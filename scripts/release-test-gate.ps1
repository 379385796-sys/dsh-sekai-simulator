# Release test gate for DSH Sekai Simulator (T-03 / A06; Windows PowerShell 5.1 / pwsh 7 compatible; pure ASCII).
#
# Runs before packaging from scripts/build-release.ps1:
#   1. dependency alignment preflight (package.json <-> pnpm-lock.yaml <-> installed test env)
#   2. the full source/test/*.test.mjs suite, serially, with the environment required by AGENTS.md:
#        SEKAI_RULE_INTEGRITY_TEST=1
#        D1B_RUNTIME_REQUIRE=<repo>/node_modules/@deepseek-ai/dsh-llm/package.json
#   3. an auditable TAP audit against scripts/release-test-manifest.json:
#        - no failed / cancelled / todo tests; TAP summary counters must be self-consistent
#        - only the two authorized historical skips may be skipped, each with its exact name and reason
#          (M8-H historical wire evidence; R2-FX2 local author rule fixture); any other skip fails the gate
#        - the executed file set must equal the manifest testFiles exactly (no missing, no extra)
#        - total collected tests must be >= manifest minimumTotalTests
# Any failure throws, so the caller aborts before creating a staging directory or tarball.
# There is intentionally no skip switch and no filter: every *.test.mjs file in source/test runs.
# A fixture repo without scripts/ (the PHASE03 gate tests) has no manifest: the audit then only
# enforces fail/todo/skip counters with an empty skip allowlist. A real repo with scripts/ but no
# manifest fails closed.
# The two environment variables are restored to their previous values after the run.
param(
  [string]$RepoRoot = "",
  [string]$NodeExe = "",
  [string]$AuditDir = "",
  [string]$AuditTag = "release-gate"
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
$actualRel = @($testFiles | ForEach-Object { $_.Substring($repo.Length + 1).Replace('\', '/') })

# ---- manifest: expectations pinned for the release (skip allowlist + executed file set) ----
$manifestPath = Join-Path $repo "scripts\release-test-manifest.json"
$manifestMode = "enforced"
$manifest = $null
$manifestSha = $null
$allowedSkips = @()
if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
  $manifestBytes = [IO.File]::ReadAllBytes($manifestPath)
  $manifestSha = ([BitConverter]::ToString((New-Object Security.Cryptography.SHA256Managed).ComputeHash($manifestBytes))).Replace("-", "").ToLower()
  $manifest = [IO.File]::ReadAllText($manifestPath, (New-Object Text.UTF8Encoding($false))) | ConvertFrom-Json
  if ($manifest.schema -ne "sekai-release-test-manifest/1") { throw "test gate: unsupported manifest schema: $($manifest.schema)" }
  $allowedSkips = @($manifest.allowedSkips)
  if ($allowedSkips.Count -ne 2) { throw "test gate: manifest must authorize exactly two skips (M8-H, R2-FX2); found $($allowedSkips.Count)" }
  if (-not ($allowedSkips[0].name -cmatch '^M8-H ')) { throw "test gate: manifest allowedSkips[0] must be the M8-H historical wire skip" }
  if (-not ($allowedSkips[1].name -cmatch '^R2-FX2 ')) { throw "test gate: manifest allowedSkips[1] must be the R2-FX2 local fixture skip" }
  foreach ($entry in $allowedSkips) {
    if (-not $entry.name -or -not $entry.reasonPattern -or -not $entry.source) { throw "test gate: manifest allowedSkips entries need name, reasonPattern and source" }
    if ($entry.name -match '\s#\s*(?:SKIP|TODO)\b') { throw "test gate: manifest skip name must not contain a TAP directive" }
  }
  if (@($manifest.testFiles).Count -eq 0) { throw "test gate: manifest testFiles is empty" }
  if ([int]($manifest.minimumTotalTests) -le 0) { throw "test gate: manifest minimumTotalTests must be positive" }
} elseif (Test-Path -LiteralPath (Join-Path $repo "scripts") -PathType Container) {
  throw "test gate: missing release-test-manifest.json in a repository with scripts/; refusing to audit without pinned expectations"
} else {
  $manifestMode = "absent-fixture"
}

$prevEap = $ErrorActionPreference

"test gate : dependency alignment preflight"
# Windows PowerShell 5.1 treats native stderr warnings as terminating errors;
# relax temporarily and judge only by exit code.
$ErrorActionPreference = "Continue"
& $NodeExe (Join-Path $PSScriptRoot "check-dependencies.mjs") --root $repo
$depCode = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($depCode -ne 0) { throw "test gate: dependency alignment check failed (exit $depCode); no package was produced" }

"test gate : $($testFiles.Count) files (full source/test/*.test.mjs suite, serial); manifest: $manifestMode"
$prevRuleIntegrity = $env:SEKAI_RULE_INTEGRITY_TEST
$prevD1bRuntime = $env:D1B_RUNTIME_REQUIRE
$testCode = 1
$tapLines = @()
try {
  $env:SEKAI_RULE_INTEGRITY_TEST = "1"
  $env:D1B_RUNTIME_REQUIRE = $d1bRuntime
  $ErrorActionPreference = "Continue"
  $tapLines = @(& $NodeExe --test --test-reporter=tap --test-concurrency=1 @testFiles 2>&1 | ForEach-Object { "$_" })
  $testCode = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $prevEap
  if ($null -eq $prevRuleIntegrity) { Remove-Item Env:SEKAI_RULE_INTEGRITY_TEST -ErrorAction SilentlyContinue } else { $env:SEKAI_RULE_INTEGRITY_TEST = $prevRuleIntegrity }
  if ($null -eq $prevD1bRuntime) { Remove-Item Env:D1B_RUNTIME_REQUIRE -ErrorAction SilentlyContinue } else { $env:D1B_RUNTIME_REQUIRE = $prevD1bRuntime }
}
foreach ($line in $tapLines) { Write-Output $line }
if ($testCode -ne 0) { throw "test gate: full source/test/*.test.mjs suite failed (exit $testCode); no package was produced" }

# ---- TAP audit ----------------------------------------------------------------
$auditFailures = @()
$summary = @{}
$observedSkips = @()
$observedTodos = 0
$notOk = 0
foreach ($line in $tapLines) {
  if ($line -cmatch '^\s*not ok\b') { $notOk += 1 }
  if ($line -cmatch '^\s*(?:not )?ok \d+ - .* # TODO\b') { $observedTodos += 1 }
  if ($line -cmatch '^\s*ok \d+ - (.*?) # SKIP(?: (.*))?$') {
    $observedSkips += [ordered]@{ name = $Matches[1].Trim(); reason = ([string]$Matches[2]).Trim() }
  }
  if ($line -cmatch '^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)\s*$') {
    $summary[$Matches[1]] = [int]$Matches[2]
  }
}
if ($summary.Count -eq 0 -or -not $summary.ContainsKey("tests") -or -not $summary.ContainsKey("pass") -or -not $summary.ContainsKey("fail")) {
  $auditFailures += "TAP summary counters not found (tests/pass/fail); refusing to certify the run"
} else {
  $countTests = [int]($summary["tests"])
  $countPass = [int]($summary["pass"])
  $countFail = [int]($summary["fail"])
  $countCancelled = 0; if ($summary.ContainsKey("cancelled")) { $countCancelled = [int]($summary["cancelled"]) }
  $countSkipped = 0; if ($summary.ContainsKey("skipped")) { $countSkipped = [int]($summary["skipped"]) }
  $countTodo = 0; if ($summary.ContainsKey("todo")) { $countTodo = [int]($summary["todo"]) }
  if ($countFail -ne 0 -or $notOk -ne 0) { $auditFailures += "TAP reports failures: fail=$countFail not-ok=$notOk" }
  if ($countCancelled -ne 0) { $auditFailures += "TAP reports cancelled tests: $countCancelled" }
  if ($countTodo -ne 0 -or $observedTodos -ne 0) { $auditFailures += "unauthorized todo tests: summary=$countTodo observed=$observedTodos" }
  if ($countTests -ne ($countPass + $countFail + $countCancelled + $countSkipped + $countTodo)) {
    $auditFailures += "TAP counters inconsistent: tests=$countTests pass=$countPass fail=$countFail cancelled=$countCancelled skipped=$countSkipped todo=$countTodo"
  }
  if ($observedSkips.Count -ne $countSkipped) { $auditFailures += "TAP skipped counter ($countSkipped) does not match observed # SKIP lines ($($observedSkips.Count))" }
  $usedSkips = New-Object System.Collections.ArrayList
  $idx = 0
  foreach ($obs in $observedSkips) {
    $found = $null
    for ($i = 0; $i -lt $allowedSkips.Count; $i++) {
      if ($obs.name -ceq $allowedSkips[$i].name) { $found = $i; break }
    }
    if ($null -eq $found) {
      $auditFailures += "unauthorized skip: '$($obs.name)'"
    } else {
      if ($usedSkips.Contains($found)) { $auditFailures += "duplicate skip for authorized entry: '$($obs.name)'" }
      [void]$usedSkips.Add($found)
      $reasonPattern = [string]$allowedSkips[$found].reasonPattern
      $okReason = $false
      try { $okReason = ($obs.reason -cmatch $reasonPattern) } catch { $auditFailures += "invalid manifest reasonPattern: $reasonPattern" }
      if (-not $okReason) { $auditFailures += "skip reason mismatch for '$($obs.name)': '$($obs.reason)'" }
    }
  }
  if ($manifestMode -eq "enforced") {
    $expected = @($manifest.testFiles | ForEach-Object { [string]$_ })
    $diff = @(Compare-Object -ReferenceObject $expected -DifferenceObject $actualRel)
    foreach ($d in $diff) {
      if ($d.SideIndicator -eq "<=") { $auditFailures += "missing test file from suite (in manifest, not executed): $($d.InputObject)" }
      else { $auditFailures += "test file not listed in manifest (extra): $($d.InputObject)" }
    }
    $minTests = [int]($manifest.minimumTotalTests)
    if ($countTests -lt $minTests) { $auditFailures += "collected tests $countTests below manifest minimumTotalTests $minTests" }
  } else {
    $minTests = $null
  }
  $allowedNames = @($allowedSkips | ForEach-Object { [string]$_.name })
  $audit = [ordered]@{
    schema = "sekai-release-gate-audit/1"
    tag = $AuditTag
    generatedAt = (Get-Date).ToString("yyyy-MM-ddTHH:mm:sszzz")
    manifest = [ordered]@{
      mode = $manifestMode
      path = "scripts/release-test-manifest.json"
      sha256 = $manifestSha
      minimumTotalTests = $minTests
      allowedSkips = $allowedNames
    }
    files = [ordered]@{ executed = $testFiles.Count; expected = $(if ($manifestMode -eq "enforced") { @($manifest.testFiles).Count } else { $null }) }
    summary = [ordered]@{
      tests = $countTests; suites = $(if ($summary.ContainsKey("suites")) { [int]($summary["suites"]) } else { $null })
      pass = $countPass; fail = $countFail; cancelled = $countCancelled; skipped = $countSkipped; todo = $countTodo; notOk = $notOk
    }
    observedSkips = @($observedSkips | ForEach-Object { [ordered]@{ name = $_.name; reason = $_.reason } })
    auditFailures = @($auditFailures)
    tapLines = $tapLines.Count
  }
  if ($auditFailures.Count -gt 0) {
    throw ("test gate: TAP audit failed; no package was produced: " + ($auditFailures -join "; "))
  }
  "test gate : audit tests=$countTests pass=$countPass fail=$countFail cancelled=$countCancelled skipped=$countSkipped todo=$countTodo files=$($testFiles.Count) allowedSkips=$($allowedSkips.Count) manifest=$manifestMode"
  if ($AuditDir) {
    if (-not (Test-Path -LiteralPath $AuditDir)) { New-Item -ItemType Directory -Force -Path $AuditDir | Out-Null }
    $tapOut = Join-Path $AuditDir ($AuditTag + ".tap")
    $auditOut = Join-Path $AuditDir ($AuditTag + ".audit.json")
    [IO.File]::WriteAllText($tapOut, (($tapLines -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))
    $audit.tapFile = [IO.Path]::GetFileName($tapOut)
    [IO.File]::WriteAllText($auditOut, (($audit | ConvertTo-Json -Depth 8) + "`n"), (New-Object Text.UTF8Encoding($false)))
    "test gate : audit artifacts $tapOut ; $auditOut"
  }
}
"test gate : PASS"
