param(
  [Parameter(Mandatory=$true)]
  [string]$ExtensionId
)

$ErrorActionPreference = "Stop"
if ($ExtensionId -notmatch '^[a-p]{32}$') {
  throw "Enter the 32-character Chrome extension ID shown on chrome://extensions."
}

$node = (Get-Command node -ErrorAction Stop).Source
$source = Join-Path $PSScriptRoot "host.mjs"
$installDir = Join-Path $env:LOCALAPPDATA "OmniBrowse\native-host"
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$hostScript = Join-Path $installDir "host.mjs"
Copy-Item -Force $source $hostScript

$manifestPath = Join-Path $installDir "com.omnibrowse.bridge.json"
$manifest = @{
  name = "com.omnibrowse.bridge"
  description = "OmniBrowse authenticated local agent bridge"
  path = $node
  type = "stdio"
  args = @($hostScript)
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$manifestJson = $manifest | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($manifestPath, $manifestJson, [System.Text.UTF8Encoding]::new($false))

$registryPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.omnibrowse.bridge"
New-Item -Force -Path $registryPath | Out-Null
New-ItemProperty -Force -Path $registryPath -Name "(default)" -PropertyType String -Value $manifestPath | Out-Null

Write-Host "OmniBrowse native host installed."
Write-Host "Restart Chrome, open OmniBrowse settings, and connect the external agent bridge."
