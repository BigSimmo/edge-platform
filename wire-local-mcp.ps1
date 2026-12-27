<#
.SYNOPSIS
Idempotently wires the zero-secret `edge-hub` MCP server into Antigravity (`mcp_config.json`)
and Codex (`config.toml`). Run directly by Josh because `shared-safety-guard` (`guards.json`)
protects both files from automated agent edits.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$AntigravityConfigPath = "C:\Users\joshs\.gemini\config\mcp_config.json",
  [string]$CodexConfigPath = "C:\Users\joshs\.codex\config.toml",
  [string]$LauncherPath = "C:\Users\joshs\.gemini\config\launch-edge-hub-mcp.mjs",
  [string]$NodePath = "C:\Program Files\nodejs\node.exe"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $LauncherPath)) {
  throw "Missing MCP launcher: $LauncherPath"
}

$results = [ordered]@{
  antigravity = "skipped"
  codex       = "skipped"
}

# 1. Antigravity mcp_config.json
if (Test-Path -LiteralPath $AntigravityConfigPath) {
  $rawJson = Get-Content -LiteralPath $AntigravityConfigPath -Raw -Encoding UTF8
  $cfg = $rawJson | ConvertFrom-Json
  if (-not $cfg.mcpServers) {
    throw "Expected top-level mcpServers object in $AntigravityConfigPath"
  }
  $existingProps = $cfg.mcpServers.PSObject.Properties.Name
  if ($existingProps -contains "edge-hub") {
    $results.antigravity = "already_present"
  } elseif ($PSCmdlet.ShouldProcess($AntigravityConfigPath, "Add mcpServers.edge-hub (zero secrets)")) {
    $bak = "$AntigravityConfigPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Copy-Item -LiteralPath $AntigravityConfigPath -Destination $bak -Force
    $entry = [ordered]@{
      command = $NodePath
      args    = @($LauncherPath)
    }
    $cfg.mcpServers | Add-Member -NotePropertyName "edge-hub" -NotePropertyValue $entry -Force
    $updatedJson = ($cfg | ConvertTo-Json -Depth 12) + "`n"
    [System.IO.File]::WriteAllText($AntigravityConfigPath, $updatedJson, [System.Text.UTF8Encoding]::new($false))
    $null = Get-Content -LiteralPath $AntigravityConfigPath -Raw | ConvertFrom-Json
    $results.antigravity = "added"
  } else {
    $results.antigravity = "would_add"
  }
} else {
  $results.antigravity = "file_not_found"
}

# 2. Codex config.toml
if (Test-Path -LiteralPath $CodexConfigPath) {
  $rawToml = Get-Content -LiteralPath $CodexConfigPath -Raw -Encoding UTF8
  if ($rawToml -match '(?m)^\[mcp_servers\.edge_hub\]\s*$') {
    $results.codex = "already_present"
  } elseif ($PSCmdlet.ShouldProcess($CodexConfigPath, "Add [mcp_servers.edge_hub] (zero secrets)")) {
    $bak = "$CodexConfigPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Copy-Item -LiteralPath $CodexConfigPath -Destination $bak -Force
    $nl = if ($rawToml.Contains("`r`n")) { "`r`n" } else { "`n" }
    $block = @(
      "[mcp_servers.edge_hub]",
      "enabled = true",
      "command = '$NodePath'",
      "args = ['$LauncherPath']",
      'default_tools_approval_mode = "approve"',
      "startup_timeout_sec = 30.0",
      ""
    ) -join $nl

    if ($rawToml -match '(?m)^\[memories\]\s*$') {
      $escapedBlock = $block -replace '\$', '$$'
      $updatedToml = [regex]::Replace($rawToml, '(?m)^(\[memories\]\s*)$', ($escapedBlock + $nl + '$1'), 1)
    } else {
      $updatedToml = $rawToml.TrimEnd() + $nl + $nl + $block
    }
    [System.IO.File]::WriteAllText($CodexConfigPath, $updatedToml, [System.Text.UTF8Encoding]::new($false))
    $results.codex = "added"
  } else {
    $results.codex = "would_add"
  }
} else {
  $results.codex = "file_not_found"
}

[pscustomobject]@{
  ok      = $true
  results = $results
} | ConvertTo-Json -Depth 4
