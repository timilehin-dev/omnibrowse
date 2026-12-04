$ErrorActionPreference = "Stop"
$registryPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.omnibrowse.bridge"
if (Test-Path $registryPath) { Remove-Item -Recurse -Force $registryPath }
$installDir = Join-Path $env:LOCALAPPDATA "OmniBrowse\native-host"
if (Test-Path $installDir) { Remove-Item -Recurse -Force $installDir }
Write-Host "OmniBrowse native host uninstalled."
