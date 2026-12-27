# Run entirely against synthetic cf output.
$ErrorActionPreference = 'Stop'
function cf.cmd {
    $global:LASTEXITCODE = 0
    switch ($args -join ' ') {
        'zones list' { '[{"name":"joshsimpson.me","status":"active"}]' }
        'alerting destinations webhooks list' { '[{"id":"one","url":"https://edge.joshsimpson.me/alert","last_success":"2026-01-01"}]' }
        'alerting policies list' {
            $rules = foreach ($type in 'tunnel_health_event','dos_attack_l7','dedicated_ssl_certificate_event_type') {
                @{enabled=$true; alert_type=$type; mechanisms=@{webhooks=@(@{id='one'}); email=@('demo@example.invalid')}}
            }
            ConvertTo-Json -InputObject $rules -Depth 6 -Compress
        }
        'queues list' {
            ConvertTo-Json -InputObject @(@{queue_name='josh-edge-intake';consumers=$consumers},@{queue_name='josh-edge-intake-failed'}) -Depth 5 -Compress
        }
        default { throw 'Unexpected command' }
    }
}
foreach ($field in 'script_name','script') {
    foreach ($n in 0,1,2) {
        $consumers = @(@{$field='josh-edge-hub';dead_letter_queue='josh-edge-intake-failed'}) * $n
        & "$PSScriptRoot/check-cloudflare-health.ps1"
        if ($LASTEXITCODE -ne [int]($n -ne 1)) { throw "Unexpected result for $field x $n" }
    }
}
# A consumer that names another script is not ours, whatever the older field says.
$consumers = @(@{script_name='other';script='josh-edge-hub';dead_letter_queue='josh-edge-intake-failed'})
& "$PSScriptRoot/check-cloudflare-health.ps1"
if ($LASTEXITCODE -ne 1) { throw 'Accepted a consumer for another script' }
exit 0
