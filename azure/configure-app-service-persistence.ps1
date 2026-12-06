param(
  [Parameter(Mandatory = $true)]
  [string]$ResourceGroup,

  [Parameter(Mandatory = $true)]
  [string]$AppName
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  throw 'Azure CLI was not found. Install it from https://learn.microsoft.com/cli/azure/install-azure-cli-windows and reopen PowerShell.'
}

az account show --only-show-errors | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw 'Not signed in to Azure CLI. Run: az login'
}

Write-Host "Configuring persistent storage for App Service '$AppName'..."
az webapp config appsettings set `
  --resource-group $ResourceGroup `
  --name $AppName `
  --settings `
    WEBSITES_ENABLE_APP_SERVICE_STORAGE=true `
    DATA_DIR=/home/data `
    WEBSITES_PORT=3000 `
    HOST=0.0.0.0 `
    NODE_ENV=production `
  --only-show-errors | Out-Null

if ($LASTEXITCODE -ne 0) {
  throw 'Failed to update App Service settings. Check the resource group, app name and Azure permissions.'
}

Write-Host 'Persistent storage settings were saved. App Service usually restarts after app-setting changes.' -ForegroundColor Green
Write-Host 'Next: deploy the updated image, then verify /healthz and the Backup & data safety page.'
Write-Host 'IMPORTANT: Keep the App Service at one instance when using SQLite.' -ForegroundColor Yellow
