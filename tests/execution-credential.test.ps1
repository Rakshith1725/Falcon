# Exercise the production HTTP-to-exit-status and PowerShell cleanup path with
# an in-memory vault and fetch. No Windows Credential Locker entry is opened.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\companion\credential.ps1')
$credential = [pscustomobject]@{ Password = [guid]::NewGuid().ToString('N') }
$vault = [pscustomobject]@{ Removed = 0 }
$vault | Add-Member ScriptMethod Remove { param($item)
    if ($item -ne $credential) { throw 'Wrong credential removed' }
    $this.Removed++
}
function node {
    $program = @'
import { executionExitCode, executionPost } from "./companion/transport.mjs";
globalThis.fetch = async () => {
  if (process.argv[2] === "network") throw new TypeError("fetch failed");
  if (process.argv[2] === "timeout") throw new DOMException("timeout","TimeoutError");
  return new Response(null, {status:Number(process.argv[2])});
};
try { await executionPost("https://fixture.invalid", process.env.FALCON_DEVICE_TOKEN, "session")("connect") }
catch (error) { process.exitCode = executionExitCode(error) }
'@
    $program | & node.exe --input-type=module - $scenario
    $global:LASTEXITCODE = $LASTEXITCODE
}
Push-Location (Join-Path $PSScriptRoot '..')
try {
    foreach ($scenario in @('401','503','409','network','timeout')) {
        $vault.Removed = 0
        $output = (Start-FalconExecution $vault $credential 'https://fixture.invalid' 'https://portal.invalid' 6>&1 | Out-String).Trim()
        if ($output.Contains($credential.Password) -or $env:FALCON_DEVICE_TOKEN) { throw 'Credential hygiene failed' }
        if ($scenario -eq '401') {
            if ($vault.Removed -ne 1 -or $output -cne 'Device unpaired. Start the companion again to pair.') {
                throw 'Unauthorized response did not unpair cleanly'
            }
        } elseif ($vault.Removed -ne 0 -or $output) { throw 'Transient error changed pairing' }
    }
    Write-Host 'Execution credential handling passed for 401, 409, 503, timeout and network failure.'
} finally { Pop-Location }
