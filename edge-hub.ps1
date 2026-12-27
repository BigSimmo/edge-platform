[CmdletBinding()]
param(
  [ValidateSet('status', 'monitor', 'browser', 'enqueue', 'inbox', 'flush', 'ack', 'workflow', 'workflow-status', 'webhooks', 'ai-gateway', 'backups', 'email-test')]
  [string]$Action = 'status',

  [string]$BaseUrl = 'https://edge.joshsimpson.me',

  [string]$Url,

  [ValidateSet('markdown', 'content', 'links')]
  [string]$Format = 'markdown',

  [string]$Title,

  [string]$Body,

  [ValidateSet('inbox', 'paperclip')]
  [string]$Target = 'inbox',

  [ValidateSet('low', 'normal', 'high', 'critical')]
  [string]$Priority = 'normal',

  [ValidateSet('health-audit', 'url-research', 'inbox-deliver')]
  [string]$Kind = 'health-audit',

  [string]$Id,

  [string]$InboxStatus = 'all'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-EdgeHubToken {
  param(
    [string]$TargetName = 'HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN'
  )

  if (-not ('J.NotifyCred' -as [type])) {
    Add-Type -Namespace J -Name NotifyCred -MemberDefinition @'
[DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
[DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
'@
  }

  $p = [IntPtr]::Zero
  if ([J.NotifyCred]::CredRead($TargetName, 1, 0, [ref]$p)) {
    try {
      $c = [Runtime.InteropServices.Marshal]::PtrToStructure($p, [type][J.NotifyCred+CREDENTIAL])
      if ($c.CredentialBlobSize -gt 0) {
        $b = New-Object byte[] $c.CredentialBlobSize
        [Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $b, 0, $b.Length)
        $isUtf16 = ($b.Length -ge 2 -and ($b.Length % 2) -eq 0 -and $b[1] -eq 0)
        $v = if ($isUtf16) { [Text.Encoding]::Unicode.GetString($b) } else { [Text.Encoding]::UTF8.GetString($b) }
        $v = $v.Trim()
        if ($v) {
          return $v
        }
      }
    } finally {
      [J.NotifyCred]::CredFree($p)
    }
  }

  throw "Missing or empty secret in Windows Credential Manager target '$TargetName'."
}

function Assert-RequiredParam {
  param(
    [string]$Value,
    [string]$ParamName,
    [string]$ForAction
  )

  if ([string]::IsNullOrWhiteSpace($Value)) {
    throw "Parameter -$ParamName is required for -Action '$ForAction'."
  }
}

function Invoke-EdgeJson {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Method,

    [Parameter(Mandatory = $true)]
    [string]$Uri,

    [Parameter(Mandatory = $true)]
    [hashtable]$Headers,

    [hashtable]$Payload
  )

  $invokeParams = @{
    Method     = $Method
    Uri        = $Uri
    Headers    = $Headers
    TimeoutSec = 30
  }

  if ($Method -eq 'POST' -or $Method -eq 'PUT') {
    $jsonBody = if ($null -ne $Payload) {
      ConvertTo-Json -InputObject $Payload -Depth 10 -Compress
    } else {
      '{}'
    }
    $invokeParams['ContentType'] = 'application/json; charset=utf-8'
    $invokeParams['Body'] = [Text.Encoding]::UTF8.GetBytes($jsonBody)
  }

  return Invoke-RestMethod @invokeParams
}

function Invoke-EmailTestAction {
  param(
    [Parameter(Mandatory = $true)]
    [string]$CleanBaseUrl,

    [Parameter(Mandatory = $true)]
    [hashtable]$BaseHeaders
  )

  $dryHeaders = @{}
  foreach ($k in $BaseHeaders.Keys) {
    $dryHeaders[$k] = $BaseHeaders[$k]
  }
  $dryHeaders['X-Dry-Run'] = 'true'

  $ingestUri = "$CleanBaseUrl/api/email/ingest"
  $alertPayload = @{
    from    = 'alerts@github.com'
    to      = 'edge@joshsimpson.me'
    subject = '[CI] josh-edge-hub actionable alert dry-run'
    text    = 'Non-clinical deployment dry-run test from edge-hub.ps1.'
    dryRun  = $true
  }
  $alertResp = Invoke-EdgeJson -Method 'POST' -Uri $ingestUri -Headers $dryHeaders -Payload $alertPayload

  $blockedPayload = @{
    from    = 'noreply@health.wa.gov.au'
    to      = 'edge@joshsimpson.me'
    subject = 'Clinical policy block verification'
    text    = 'Synthetic dry-run test verifying health.wa.gov.au rejection.'
    dryRun  = $true
  }

  $blockedResp = $null
  $blockedStatus = 200
  try {
    $blockedResp = Invoke-EdgeJson -Method 'POST' -Uri $ingestUri -Headers $dryHeaders -Payload $blockedPayload
  } catch {
    $respObj = $_.Exception.Response
    if ($null -ne $respObj) {
      try {
        $blockedStatus = [int]$respObj.StatusCode
      } catch {
        $blockedStatus = 0
      }
      if ($blockedStatus -ge 400 -and $blockedStatus -lt 500) {
        $rawErr = $null
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
          $rawErr = $_.ErrorDetails.Message
        } else {
          $stream = $respObj.GetResponseStream()
          if ($null -ne $stream) {
            $reader = New-Object IO.StreamReader($stream)
            $rawErr = $reader.ReadToEnd()
          }
        }
        if ($rawErr) {
          try {
            $blockedResp = $rawErr | ConvertFrom-Json
          } catch {
            $blockedResp = @{ accepted = $false; raw = $rawErr }
          }
        }
      } else {
        throw
      }
    } else {
      throw
    }
  }

  $alertAccepted = ($null -ne $alertResp -and $alertResp.accepted -eq $true)
  $blockedRejected = ($null -ne $blockedResp -and $blockedResp.accepted -eq $false)

  $combined = [ordered]@{
    ok                = ($alertAccepted -and $blockedRejected)
    dryRunAlert       = $alertResp
    blockedPolicyTest = [ordered]@{
      httpStatus = $blockedStatus
      response   = $blockedResp
    }
  }
  return $combined
}

$cleanBaseUrl = $BaseUrl.Trim().TrimEnd('/')
if ([string]::IsNullOrWhiteSpace($cleanBaseUrl)) {
  throw 'Parameter -BaseUrl cannot be empty.'
}
$parsedBaseUri = $null
if (-not [uri]::TryCreate($cleanBaseUrl, [UriKind]::Absolute, [ref]$parsedBaseUri) -or $parsedBaseUri.Scheme -ne 'https') {
  throw 'Parameter -BaseUrl must be an https:// URL.'
}

$token = Get-EdgeHubToken
$headers = @{
  Authorization = "Bearer $token"
  Accept        = 'application/json'
}

if ($Action -eq 'email-test') {
  $result = Invoke-EmailTestAction -CleanBaseUrl $cleanBaseUrl -BaseHeaders $headers
  ConvertTo-Json -InputObject $result -Depth 10
  if (-not $result.ok) {
    exit 1
  }
  exit 0
}

$method = 'GET'
$endpointPath = $null
$payload = $null

switch ($Action) {
  'status' {
    $method = 'GET'
    $endpointPath = '/api/status'
  }
  'monitor' {
    $method = 'POST'
    $endpointPath = '/api/monitor/check'
    $payload = @{}
  }
  'browser' {
    Assert-RequiredParam -Value $Url -ParamName 'Url' -ForAction 'browser'
    $method = 'POST'
    $endpointPath = "/api/browser/$Format"
    $payload = @{ url = $Url }
  }
  'enqueue' {
    Assert-RequiredParam -Value $Title -ParamName 'Title' -ForAction 'enqueue'
    Assert-RequiredParam -Value $Body -ParamName 'Body' -ForAction 'enqueue'
    $method = 'POST'
    $endpointPath = '/api/inbox/enqueue'
    $payload = @{
      source   = 'edge-hub.ps1'
      title    = $Title
      body     = $Body
      target   = $Target
      priority = $Priority
    }
    if (-not [string]::IsNullOrWhiteSpace($Id)) {
      $payload['id'] = $Id
    }
  }
  'inbox' {
    $method = 'GET'
    $escapedStatus = [uri]::EscapeDataString($InboxStatus)
    $endpointPath = "/api/inbox?status=$escapedStatus"
  }
  'flush' {
    $method = 'POST'
    $endpointPath = '/api/inbox/flush'
    $payload = @{}
  }
  'ack' {
    Assert-RequiredParam -Value $Id -ParamName 'Id' -ForAction 'ack'
    $method = 'POST'
    $escapedId = [uri]::EscapeDataString($Id)
    $endpointPath = "/api/inbox/$escapedId/ack"
    $payload = @{}
  }
  'workflow' {
    $method = 'POST'
    $endpointPath = '/api/workflows/run'
    $payload = @{ kind = $Kind }
    if ($Kind -eq 'url-research') {
      Assert-RequiredParam -Value $Url -ParamName 'Url' -ForAction 'workflow (url-research)'
      $payload['urls'] = @($Url)
      if (-not [string]::IsNullOrWhiteSpace($Title)) {
        $payload['title'] = $Title
      }
    }
  }
  'workflow-status' {
    Assert-RequiredParam -Value $Id -ParamName 'Id' -ForAction 'workflow-status'
    $method = 'GET'
    $escapedId = [uri]::EscapeDataString($Id)
    $endpointPath = "/api/workflows/$escapedId"
  }
  'webhooks' {
    $method = 'GET'
    $endpointPath = '/api/webhooks/recent'
  }
  'ai-gateway' {
    $method = 'GET'
    $endpointPath = '/api/ai-gateway'
  }
  'backups' {
    $method = 'GET'
    $endpointPath = '/api/backups'
  }
}

$response = Invoke-EdgeJson -Method $method -Uri "$cleanBaseUrl$endpointPath" -Headers $headers -Payload $payload
if ($null -eq $response) {
  'null'
} else {
  ConvertTo-Json -InputObject $response -Depth 10
}
