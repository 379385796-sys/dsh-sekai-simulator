$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
function sha($path) { (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
$lock = Get-Content -LiteralPath "$root\release-lock.json" -Raw | ConvertFrom-Json
if ((sha "$root\source.sha256") -ne $lock.sourceTreeSha256) { throw 'Source manifest mismatch' }
if ((sha "$root\local-dsh-sekai-simulator-1.0.0.tgz") -ne $lock.tarballSha256) { throw 'Installer mismatch' }
if ((sha "$root\production-rules\manifest.json") -ne $lock.ruleManifestSha256) { throw 'Production manifest mismatch' }
foreach ($line in Get-Content -LiteralPath "$root\source.sha256" -Encoding utf8) {
    if ($line -notmatch '^([0-9a-f]{64})  ([A-Za-z0-9_./-]+)$') { throw 'Invalid source manifest entry' }
    if ((($Matches[2] -split '/') -contains '..') -or (sha (Join-Path "$root\source" $Matches[2])) -ne $Matches[1]) { throw 'Source file mismatch' }
}
$rules = Get-Content -LiteralPath "$root\production-rules\manifest.json" -Raw -Encoding utf8 | ConvertFrom-Json
foreach ($entry in $rules.files) {
    if ([IO.Path]::GetFileName($entry.path) -ne $entry.path -or (sha (Join-Path "$root\production-rules" $entry.path)) -ne $entry.sha256) { throw 'Production rule mismatch' }
}
"Verified $($lock.name) $($lock.version) $($lock.tarballSha256)"