# Run with Windows PowerShell. The credential locker belongs to the current Windows user.
param([Parameter(Mandatory)][uri] $Origin, [string] $TestOrigin)
$ErrorActionPreference = 'Stop'
if (!$Origin.IsAbsoluteUri -or $Origin.Scheme -ne 'https' -or $Origin.UserInfo -or
    $Origin.AbsolutePath -ne '/' -or $Origin.Query -or $Origin.Fragment) {
    throw 'Enter the HTTPS origin of your Falcon dashboard.'
}
$base = $Origin.GetLeftPart([UriPartial]::Authority)
$resource = "Falcon companion $base"
$vault = [Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]::new()

function Invoke-Falcon([string] $Path, [string] $Authorization) {
    Invoke-RestMethod -Method Post -Uri "$base/api/companion/$Path" -Headers @{
        Authorization = $Authorization
    } -MaximumRedirection 0 -TimeoutSec 10 -ErrorAction Stop
}

try {
    $credential = $vault.Retrieve($resource, 'device')
} catch {
    # Windows Credential Locker returns ERROR_NOT_FOUND for an unpaired origin.
    if ($_.Exception.GetBaseException().HResult -ne -2147023728) { throw 'Cannot open the Windows credential locker.' }
    $credential = $null
}
if (!$credential) {
    $inputCode = Read-Host 'Pairing code from Falcon' -AsSecureString
    $code = [Net.NetworkCredential]::new('', $inputCode).Password.Trim().ToLowerInvariant()
    try {
        $preview = Invoke-Falcon 'pair' "Pair $code"
        Write-Host "Pair '$($preview.name)' with organization '$($preview.organization)' on ${base}?"
        if ((Read-Host 'Type PAIR to confirm') -cne 'PAIR') { return }
        $paired = Invoke-Falcon 'pair?confirm=1' "Pair $code"
        if ($paired.token -cnotmatch '^[0-9a-f]{64}$') { throw 'Invalid pairing response.' }
        $credential = [Windows.Security.Credentials.PasswordCredential,Windows.Security.Credentials,ContentType=WindowsRuntime]::new($resource, 'device', $paired.token)
        $vault.Add($credential)
    } catch {
        throw 'Could not complete pairing. Check Falcon Devices and create a fresh code if needed.'
    } finally {
        Remove-Variable code, paired -ErrorAction SilentlyContinue
        $inputCode.Dispose()
    }
}
$credential.RetrievePassword()
if ($TestOrigin) {
    Write-Host "Allow read-only workflow extraction from $TestOrigin using this Falcon Chrome profile?"
    if ((Read-Host 'Type ALLOW to arm. Press S in the companion to stop') -cne 'ALLOW') { return }
    try {
        $env:FALCON_DEVICE_TOKEN = $credential.Password
        & node --experimental-strip-types (Join-Path $PSScriptRoot 'execute.mjs') $base $TestOrigin
    } finally {
        Remove-Item Env:FALCON_DEVICE_TOKEN -ErrorAction SilentlyContinue
    }
    return
}
Write-Host "Sending presence to $base. Press Ctrl+C to stop."
while ($true) {
    try {
        $null = Invoke-Falcon 'heartbeat' "Bearer $($credential.Password)"
    } catch {
        if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) {
            $vault.Remove($credential)
            Write-Host 'Device unpaired. Start the companion again to pair.'
            return
        }
        Write-Host 'Falcon is unreachable. Retrying in 15 seconds.'
    }
    Start-Sleep -Seconds 15
}
