# Windows PowerShell fixture: use the real credential locker and an isolated
# origin. All HTTP responses and user input are supplied in this process.
$ErrorActionPreference = 'Stop'
$fixtureOrigin = 'https://fixture-' + [guid]::NewGuid().ToString('N') + '.invalid'
$resource = "Falcon companion $fixtureOrigin"
$locker = [Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]::new()
$sample = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
$counts = @{ beats=0; previews=0 }
$companion = Join-Path $PSScriptRoot '..\companion\falcon.ps1'

function Read-Host($Prompt, [switch]$AsSecureString) {
    if ($AsSecureString) { return ConvertTo-SecureString 'fixture-code' -AsPlainText -Force }
    return 'PAIR'
}
function Invoke-RestMethod($Method, $Uri, $Headers, $MaximumRedirection, $TimeoutSec, $ErrorAction) {
    if ($Uri -eq "$fixtureOrigin/api/companion/pair") {
        $counts.previews++
        return @{ name='Test PC'; organization='Test org' }
    }
    if ($Uri -eq "$fixtureOrigin/api/companion/pair?confirm=1") { return @{ token=$sample } }
    if ($Uri -ne "$fixtureOrigin/api/companion/heartbeat" -or $Headers.Authorization -cne "Bearer $sample") {
        throw 'Unexpected fixture request'
    }
    $counts.beats++
    if ($counts.beats -eq 2) {
        $failure = [Exception]::new('Revoked fixture')
        $failure | Add-Member -MemberType NoteProperty -Name Response -Value @{ StatusCode=401 }
        throw $failure
    }
}
function Start-Sleep { throw 'End fixture session' }
try {
    try { & $companion -Origin $fixtureOrigin } catch { if ($_.Exception.Message -ne 'End fixture session') { throw } }
    & $companion -Origin $fixtureOrigin
    if ($counts.beats -ne 2 -or $counts.previews -ne 1) { throw 'Reconnect failed' }
    try {
        $null = $locker.Retrieve($resource, 'device')
        throw 'Revoked credential still present'
    } catch {
        if ($_.Exception.GetBaseException().HResult -ne -2147023728) { throw }
    }
    Write-Host 'Companion pairing, restart and revocation passed.'
} finally {
    try { $locker.Remove($locker.Retrieve($resource, 'device')) } catch {}
}
