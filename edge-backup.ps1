[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('backup', 'list', 'verify-restore')]
  [string]$Action,

  [string]$BaseUrl = 'https://edge.joshsimpson.me',

  [string]$Label,

  [string]$Id
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Windows PowerShell 5.1 (.NET Framework 4.8) lacks System.Security.Cryptography.AesGcm;
# transparently hand off to PowerShell 7+ (pwsh.exe) when needed.
if (-not ('System.Security.Cryptography.AesGcm' -as [type])) {
  $pwshCmd = Get-Command pwsh.exe -ErrorAction SilentlyContinue
  $pwshPath = if ($pwshCmd) {
    $pwshCmd.Source
  } else {
    $candidate = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\pwsh.exe'
    if (Test-Path -LiteralPath $candidate) { $candidate } else { $null }
  }
  if (-not $pwshPath) {
    throw 'PowerShell 7+ (pwsh.exe) is required for System.Security.Cryptography.AesGcm.'
  }

  $forwardArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
  foreach ($kv in $PSBoundParameters.GetEnumerator()) {
    if ($kv.Value -is [switch]) {
      if ($kv.Value.IsPresent) {
        $forwardArgs += "-$($kv.Key)"
      }
    } elseif ($null -ne $kv.Value) {
      $forwardArgs += "-$($kv.Key)"
      $forwardArgs += [string]$kv.Value
    }
  }
  & $pwshPath @forwardArgs
  exit $LASTEXITCODE
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Initialize-EdgeCredApi {
  if (-not ('J.EdgeCredMan' -as [type])) {
    Add-Type -Namespace J -Name EdgeCredMan -MemberDefinition @'
[DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);

[DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
public static extern bool CredWrite(ref CREDENTIAL userCredential, int flags);

[DllImport("advapi32.dll")]
public static extern void CredFree(IntPtr cred);

[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
public struct CREDENTIAL {
  public int Flags;
  public int Type;
  public string TargetName;
  public string Comment;
  public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
  public int CredentialBlobSize;
  public IntPtr CredentialBlob;
  public int Persist;
  public int AttributeCount;
  public IntPtr Attributes;
  public string TargetAlias;
  public string UserName;
}
'@
  }
}

function Read-CredManSecret {
  param(
    [Parameter(Mandatory = $true)]
    [string]$TargetName
  )

  Initialize-EdgeCredApi
  $ptr = [IntPtr]::Zero
  if ([J.EdgeCredMan]::CredRead($TargetName, 1, 0, [ref]$ptr)) {
    try {
      $cred = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][J.EdgeCredMan+CREDENTIAL])
      if ($cred.CredentialBlobSize -gt 0) {
        $bytes = New-Object byte[] $cred.CredentialBlobSize
        [Runtime.InteropServices.Marshal]::Copy($cred.CredentialBlob, $bytes, 0, $bytes.Length)
        try {
          $isUtf16 = ($bytes.Length -ge 2 -and ($bytes.Length % 2) -eq 0 -and $bytes[1] -eq 0)
          $val = if ($isUtf16) { [Text.Encoding]::Unicode.GetString($bytes) } else { [Text.Encoding]::UTF8.GetString($bytes) }
          $val = $val.Trim()
          if ($val) {
            return $val
          }
        } finally {
          [Array]::Clear($bytes, 0, $bytes.Length)
        }
      }
    } finally {
      [J.EdgeCredMan]::CredFree($ptr)
    }
    return $null
  }

  $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  if ($err -eq 1168) {
    return $null
  }
  throw "CredRead failed for '$TargetName' with Win32 error $err."
}

function Write-CredManSecret {
  param(
    [Parameter(Mandatory = $true)]
    [string]$TargetName,

    [Parameter(Mandatory = $true)]
    [string]$SecretText,

    [string]$Comment = 'Client-side AES-256-GCM backup key for josh-edge-hub'
  )

  Initialize-EdgeCredApi
  $blobBytes = [Text.Encoding]::UTF8.GetBytes($SecretText)
  if ($blobBytes.Length -eq 0 -or $blobBytes.Length -gt 2560) {
    throw "Invalid credential blob size ($($blobBytes.Length) bytes) for '$TargetName'."
  }

  $blobPtr = [Runtime.InteropServices.Marshal]::AllocHGlobal($blobBytes.Length)
  try {
    [Runtime.InteropServices.Marshal]::Copy($blobBytes, 0, $blobPtr, $blobBytes.Length)
    $cred = New-Object J.EdgeCredMan+CREDENTIAL
    $cred.Flags = 0
    $cred.Type = 1
    $cred.TargetName = $TargetName
    $cred.Comment = $Comment
    $cred.CredentialBlobSize = $blobBytes.Length
    $cred.CredentialBlob = $blobPtr
    $cred.Persist = 2
    $cred.AttributeCount = 0
    $cred.Attributes = [IntPtr]::Zero
    $cred.TargetAlias = $null
    $cred.UserName = 'edge-backup'

    if (-not [J.EdgeCredMan]::CredWrite([ref]$cred, 0)) {
      $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
      throw "CredWrite failed for '$TargetName' with Win32 error $err."
    }
  } finally {
    [Array]::Clear($blobBytes, 0, $blobBytes.Length)
    [Runtime.InteropServices.Marshal]::FreeHGlobal($blobPtr)
  }
}

function Get-EdgeHubToken {
  $val = Read-CredManSecret -TargetName 'HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN'
  if (-not $val) {
    throw "Missing or empty secret in Windows Credential Manager target 'HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN'."
  }
  return $val
}

function Get-BackupKeyBytes {
  param(
    [switch]$CreateIfMissing
  )

  $target = 'HermesSecrets/CLOUDFLARE_EDGE_BACKUP_KEY'
  $existing = Read-CredManSecret -TargetName $target
  if (-not $existing) {
    if (-not $CreateIfMissing) {
      throw "Missing backup key in Windows Credential Manager target '$target'."
    }
    $generated = New-Object byte[] 32
    $b64 = $null
    try {
      [System.Security.Cryptography.RandomNumberGenerator]::Fill($generated)
      $b64 = [Convert]::ToBase64String($generated)
      Write-CredManSecret -TargetName $target -SecretText $b64
      $copy = New-Object byte[] 32
      [Array]::Copy($generated, $copy, 32)
      return $copy
    } finally {
      [Array]::Clear($generated, 0, $generated.Length)
      $b64 = $null
    }
  }

  $decoded = [Convert]::FromBase64String($existing)
  if ($decoded.Length -ne 32) {
    [Array]::Clear($decoded, 0, $decoded.Length)
    throw "Backup key in '$target' must decode to 32 bytes (got $($decoded.Length))."
  }
  return $decoded
}

function Get-Sha256Hex {
  param(
    [Parameter(Mandatory = $true)]
    [byte[]]$Bytes
  )

  $hash = [System.Security.Cryptography.SHA256]::HashData($Bytes)
  return ([BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
}

function Get-FirstPropValue {
  param(
    [Parameter(Mandatory = $true)]
    [object[]]$Objects,

    [Parameter(Mandatory = $true)]
    [string[]]$Names
  )

  foreach ($obj in $Objects) {
    if ($null -eq $obj) { continue }
    foreach ($name in $Names) {
      $prop = $obj.PSObject.Properties[$name]
      if ($null -ne $prop -and $null -ne $prop.Value -and -not [string]::IsNullOrWhiteSpace([string]$prop.Value)) {
        return [string]$prop.Value
      }
    }
  }
  return $null
}

function Test-EdgeHubRepoRoot {
  param(
    [string]$Root
  )

  if ([string]::IsNullOrWhiteSpace($Root)) {
    return $false
  }

  try {
    $config = Join-Path $Root 'cloudflare.config.ts'
    $pkg = Join-Path $Root 'package.json'
    return ((Test-Path -LiteralPath $config -PathType Leaf) -and (Test-Path -LiteralPath $pkg -PathType Leaf))
  } catch {
    return $false
  }
}

function Resolve-EdgeHubRepoRoot {
  # Zip entry names stay cloudflare-edge-hub/... for backup-gate. Source files may live
  # in this script's checkout, or in Tools\edge-platform / Tools\cloudflare-edge-hub.
  $candidates = New-Object System.Collections.Generic.List[string]

  if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) {
    [void]$candidates.Add($PSScriptRoot)
    $parent = Split-Path -Parent $PSScriptRoot
    if (-not [string]::IsNullOrWhiteSpace($parent)) {
      [void]$candidates.Add((Join-Path $parent 'edge-platform'))
      [void]$candidates.Add((Join-Path $parent 'cloudflare-edge-hub'))
    }
  }

  if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    $tools = Join-Path $env:USERPROFILE 'Tools'
    [void]$candidates.Add((Join-Path $tools 'edge-platform'))
    [void]$candidates.Add((Join-Path $tools 'cloudflare-edge-hub'))
  }

  [void]$candidates.Add('C:\Users\joshs\Tools\edge-platform')
  [void]$candidates.Add('C:\Users\joshs\Tools\cloudflare-edge-hub')

  $tried = New-Object System.Collections.Generic.List[string]
  $seen = @{}
  foreach ($candidate in $candidates) {
    if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
    try {
      # Keep Windows drive paths intact if this helper is ever parsed on a non-Windows host.
      $full = if ([IO.Path]::IsPathRooted($candidate)) { [IO.Path]::GetFullPath($candidate) } else { $candidate }
    } catch {
      $full = $candidate
    }
    $key = $full.ToLowerInvariant()
    if ($seen.ContainsKey($key)) { continue }
    $seen[$key] = $true
    [void]$tried.Add($full)
    if (Test-EdgeHubRepoRoot -Root $full) {
      return $full
    }
  }

  throw ("Could not find the Edge Hub repository after the cloudflare-edge-hub -> edge-platform rename. Looked for cloudflare.config.ts and package.json in: {0}. Run edge-backup.ps1 from the edge-platform checkout, or restore that folder (formerly cloudflare-edge-hub) under Tools." -f ($tried -join '; '))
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

switch ($Action) {
  'list' {
    $resp = Invoke-RestMethod -Method GET -Uri "$cleanBaseUrl/api/backups" -Headers $headers -TimeoutSec 30
    ConvertTo-Json -InputObject $resp -Depth 10
  }

  'backup' {
    $repoRoot = Resolve-EdgeHubRepoRoot
    $snapshotFiles = @(
      @{ Source = 'C:\Users\joshs\ai-rules\global-rules.md'; Entry = 'ai-rules/global-rules.md' },
      @{ Source = 'C:\Users\joshs\ai-rules\working-rules.md'; Entry = 'ai-rules/working-rules.md' },
      @{ Source = (Join-Path $repoRoot 'cloudflare.config.ts'); Entry = 'cloudflare-edge-hub/cloudflare.config.ts' },
      @{ Source = (Join-Path $repoRoot 'package.json'); Entry = 'cloudflare-edge-hub/package.json' }
    )

    foreach ($item in $snapshotFiles) {
      if (-not (Test-Path -LiteralPath $item.Source -PathType Leaf)) {
        throw "Required non-clinical snapshot file not found: $($item.Source). Restore that file, then re-run backup. The zip entry name stays '$($item.Entry)'."
      }
    }

    $effectiveLabel = if ([string]::IsNullOrWhiteSpace($Label)) {
      "snapshot-$((Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss'))"
    } else {
      $Label.Trim()
    }

    $tempZip = Join-Path ([IO.Path]::GetTempPath()) ("edge-backup-$([guid]::NewGuid().ToString('N')).zip")
    $keyBytes = $null
    $zipBytes = $null
    $ciphertext = $null
    $combined = $null
    $aes = $null

    try {
      $zip = [System.IO.Compression.ZipFile]::Open($tempZip, [System.IO.Compression.ZipArchiveMode]::Create)
      try {
        foreach ($item in $snapshotFiles) {
          [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip,
            $item.Source,
            $item.Entry,
            [System.IO.Compression.CompressionLevel]::Optimal
          )
        }
      } finally {
        $zip.Dispose()
      }

      $zipBytes = [IO.File]::ReadAllBytes($tempZip)
      Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue

      $sha256 = Get-Sha256Hex -Bytes $zipBytes
      $keyBytes = Get-BackupKeyBytes -CreateIfMissing
      $nonce = New-Object byte[] 12
      [System.Security.Cryptography.RandomNumberGenerator]::Fill($nonce)

      $ciphertext = New-Object byte[] $zipBytes.Length
      $tag = New-Object byte[] 16
      $aes = New-Object System.Security.Cryptography.AesGcm($keyBytes, 16)
      $aes.Encrypt($nonce, $zipBytes, $ciphertext, $tag)

      $combined = New-Object byte[] ($ciphertext.Length + 16)
      [Array]::Copy($ciphertext, 0, $combined, 0, $ciphertext.Length)
      [Array]::Copy($tag, 0, $combined, $ciphertext.Length, 16)

      $bodyObj = @{
        label         = $effectiveLabel
        ciphertextB64 = [Convert]::ToBase64String($combined)
        ivB64         = [Convert]::ToBase64String($nonce)
        sha256        = $sha256
        keyVersion    = 'v1'
      }
      $jsonBody = ConvertTo-Json -InputObject $bodyObj -Depth 5 -Compress

      $resp = Invoke-RestMethod `
        -Method PUT `
        -Uri "$cleanBaseUrl/api/backups" `
        -Headers $headers `
        -TimeoutSec 30 `
        -ContentType 'application/json; charset=utf-8' `
        -Body ([Text.Encoding]::UTF8.GetBytes($jsonBody))

      ConvertTo-Json -InputObject $resp -Depth 10
    } finally {
      if (Test-Path -LiteralPath $tempZip) {
        Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue
      }
      if ($null -ne $aes) { $aes.Dispose() }
      if ($null -ne $keyBytes) { [Array]::Clear($keyBytes, 0, $keyBytes.Length) }
      if ($null -ne $zipBytes) { [Array]::Clear($zipBytes, 0, $zipBytes.Length) }
      if ($null -ne $ciphertext) { [Array]::Clear($ciphertext, 0, $ciphertext.Length) }
      if ($null -ne $combined) { [Array]::Clear($combined, 0, $combined.Length) }
    }
  }

  'verify-restore' {
    if ([string]::IsNullOrWhiteSpace($Id)) {
      throw "Parameter -Id is required for -Action 'verify-restore'."
    }

    $escapedId = [uri]::EscapeDataString($Id.Trim())
    $resp = Invoke-RestMethod -Method GET -Uri "$cleanBaseUrl/api/backups/$escapedId" -Headers $headers -TimeoutSec 30

    $candidates = @($resp)
    foreach ($nestedKey in @('backup', 'snapshot', 'metadata', 'meta', 'data', 'payload')) {
      $prop = $resp.PSObject.Properties[$nestedKey]
      if ($null -ne $prop -and $null -ne $prop.Value) {
        $candidates += $prop.Value
      }
    }

    $ciphertextB64 = Get-FirstPropValue -Objects $candidates -Names @('ciphertextB64', 'ciphertext_b64')
    $ivB64 = Get-FirstPropValue -Objects $candidates -Names @('ivB64', 'iv_b64', 'nonceB64')
    $expectedSha256 = Get-FirstPropValue -Objects $candidates -Names @('sha256')

    if (-not $ciphertextB64 -or -not $ivB64 -or -not $expectedSha256) {
      throw "Backup response for '$Id' is missing ciphertextB64, ivB64, or sha256."
    }

    $keyBytes = $null
    $combined = $null
    $ciphertext = $null
    $plaintext = $null
    $aes = $null
    $tempDir = Join-Path ([IO.Path]::GetTempPath()) ("edge-verify-$([guid]::NewGuid().ToString('N'))")
    $tempZip = Join-Path $tempDir 'snapshot.zip'
    $extractDir = Join-Path $tempDir 'extracted'

    try {
      $keyBytes = Get-BackupKeyBytes
      $nonce = [Convert]::FromBase64String($ivB64)
      if ($nonce.Length -ne 12) {
        throw "Expected 12-byte GCM nonce, got $($nonce.Length) bytes."
      }

      $combined = [Convert]::FromBase64String($ciphertextB64)
      if ($combined.Length -lt 16) {
        throw "Ciphertext payload too short ($($combined.Length) bytes)."
      }

      $cipherLen = $combined.Length - 16
      $ciphertext = New-Object byte[] $cipherLen
      $tag = New-Object byte[] 16
      [Array]::Copy($combined, 0, $ciphertext, 0, $cipherLen)
      [Array]::Copy($combined, $cipherLen, $tag, 0, 16)

      $plaintext = New-Object byte[] $cipherLen
      $aes = New-Object System.Security.Cryptography.AesGcm($keyBytes, 16)
      $aes.Decrypt($nonce, $ciphertext, $tag, $plaintext)

      $actualSha256 = Get-Sha256Hex -Bytes $plaintext
      $sha256Match = ($actualSha256 -eq $expectedSha256.Trim().ToLowerInvariant())
      if (-not $sha256Match) {
        throw "SHA-256 mismatch on decrypted snapshot '$Id': expected $expectedSha256, got $actualSha256."
      }

      [void][IO.Directory]::CreateDirectory($extractDir)
      [IO.File]::WriteAllBytes($tempZip, $plaintext)
      Expand-Archive -LiteralPath $tempZip -DestinationPath $extractDir -Force

      if (-not (Test-Path -LiteralPath $extractDir -PathType Container)) {
        throw "Extracted restore folder not found: $extractDir"
      }

      $extractedFiles = @(Get-ChildItem -LiteralPath $extractDir -Recurse -File)
      $fileCount = $extractedFiles.Count
      if ($fileCount -lt 4) {
        throw "Expanded archive for '$Id' contained $fileCount file(s); expected at least 4."
      }

      $result = [ordered]@{
        ok          = $true
        id          = $Id.Trim()
        sha256Match = $true
        fileCount   = $fileCount
      }
      ConvertTo-Json -InputObject $result -Depth 5
    } finally {
      if ($null -ne $aes) { $aes.Dispose() }
      if ($null -ne $keyBytes) { [Array]::Clear($keyBytes, 0, $keyBytes.Length) }
      if ($null -ne $combined) { [Array]::Clear($combined, 0, $combined.Length) }
      if ($null -ne $ciphertext) { [Array]::Clear($ciphertext, 0, $ciphertext.Length) }
      if ($null -ne $plaintext) { [Array]::Clear($plaintext, 0, $plaintext.Length) }
      if (Test-Path -LiteralPath $tempDir) {
        Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
}
