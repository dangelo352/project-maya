param(
    [ValidateSet('Adaptive','Standard')][string]$Mode = 'Adaptive',
    [int]$WaitSeconds = 180,
    [switch]$InstallCandidate
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$build = Join-Path $root 'build/windows-cuda-ik2-release'
$marker = Join-Path $build 'maya-elastic-kv.enabled'
$exe = Join-Path $build 'maya-ik2.exe'
$candidate = Join-Path $build 'maya-ik2-elastic-kv.exe'
$backup = Join-Path $build 'maya-ik2.before-elastic-kv.exe'
$base = 'http://127.0.0.1:18022'
function Api($Path, $Body = $null, $Timeout = 15) {
    if ($null -eq $Body) { return Invoke-RestMethod "$base$Path" -TimeoutSec $Timeout }
    return Invoke-RestMethod "$base$Path" -Method Post -ContentType 'application/json' -Body ($Body | ConvertTo-Json -Depth 12 -Compress) -TimeoutSec $Timeout
}
$previousMarker = Test-Path -LiteralPath $marker
$wanted = $Mode -eq 'Adaptive'
$installed = $false
$started = Get-Date
$deadline = $started.AddSeconds($WaitSeconds)
try {
    $health = Api '/health'
    if ($health.unloaded -eq $true -and !$InstallCandidate) {
        if ($wanted) { Set-Content -LiteralPath $marker -Value 'adaptive' -Encoding ascii }
        elseif (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker }
        Write-Output "Saved $Mode KV for Maya's next load. Maya stays unloaded."
        exit 0
    }
    $state = Api '/metrics'
    if (!$InstallCandidate -and $null -ne $state.engine.elastic_kv -and [bool]$state.engine.elastic_kv -eq $wanted) {
        Write-Output "Maya already uses $Mode KV. No reload needed."
        exit 0
    }
    if ($InstallCandidate -and !(Test-Path -LiteralPath $candidate)) { throw 'Candidate executable is missing.' }
    Write-Output "Switching Maya to $Mode KV; waiting for the current request to finish."
    do {
        try {
            $unload = Api '/models/unload' @{}
            $unloaded = $unload.status.value -eq 'unloaded'
        } catch {
            if ($_.Exception.Response.StatusCode -ne 409) { throw }
            $unloaded = $false
        }
        if (!$unloaded) {
            if ((Get-Date) -gt $deadline) { throw 'Maya stayed busy. No mode change applied; retry between requests.' }
            Start-Sleep -Seconds 2
        }
    } until ($unloaded)
    if ($wanted) { Set-Content -LiteralPath $marker -Value 'adaptive' -Encoding ascii }
    elseif (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker }
    if ($InstallCandidate) {
        if (!(Test-Path -LiteralPath $backup)) { Copy-Item -LiteralPath $exe -Destination $backup }
        # The engine is unloaded; the HTTP service stays up, avoiding DSH auto-start races.
        Copy-Item -LiteralPath $candidate -Destination $exe -Force
        $installed = $true
    }
    Write-Output 'Reloading Maya with the selected KV mode...'
    $load = Api '/models/load' @{model='inkling-2-mini'} 240
    $state = Api '/metrics'
    if ($null -eq $state.engine.elastic_kv -or [bool]$state.engine.elastic_kv -ne $wanted) {
        throw 'Loaded engine did not report the selected KV mode.'
    }
    if ([int]$state.engine.max_context -ne 200704) { throw 'Unexpected context limit after switching.' }
    Write-Output "Maya is ready: $Mode KV, 200704 context. This switch reloaded the engine once."
} catch {
    $failure = $_
    # Restore the previous mode. If first installation failed, restore the actual original binary too.
    if ($previousMarker) { Set-Content -LiteralPath $marker -Value 'adaptive' -Encoding ascii }
    elseif (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker }
    if ($installed) {
        try {
            $null = Api '/models/unload' @{}
            Copy-Item -LiteralPath $backup -Destination $exe -Force
            $null = Api '/models/load' @{model='inkling-2-mini'} 240
            Write-Warning 'Restored the original Maya executable and previous mode.'
        } catch { Write-Warning "Automatic restore needs attention: $_" }
    }
    throw $failure
}
