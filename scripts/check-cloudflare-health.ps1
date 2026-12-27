# Run with PowerShell and the signed-in cf CLI. Only reads metadata.
# Exit 0 = checks passed, 1 = attention, 2 = incomplete. Never print raw API output.
$ErrorActionPreference = 'Stop'
function Read-CloudflareList([string[]]$CommandParts) {
    # Windows PowerShell treats CLI warnings on stderr as terminating errors.
    $ErrorActionPreference = 'Continue'
    $raw = & cf.cmd @CommandParts 2>$null | Out-String
    $ErrorActionPreference = 'Stop'
    if ($LASTEXITCODE -ne 0 -or !$raw.TrimStart().StartsWith('[')) {
        throw 'Cloudflare list unavailable'
    }
    $items = $raw | ConvertFrom-Json
    foreach ($item in $items) { $item }
}
try {
    $zones = @(Read-CloudflareList @('zones','list') | Where-Object name -eq 'joshsimpson.me')
    if ($zones.Count -ne 1) { throw 'Wrong account' }
    $hooks = @(Read-CloudflareList @('alerting','destinations','webhooks','list'))
    $policies = @(Read-CloudflareList @('alerting','policies','list'))
    $queues = @(Read-CloudflareList @('queues','list'))
    $issues = @()
    if ($zones[0].paused -or $zones[0].status -ne 'active') { $issues += 'Zone inactive or paused' }
    foreach ($type in 'tunnel_health_event','dos_attack_l7','dedicated_ssl_certificate_event_type') {
        $rules = @($policies | Where-Object { $_.enabled -and $_.alert_type -eq $type })
        $targets = @($hooks | Where-Object {
            $_.id -and ($rules.mechanisms.webhooks.id -contains $_.id) -and
            ([uri]$_.url).Host -eq 'edge.joshsimpson.me' -and ([uri]$_.url).Scheme -eq 'https'
        })
        if (!$targets.Count) { $issues += "Missing Edge Hub destination for $type" }
        if (!$rules.mechanisms.email) { $issues += "Missing email fallback for $type" }
    }
    foreach ($hook in $hooks) {
        if (!$hook.last_success -or ($hook.last_failure -and
            [datetimeoffset]$hook.last_failure -ge [datetimeoffset]$hook.last_success)) {
            $issues += 'Webhook has no recorded success after its last failure'
        }
    }
    $intake = @($queues | Where-Object queue_name -eq 'josh-edge-intake')
    $hub = @($intake.consumers | Where-Object {
        $_.script_name -eq 'josh-edge-hub' -or (!$_.script_name -and $_.script -eq 'josh-edge-hub')
    })
    if ($hub.Count -ne 1) { $issues += 'Intake consumer missing or ambiguous' }
    elseif ($hub[0].dead_letter_queue -ne 'josh-edge-intake-failed' -or
            $queues.queue_name -notcontains 'josh-edge-intake-failed') {
        $issues += 'Intake recovery queue or link not confirmed'
    }
    if ($issues.Count) { $issues; exit 1 }
    'Zone, alert destinations, last webhook result and intake recovery configuration passed'
    exit 0
} catch {
    'Incomplete check. Verify cf CLI authentication, account, permissions and response formats.'
    exit 2
}
