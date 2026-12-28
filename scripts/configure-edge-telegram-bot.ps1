<#
.SYNOPSIS
Safely onboard a dedicated Telegram bot token for Josh Edge Hub approval webhooks.

.DESCRIPTION
Enforces Principle 7 (Telegram Webhook Conflict Guard):
- Verifies bot identity via getMe and webhook state via getWebhookInfo.
- Hard-blocks touching HermesLocal1999Bot (id 9127859250) or Hermes_joshmail_bot (id 9003466109).
- Checks for active getUpdates polling conflicts (HTTP 409) and existing non-empty webhook URLs before calling setWebhook.
- Stores the bot token in Windows Credential Manager (HermesSecrets/TELEGRAM_BOT_<BOTNAME>) and optionally Cloudflare Secrets Store (josh-shared-secrets) without ever printing any secret.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[A-Za-z0-9_-]{2,40}$')]
  [string]$BotName,

  [string]$Token,

  [ValidatePattern('^[A-Za-z_][A-Za-z0-9_]*$')]
  [string]$TokenEnvVar,

  [switch]$SetEdgeApprovalWebhook,

  [switch]$SetBotCommands,

  [switch]$StoreInSecretsStore,

  [switch]$PromptToken,

  [switch]$Force,

  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$AccountId = '3595a7fd319d3f70688957006273406a'
$SecretsStoreId = '9b61e2a4c79046099a180290bca6dfcb'
$EdgeWebhookUrl = 'https://edge.joshsimpson.me/webhooks/telegram'
$ProtectedBotIds = @([int64]9127859250, [int64]9003466109, [int64]8884289246, [int64]9293196922, [int64]9006716852)
$ProtectedBotUsernames = @('HermesLocal1999Bot', 'Hermes_joshmail_bot', 'hermes_uhhut5dvel5itirg_bot', 'Joshua_bigclaw_bot', 'Joshs_Antigravity_Bot')

$CredTargetName = "HermesSecrets/TELEGRAM_BOT_$($BotName.ToUpperInvariant() -replace '-', '_')"
$StoreSecretName = "TELEGRAM_BOT_$($BotName.ToUpperInvariant() -replace '-', '_')"

if (-not ('EdgeTg.WinCred' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

namespace EdgeTg {
  public static class WinCred {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIAL {
      public int Flags;
      public int Type;
      public string TargetName;
      public string Comment;
      public long LastWritten;
      public int CredentialBlobSize;
      public IntPtr CredentialBlob;
      public int Persist;
      public int AttributeCount;
      public IntPtr Attributes;
      public string TargetAlias;
      public string UserName;
    }

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CredRead(string target, int type, int flags, out IntPtr credPtr);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CredWrite([In] ref CREDENTIAL userCredential, int flags);

    [DllImport("advapi32.dll")]
    public static extern void CredFree(IntPtr cred);

    public static string ReadUtf8OrUtf16(string target) {
      IntPtr ptr;
      if (!CredRead(target, 1, 0, out ptr)) return null;
      try {
        var c = Marshal.PtrToStructure<CREDENTIAL>(ptr);
        if (c.CredentialBlob == IntPtr.Zero || c.CredentialBlobSize <= 0) return null;
        byte[] buf = new byte[c.CredentialBlobSize];
        Marshal.Copy(c.CredentialBlob, buf, 0, c.CredentialBlobSize);
        bool isUtf16 = (buf.Length >= 2 && (buf.Length % 2) == 0 && buf[1] == 0);
        return (isUtf16 ? Encoding.Unicode.GetString(buf) : Encoding.UTF8.GetString(buf)).Trim();
      } finally {
        CredFree(ptr);
      }
    }

    public static void WriteUtf8(string target, string secret, string userName) {
      byte[] bytes = Encoding.UTF8.GetBytes(secret.Trim());
      IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
      try {
        Marshal.Copy(bytes, 0, blob, bytes.Length);
        var cred = new CREDENTIAL {
          Flags = 0,
          Type = 1,
          TargetName = target,
          Comment = "Dedicated Telegram bot token for josh-edge-hub",
          CredentialBlobSize = bytes.Length,
          CredentialBlob = blob,
          Persist = 2,
          AttributeCount = 0,
          Attributes = IntPtr.Zero,
          TargetAlias = null,
          UserName = userName
        };
        if (!CredWrite(ref cred, 0)) {
          throw new InvalidOperationException("CredWrite failed with Win32 error " + Marshal.GetLastWin32Error());
        }
      } finally {
        Array.Clear(bytes, 0, bytes.Length);
        Marshal.FreeHGlobal(blob);
      }
    }
  }
}
'@
}

function ConvertFrom-SecureStringPlain {
  param([Security.SecureString]$Secure)
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim()
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

$plainToken = if ($Token) { $Token.Trim() } else { '' }
$loadedFromCache = $false
if (-not $plainToken -and $TokenEnvVar) {
  $envTok = [Environment]::GetEnvironmentVariable($TokenEnvVar)
  if ($envTok) {
    $plainToken = $envTok.Trim()
  }
}
if (-not $plainToken -and $SetBotCommands -and ($BotName -eq 'edge_approvals')) {
  $envApprovalTok = [Environment]::GetEnvironmentVariable('TELEGRAM_BOT_EDGE_APPROVALS')
  if ($envApprovalTok) {
    $plainToken = $envApprovalTok.Trim()
  }
}
if (-not $plainToken -and -not $PromptToken) {
  $existingCred = [EdgeTg.WinCred]::ReadUtf8OrUtf16($CredTargetName)
  if ($existingCred) {
    $plainToken = $existingCred
    $loadedFromCache = $true
  }
}

if (-not $plainToken) {
  if ($DryRun) {
    [pscustomobject]@{
      ok = $true
      dryRun = $true
      botName = $BotName
      credTarget = $CredTargetName
      secretsStoreId = $SecretsStoreId
      secretsStoreName = $StoreSecretName
      webhookUrl = if ($SetEdgeApprovalWebhook) { $EdgeWebhookUrl } else { $null }
      note = 'No token supplied or cached in CredMan (or -PromptToken requested); dry-run plan validated without calling Telegram API.'
    } | ConvertTo-Json -Depth 5
    exit 0
  }
  if (-not [Environment]::UserInteractive) {
    throw "Missing -Token and no cached credential at '$CredTargetName' in non-interactive session."
  }
  $sec = Read-Host -Prompt "Enter Telegram bot token for '$BotName'" -AsSecureString
  $plainToken = ConvertFrom-SecureStringPlain -Secure $sec
}

$hermesTok = [EdgeTg.WinCred]::ReadUtf8OrUtf16('HermesSecrets/TELEGRAM_BOT_TOKEN')
$joshmailTok = [EdgeTg.WinCred]::ReadUtf8OrUtf16('HermesSecrets/JOSHMAIL_TELEGRAM_BOT_TOKEN')
$botId = [int64]0
$botUsername = ''

while ($true) {
  if ($plainToken -notmatch '^\d{6,14}:[A-Za-z0-9_-]{20,}$') {
    throw 'Provided token does not match Telegram Bot API token format (<bot_id>:<secret>).'
  }

  # Hard line: never touch HermesLocal1999Bot, Hermes_joshmail_bot, or other protected polling bots.
  if (($hermesTok -and $plainToken -eq $hermesTok) -or ($joshmailTok -and $plainToken -eq $joshmailTok)) {
    if ($loadedFromCache -and [Environment]::UserInteractive -and -not $DryRun) {
      Write-Warning "Cached credential '$CredTargetName' holds a protected Hermes polling bot token. Prompting for a new dedicated BotFather token to replace it."
      $sec = Read-Host -Prompt "Enter NEW Telegram bot token for '$BotName'" -AsSecureString
      $plainToken = ConvertFrom-SecureStringPlain -Secure $sec
      $loadedFromCache = $false
      continue
    }
    throw 'REFUSED (Principle 7): Provided token matches an active Hermes polling/notification bot token. Use a dedicated BotFather bot.'
  }

  $meResp = Invoke-RestMethod -Method Get -Uri ("https://api.telegram.org/bot$plainToken/getMe") -TimeoutSec 15
  if (-not $meResp.ok) {
    throw 'Telegram getMe failed for provided token.'
  }
  $botId = [int64]$meResp.result.id
  $botUsername = [string]$meResp.result.username

  if (($ProtectedBotIds -contains $botId) -or ($ProtectedBotUsernames -contains $botUsername)) {
    if ($loadedFromCache -and [Environment]::UserInteractive -and -not $DryRun) {
      Write-Warning "Cached credential '$CredTargetName' currently holds protected polling bot @$botUsername ($botId). Prompting for a new dedicated BotFather token to replace it."
      $sec = Read-Host -Prompt "Enter NEW Telegram bot token for '$BotName'" -AsSecureString
      $plainToken = ConvertFrom-SecureStringPlain -Secure $sec
      $loadedFromCache = $false
      continue
    }
    throw "REFUSED (Principle 7): Bot @$botUsername ($botId) is a protected polling bot. Never overwrite its webhook or commands."
  }
  break
}

$whResp = Invoke-RestMethod -Method Get -Uri ("https://api.telegram.org/bot$plainToken/getWebhookInfo") -TimeoutSec 15
$currentWebhookUrl = if ($whResp.result.url) { [string]$whResp.result.url } else { '' }
$pendingUpdates = if ($null -ne $whResp.result.pending_update_count) { [int]$whResp.result.pending_update_count } else { 0 }

$pollerConflict = $false
if ($SetEdgeApprovalWebhook -and -not $currentWebhookUrl) {
  try {
    $null = Invoke-RestMethod -Method Get -Uri ("https://api.telegram.org/bot$plainToken/getUpdates?limit=1&timeout=0") -TimeoutSec 10
  } catch {
    $statusCode = 0
    if ($_.Exception.Response) {
      $statusCode = [int]$_.Exception.Response.StatusCode
    }
    if ($statusCode -eq 409) {
      $pollerConflict = $true
    }
  }
}

if ($pollerConflict -and -not $Force) {
  throw "CONFLICT (Principle 7): Bot @$botUsername ($botId) has an active getUpdates poller (HTTP 409). Aborting setWebhook; pass -Force only if you intentionally retired the poller."
}

if ($SetEdgeApprovalWebhook -and $currentWebhookUrl -and ($currentWebhookUrl -ne $EdgeWebhookUrl) -and -not $Force) {
  throw "CONFLICT (Principle 7): Bot @$botUsername ($botId) already has webhook '$currentWebhookUrl'. Pass -Force to overwrite with '$EdgeWebhookUrl'."
}

$webhookSecret = $null
if ($SetEdgeApprovalWebhook) {
  $webhookSecret = [EdgeTg.WinCred]::ReadUtf8OrUtf16('HermesSecrets/CLOUDFLARE_EDGE_TELEGRAM_WEBHOOK_SECRET')
  if (-not $webhookSecret) {
    throw 'Missing HermesSecrets/CLOUDFLARE_EDGE_TELEGRAM_WEBHOOK_SECRET in Windows Credential Manager.'
  }
}

if ($DryRun) {
  [pscustomobject]@{
    ok = $true
    dryRun = $true
    botId = $botId
    botUsername = $botUsername
    currentWebhookUrl = $currentWebhookUrl
    pendingUpdates = $pendingUpdates
    pollerConflict = $pollerConflict
    credTarget = $CredTargetName
    wouldSaveCredMan = $true
    wouldStoreInSecretsStore = [bool]$StoreInSecretsStore
    secretsStoreId = $SecretsStoreId
    secretsStoreName = $StoreSecretName
    wouldSetWebhook = [bool]$SetEdgeApprovalWebhook
    targetWebhookUrl = if ($SetEdgeApprovalWebhook) { $EdgeWebhookUrl } else { $null }
    wouldSetCommands = [bool]$SetBotCommands
  } | ConvertTo-Json -Depth 5
  exit 0
}

if (-not ($SetBotCommands -and (-not $SetEdgeApprovalWebhook) -and (-not $StoreInSecretsStore))) {
  [EdgeTg.WinCred]::WriteUtf8($CredTargetName, $plainToken, $botUsername)
}

$secretsStoreAction = 'skipped'
if ($StoreInSecretsStore) {
  $existingSecrets = (cf secrets-store secrets list --store-id $SecretsStoreId --quiet | ConvertFrom-Json)
  $existing = $existingSecrets | Where-Object { $_.name -eq $StoreSecretName } | Select-Object -First 1
  if ($existing) {
    $bodyObj = @{ value = $plainToken; comment = "edge-hub:@$botUsername"; scopes = @('workers') }
    $bodyJson = (ConvertTo-Json -InputObject $bodyObj -Compress).Replace('"', '\"')
    $null = cf secrets-store secrets edit $existing.id --store-id $SecretsStoreId --body $bodyJson --quiet
    if ($LASTEXITCODE -ne 0) { throw "cf secrets-store secrets edit failed (exit $LASTEXITCODE)" }
    $secretsStoreAction = "updated:$($existing.id)"
  } else {
    $bodyArr = @(@{ name = $StoreSecretName; value = $plainToken; comment = "edge-hub:@$botUsername"; scopes = @('workers') })
    $bodyJson = (ConvertTo-Json -InputObject $bodyArr -Compress).Replace('"', '\"')
    $null = cf secrets-store secrets create $SecretsStoreId --body $bodyJson --quiet
    if ($LASTEXITCODE -ne 0) { throw "cf secrets-store secrets create failed (exit $LASTEXITCODE)" }
    $secretsStoreAction = "created:$StoreSecretName"
  }
}

$webhookResult = 'skipped'
if ($SetEdgeApprovalWebhook) {
  $swPayload = @{
    url = $EdgeWebhookUrl
    secret_token = $webhookSecret
    allowed_updates = @('callback_query', 'message')
  } | ConvertTo-Json -Compress
  $swResp = Invoke-RestMethod -Method Post -Uri ("https://api.telegram.org/bot$plainToken/setWebhook") -ContentType 'application/json; charset=utf-8' -Body $swPayload -TimeoutSec 15
  if (-not $swResp.ok) {
    throw 'Telegram setWebhook failed.'
  }
  $webhookResult = $EdgeWebhookUrl
}

$commandsResult = 'skipped'
if ($SetBotCommands) {
  $cmdsPayload = @{
    commands = @(
      @{ command = 'status'; description = 'Edge services, kill switch, queue, 24h alerts' },
      @{ command = 'stop'; description = 'Engage global emergency stop (holds until /go)' },
      @{ command = 'go'; description = 'Clear global emergency stop (confirmation)' },
      @{ command = 'rag'; description = 'Ask public clinical guidelines (non-patient)' },
      @{ command = 'pc'; description = 'Trigger Draft-Only PC Outlook/mail actions' },
      @{ command = 'kill'; description = 'Pause remote PC bridge (confirmation)' },
      @{ command = 'restore'; description = 'Resume remote PC bridge (confirmation)' },
      @{ command = 'help'; description = 'Show command menu and voice note tip' }
    )
  } | ConvertTo-Json -Depth 4 -Compress
  $cmdResp = Invoke-RestMethod -Method Post -Uri ("https://api.telegram.org/bot$plainToken/setMyCommands") -ContentType 'application/json; charset=utf-8' -Body $cmdsPayload -TimeoutSec 15
  if (-not $cmdResp.ok) {
    throw 'Telegram setMyCommands failed.'
  }
  $commandsResult = 'configured:8'
}

[pscustomobject]@{
  ok = $true
  dryRun = $false
  botId = $botId
  botUsername = $botUsername
  credTarget = $CredTargetName
  secretsStore = $secretsStoreAction
  webhook = $webhookResult
  commands = $commandsResult
} | ConvertTo-Json -Depth 5
