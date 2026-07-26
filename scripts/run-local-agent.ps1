[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$WorkingDirectory,
    [Parameter(Mandatory)][string]$Task,
    [ValidateRange(1, 12)][int]$MaxTurns = 4,
    [switch]$KeepServicesRunning,
    [switch]$ReadOnly
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'local-agent\LocalAgent.psm1') -Force

try {
    $exitCode = Invoke-LocalAgent @PSBoundParameters
    exit $exitCode
} catch {
    Write-Error $_
    exit 1
}
