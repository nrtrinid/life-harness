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
        Build Claude Code's --allowedTools value. Read/Edit/Write are always
        included; Bash is scoped to the exact approved command via Claude
        Code's own Bash(<command>) permission syntax when one is supplied —
        a client-side layer on top of, never instead of, ai-gateway's own
        exact-match enforcement.
    .DESCRIPTION
        The caller must pass the same command TEXT that will actually reach
        Claude Code's Bash tool — i.e. the shell-transport-wrapped form (see
        ConvertTo-B70ShellTransportCommand), not the bare approved command.
        Claude Code's own permission check compares the literal `command`
        string it receives against this scope; passing the unwrapped form
        here causes every (correctly wrapped) approved-test call to be
        denied client-side before it ever reaches a shell.

        Write is offered unconditionally, exactly like Read/Edit: the real
        enforcement of create-only, worktree-confined semantics lives
        server-side in ai-gateway (app.coding_write_tool), gated on this same
        session's worktree root, not on anything this client-side scope
        grants. This scope is a redundant, defense-in-depth layer on top of
        that -- never the authority for it.
    #>
    param([string]$ApprovedTestCommand)
    $tools = @('Read', 'Edit', 'Write')
    if (-not [string]::IsNullOrWhiteSpace($ApprovedTestCommand)) {
        $tools += "Bash($ApprovedTestCommand)"
    }
    return ($tools -join ',')
}

function ConvertTo-B70ClaudeCodeArguments {
    <#
    .SYNOPSIS
        Build the argument list passed to `claude` (via npx), split cleanly
        between interactive and print/non-interactive (-p) launches.
    .DESCRIPTION
        Several Claude Code flags — --no-session-persistence,
        --output-format, --forward-subagent-text, --include-partial-messages,
        etc. — are print-mode-only ("only works with --print" per `claude
        --help`) and error out ("--no-session-persistence can only be used
        with --print mode.") if passed to an interactive launch. This
        function is the single place that decides which flags apply to which
        mode, so the two call sites in b70-agent.ps1 can never drift apart
        again and so the split is unit-testable without spawning `claude`.

        Interactive mode (no -Prompt): starts the real REPL. Only flags that
        are valid for every mode are included.

        Print mode (-Prompt supplied): adds -p and the print-only flags this
        launcher relies on for scripted/dogfood runs (--no-session-persistence
        so sessions from ephemeral qualification runs are never written to
        disk, plus --output-format stream-json --verbose for transcript
        capture). The prompt text itself is always the final argument.
    #>
    param(
        [Parameter(Mandatory)][string]$Model,
        [Parameter(Mandatory)][string]$AllowedTools,
        [Parameter(Mandatory)][string]$PermissionMode,
        [string]$Prompt
    )
    $common = @('--bare', '--model', $Model, '--allowedTools', $AllowedTools, '--permission-mode', $PermissionMode)

    if ([string]::IsNullOrWhiteSpace($Prompt)) {
        return $common
    }

    return $common + @('-p', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', $Prompt)
}

function ConvertTo-B70LlamaServerCommandLine {
    <#
    .SYNOPSIS
        Build the exact llama-server.exe invocation line used inside the
        generated launch-qwen.cmd, with the configured context size in the
        same position every prior invocation hardcoded to 8192.
    .DESCRIPTION
        Only the model path is quoted (it can contain spaces); every other
        argument here never has -- this mirrors the exact quoting the
        launcher already used before context size became configurable, so
        this change touches nothing about how the line is parsed by
        llama-server's own argv handling.
    #>
    param(
        [Parameter(Mandatory)][string]$ModelPath,
        [Parameter(Mandatory)][string]$Alias,
        [Parameter(Mandatory)][int]$ContextSize
    )
    return "llama-server.exe -m `"$ModelPath`" --alias $Alias --host 127.0.0.1 --port 8132 " +
        "--ctx-size $ContextSize --batch-size 2048 --ubatch-size 512 --n-gpu-layers 99 " +
        "--parallel 1 --slots --metrics -lv 4"
}

function Get-B70LlamaServerContextSize {
    <#
    .SYNOPSIS
        Read the context size an already-running llama-server was actually
        started with, via its own /slots endpoint (n_ctx; confirmed present
        in the response every time --slots is passed, which this launcher
        always does).
    .DESCRIPTION
        Returns $null on any probe failure (unreachable, malformed response,
        missing field) -- the caller must treat $null the same as a mismatch
        (fail closed), never as "assume it matches".
    #>
    param(
        [string]$Url = 'http://127.0.0.1:8132/slots',
        [scriptblock]$Prober = { param($u) Invoke-RestMethod -Uri $u -TimeoutSec 5 }
    )
    try {
        $slots = & $Prober $Url
        if ($slots -and @($slots).Count -gt 0) {
            $first = @($slots)[0]
            if ($first.PSObject.Properties.Name -contains 'n_ctx') {
                return [int]$first.n_ctx
            }
        }
    } catch {}
    return $null
}

function ConvertTo-B70ShellTransportCommand {
    <#
    .SYNOPSIS
        Mirrors the Python-side _shell_transport_command exactly (see
        services/ai-gateway/app/providers/llama_server_coding.py) so the
        client-side --allowedTools scope matches what the gateway actually
        injects. The gateway remains the sole authoritative source of the
        real injected command text; this exists only to keep Claude Code's
        own permission layer in sync with it, not to duplicate ownership.
    #>
    param([Parameter(Mandatory)][string]$ApprovedTestCommand)
    $escaped = $ApprovedTestCommand -replace "'", "'\''"
    return "cmd.exe //c '$escaped'"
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
    .DESCRIPTION
        Two PID-discovery modes:
          - -PidFilePath supplied: the launched wrapper is required to write
            the real service PID to this file itself (a deterministic,
            session-bound handoff). Required whenever -ProcessImageName would
            be ambiguous — e.g. 'python.exe', which is not unique to this
            launcher's own services on this host. A live qualification run
            observed the previous image-name-matching approach record an
            unrelated/transient python.exe PID for ai-gateway and ACGW,
            leaving the real uvicorn workers and their ports orphaned after
            cleanup tried to kill the wrong PID.
          - -PidFilePath omitted, -ProcessImageName supplied: preserved
            fallback (image-name matching via CIM), kept only for the
            llama-server call site, whose image name is unique enough on
            this host that this has never misfired.
    #>
    param(
        [Parameter(Mandatory)][string]$TaskName,
        [Parameter(Mandatory)][string]$CommandPath,
        [string]$ProcessImageName,
        [string]$PidFilePath,
        [int]$WaitSeconds = 15
    )
    if ($PidFilePath -and (Test-Path -LiteralPath $PidFilePath)) {
        Remove-Item -LiteralPath $PidFilePath -Force -ErrorAction SilentlyContinue
    }
    Invoke-B70Schtasks -Arguments @('/create', '/tn', $TaskName, '/tr', "`"$CommandPath`"", '/sc', 'once', '/st', '23:59', '/f')
    Invoke-B70Schtasks -Arguments @('/run', '/tn', $TaskName)
    $deadline = (Get-Date).AddSeconds($WaitSeconds)
    $foundPid = $null
    while ((Get-Date) -lt $deadline) {
        if ($PidFilePath) {
            if (Test-Path -LiteralPath $PidFilePath) {
                $raw = Get-Content -LiteralPath $PidFilePath -Raw -ErrorAction SilentlyContinue
                if ($raw -and $raw.Trim() -match '^\d+$') {
                    $candidate = [int]$raw.Trim()
                    if (Get-Process -Id $candidate -ErrorAction SilentlyContinue) {
                        $foundPid = $candidate
                        break
                    }
                }
            }
        } else {
            $proc = Get-CimInstance Win32_Process -Filter "Name='$ProcessImageName'" -ErrorAction SilentlyContinue |
                Sort-Object CreationDate -Descending | Select-Object -First 1
            if ($proc) { $foundPid = $proc.ProcessId; break }
        }
        Start-Sleep -Milliseconds 250
    }
    return [pscustomobject]@{
        TaskName = $TaskName
        ProcessId = $foundPid
        Started = [bool]$foundPid
    }
}

function Remove-B70ScheduledTaskLauncher {
    <#
    .SYNOPSIS
        Stop exactly the PID and Scheduled Task this launcher created for one
        service. Never touches any other process or task by name or PID.
    .DESCRIPTION
        When -ExpectedProcessName is supplied, the recorded PID is only
        terminated if it still identifies a live process with that image
        name (Get-Process's short form, e.g. 'python', not 'python.exe').
        This guards against a stale or PID-reused recorded value — if the
        service already exited and the OS reassigned that PID to an
        unrelated process, this launcher must not kill it. A missing or
        mismatched PID is treated as "already gone": safe, not an error.
        When -PidFilePath is supplied, the handoff file is removed as part
        of session cleanup regardless of process outcome.
    #>
    param(
        [Parameter(Mandatory)][string]$TaskName,
        [int]$ProcessId,
        [string]$ExpectedProcessName,
        [string]$PidFilePath
    )
    if ($ProcessId) {
        $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
        if ($proc -and (-not $ExpectedProcessName -or $proc.ProcessName -eq $ExpectedProcessName)) {
            try { Invoke-B70Taskkill -Arguments @('/PID', "$ProcessId", '/T', '/F') } catch {}
        }
    }
    try { Invoke-B70Schtasks -Arguments @('/delete', '/tn', $TaskName, '/f') } catch {}
    if ($PidFilePath -and (Test-Path -LiteralPath $PidFilePath)) {
        try { Remove-Item -LiteralPath $PidFilePath -Force } catch {}
    }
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
    ConvertTo-B70ClaudeCodeArguments, `
    ConvertTo-B70LlamaServerCommandLine, `
    Get-B70LlamaServerContextSize, `
    ConvertTo-B70ShellTransportCommand, `
    Get-B70GitWorktreeInfo, `
    Get-B70GitState, `
    Invoke-B70Schtasks, `
    Invoke-B70Taskkill, `
    New-B70ScheduledTaskLauncher, `
    Remove-B70ScheduledTaskLauncher, `
    Wait-B70Health
