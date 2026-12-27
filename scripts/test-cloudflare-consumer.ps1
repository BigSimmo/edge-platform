# Offline queue metadata fixtures. No CLI or live calls.
$ErrorActionPreference = 'Stop'
$check = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'check-cloudflare-health.ps1') -Raw
$line = ($check -split '\r?\n' | Where-Object { $_ -match '^\s*\$hub = ' })
if (@($line).Count -ne 1) { throw 'Missing queue check' }
$match = [scriptblock]::Create($line)
foreach ($case in @(
    @{ script_name = 'josh-edge-hub'; expected = 1 },
    @{ script = 'josh-edge-hub'; expected = 1 },
    @{ script_name = 'other'; script = 'josh-edge-hub'; expected = 0 },
    @{ expected = 0 }
)) {
    $intake = @([pscustomobject]@{ consumers = @([pscustomobject]$case) })
    . $match
    if ($hub.Count -ne $case.expected) { throw 'Incorrect queue consumer selection' }
}
'PASS four queue fixtures'
