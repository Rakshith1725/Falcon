function Remove-FalconCredential($Vault, $Credential) {
    $Vault.Remove($Credential)
    Write-Host 'Device unpaired. Start the companion again to pair.'
}

function Start-FalconExecution($Vault, $Credential, $Dashboard, $ApprovedOrigin) {
    try {
        $env:FALCON_DEVICE_TOKEN = $Credential.Password
        & node --experimental-strip-types (Join-Path $PSScriptRoot 'execute.mjs') $Dashboard $ApprovedOrigin
        if ($LASTEXITCODE -eq 41) { Remove-FalconCredential $Vault $Credential }
    } finally {
        Remove-Item Env:FALCON_DEVICE_TOKEN -ErrorAction SilentlyContinue
    }
}
