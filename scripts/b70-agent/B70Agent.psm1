#Requires -Version 5.1
<#
.SYNOPSIS
    Minimal direct-interaction launcher for a bounded local B70 Claude Code
    coding session. Testable core: validation logic is pure (no process
    spawning); orchestration functions wrap side effects thinly so Pester can
    mock them without a GPU or live services.
#>

Set-StrictMode -Version Latest

$script:RequiredHostname = 'DESKTOP-3DQ17ED'
$script:CanonicalRepoPath = 'C:\Users\nicki\Projects\life-harness'
$script:DefaultApprovedRoot = 'C:\Users\nicki\Projects\life-harness-worktrees'
$script:DefaultSessionRoot = 'C:\Users\nicki\Projects\life-harness-sessions'
$script:QwenPort = 8132
$script:AiGatewayPort = 8111
$script:AcgwPort = 8131

# --- pure validation -----------------------------------------------------

function Test-B70Hostname {
    <#
    .SYNOPSIS
        Return $true only when running on the required B70 desktop.
    #>
    param(
        [string]$ActualHostname = $env:COMPUTERNAME
    )
    return $ActualHostname -eq $script:RequiredHostname
}

function Resolve-B70ApprovedWorktree {
    <#
    .SYNOPSIS
        Validate a candidate worktree path against every launcher requirement.
        Pure with respect to the filesystem/git state passed in via
        -GitDir/-GitCommonDir/-ResolvedPath so it can be unit tested without a
        real repository.
    .OUTPUTS
        [pscustomobject] @{ Ok; Reason; ResolvedPath }
    #>
    param(
        [Parameter(Mandatory)][string]$CandidatePath,
        [Parameter(Mandatory)][string]$ResolvedPath,
        [Parameter(Mandatory)][bool]$PathExists,
        [string]$GitDir,
        [string]$GitCommonDir,
        [string]$ApprovedRoot = $script:DefaultApprovedRoot,
        [switch]$AllowOutsideApprovedRoot
    )

    if (-not $PathExists) {
        return [pscustomobject]@{ Ok = $false; Reason = 'worktree_path_does_not_exist'; ResolvedPath = $ResolvedPath }
    }

    $normalized = $ResolvedPath.TrimEnd('\')
    if ($normalized.Equals($script:CanonicalRepoPath.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)) {
        return [pscustomobject]@{ Ok = $false; Reason = 'canonical_checkout_rejected'; ResolvedPath = $ResolvedPath }
    }

    if ([string]::IsNullOrWhiteSpace($GitDir) -or [string]::IsNullOrWhiteSpace($GitCommonDir)) {
        return [pscustomobject]@{ Ok = $false; Reason = 'not_a_git_worktree'; ResolvedPath = $ResolvedPath }
    }
    if ($GitDir.TrimEnd('\').Equals($GitCommonDir.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)) {
        # git-dir == git-common-dir identifies the main/canonical checkout,
        # never a linked worktree — this is git's own distinction, not a
        # heuristic, and doubles as a second, structural rejection of the
        # canonical checkout even if its path were ever renamed.
        return [pscustomobject]@{ Ok = $false; Reason = 'not_a_linked_worktree'; ResolvedPath = $ResolvedPath }
    }

    if (-not $AllowOutsideApprovedRoot) {
        $approvedNormalized = $ApprovedRoot.TrimEnd('\')
        if (-not $normalized.StartsWith("$approvedNormalized\", [System.StringComparison]::OrdinalIgnoreCase)) {
            return [pscustomobject]@{ Ok = $false; Reason = 'outside_approved_worktree_root'; ResolvedPath = $ResolvedPath }
        }
    }

    return [pscustomobject]@{ Ok = $true; Reason = 'ok'; ResolvedPath = $ResolvedPath }
}

function Test-B70CleanWorktree {
    <#
    .SYNOPSIS
        A worktree is safe to launch a session in only when `git status
        --short` is empty. No resume mode exists in this slice.
    #>
    param(
        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string]$GitStatusShortOutput
    )
    return [string]::IsNullOrWhiteSpace($GitStatusShortOutput)
}

function ConvertTo-B70AllowedToolsArgument {
    <#
    .SYNOPSIS
        Build Claude Code's --allowedTools value. Read/Edit are always
        included; Bash is scoped to the exact approved command via Claude
        Code's own Bash(<command>) permission syntax when one is supplied —
        a client-side layer on top of, never instead of, ai-gateway's own
        exact-match enforcement.
    #>
    param([string]$ApprovedTestCommand)
    $tools = @('Read', 'Edit')
    if (-not [string]::IsNullOrWhiteSpace($ApprovedTestCommand)) {
        $tools += "Bash($ApprovedTestCommand)"
    }
    return ($tools -join ',')
}

# --- process/service orchestration (thin, mockable) -----------------------

function Get-B70GitWorktreeInfo {
    <#
    .SYNOPSIS
        Real (non-pure) probe of a candidate path's git identity, for
        Resolve-B70ApprovedWorktree. Kept separate so the decision logic
        above stays unit-testable without invoking git.
    #>
    param([Parameter(Mandatory)][string]$CandidatePath)
    $exists = Test-Path -LiteralPath $CandidatePath -PathType Container
    $resolved = if ($exists) { (Resolve-Path -LiteralPath $CandidatePath).Path } else { $CandidatePath }
    $gitDir = $null
    $gitCommonDir = $null
    if ($exists) {
        try {
            $gitDir = (git -C $resolved rev-parse --git-dir 2>$null)
            $gitCommonDir = (git -C $resolved rev-parse --git-common-dir 2>$null)
            if ($gitDir -and -not [System.IO.Path]::IsPathRooted($gitDir)) {
                $gitDir = (Resolve-Path -LiteralPath (Join-Path $resolved $gitDir)).Path
            }
            if ($gitCommonDir -and -not [System.IO.Path]::IsPathRooted($gitCommonDir)) {
                $gitCommonDir = (Resolve-Path -LiteralPath (Join-Path $resolved $gitCommonDir)).Path
            }
        } catch {
            $gitDir = $null
            $gitCommonDir = $null
        }
    }
    return [pscustomobject]@{
        Exists       = $exists
        ResolvedPath = $resolved
        GitDir       = $gitDir
        GitCommonDir = $gitCommonDir
    }
}

function Get-B70GitState {
    param([Parameter(Mandatory)][string]$WorktreePath)
    $branchLine = (git -C $WorktreePath status --short --branch | Select-Object -First 1)
    $statusShort = (git -C $WorktreePath status --short | Where-Object { $_ -notmatch '^##' }) -join "`n"
    $head = (git -C $WorktreePath rev-parse HEAD)
    return [pscustomobject]@{
        Branch      = $branchLine
        StatusShort = $statusShort
        Head        = $head
    }
}

function Invoke-B70Schtasks {
    <#
    .SYNOPSIS
        Thin, named wrapper around schtasks.exe. Exists solely so Pester can
        mock a real PowerShell function instead of an external .exe, which
        is the reliable way to intercept this call across Pester versions.
    #>
    param([Parameter(Mandatory)][string[]]$Arguments)
    & schtasks.exe @Arguments | Out-Null
}

function Invoke-B70Taskkill {
    <#
    .SYNOPSIS
        Thin, named wrapper around taskkill.exe. See Invoke-B70Schtasks.
    #>
    param([Parameter(Mandatory)][string[]]$Arguments)
    & taskkill.exe @Arguments | Out-Null
}

function New-B70ScheduledTaskLauncher {
    <#
    .SYNOPSIS
        Start a long-lived local service via a Scheduled Task so it survives
        this SSH session's Job Object (the proven pattern from the B70 text-
        lane and minimum-tool-loop evidence). Returns task name + resulting
        PID once the process is observed.
    #>
    param(
        [Parameter(Mandatory)][string]$TaskName,
        [Parameter(Mandatory)][string]$CommandPath,
        [Parameter(Mandatory)][string]$ProcessImageName,
        [int]$WaitSeconds = 15
    )
    Invoke-B70Schtasks -Arguments @('/create', '/tn', $TaskName, '/tr', "`"$CommandPath`"", '/sc', 'once', '/st', '23:59', '/f')
    Invoke-B70Schtasks -Arguments @('/run', '/tn', $TaskName)
    $deadline = (Get-Date).AddSeconds($WaitSeconds)
    $proc = $null
    while ((Get-Date) -lt $deadline) {
        $proc = Get-CimInstance Win32_Process -Filter "Name='$ProcessImageName'" -ErrorAction SilentlyContinue |
            Sort-Object CreationDate -Descending | Select-Object -First 1
        if ($proc) { break }
        Start-Sleep -Milliseconds 500
    }
    return [pscustomobject]@{
        TaskName = $TaskName
        ProcessId = if ($proc) { $proc.ProcessId } else { $null }
        Started = [bool]$proc
    }
}

function Remove-B70ScheduledTaskLauncher {
    <#
    .SYNOPSIS
        Stop exactly the PID and Scheduled Task this launcher created for one
        service. Never touches any other process or task by name or PID.
    #>
    param(
        [Parameter(Mandatory)][string]$TaskName,
        [int]$ProcessId
    )
    if ($ProcessId) {
        try { Invoke-B70Taskkill -Arguments @('/PID', "$ProcessId", '/F') } catch {}
    }
    try { Invoke-B70Schtasks -Arguments @('/delete', '/tn', $TaskName, '/f') } catch {}
}

function Wait-B70Health {
    param(
        [Parameter(Mandatory)][string]$Url,
        [int]$TimeoutSeconds = 60,
        [scriptblock]$Prober = { param($u) Invoke-RestMethod -Uri $u -TimeoutSec 5 }
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $result = & $Prober $Url
            if ($result) { return $true }
        } catch {}
        Start-Sleep -Seconds 1
    }
    return $false
}

Export-ModuleMember -Function `
    Test-B70Hostname, `
    Resolve-B70ApprovedWorktree, `
    Test-B70CleanWorktree, `
    ConvertTo-B70AllowedToolsArgument, `
    Get-B70GitWorktreeInfo, `
    Get-B70GitState, `
    Invoke-B70Schtasks, `
    Invoke-B70Taskkill, `
    New-B70ScheduledTaskLauncher, `
    Remove-B70ScheduledTaskLauncher, `
    Wait-B70Health
