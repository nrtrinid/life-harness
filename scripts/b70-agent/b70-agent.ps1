<#
.SYNOPSIS
    Direct-interaction launcher for a bounded local B70 Claude Code coding
    session: Read/Edit, plus one optional exact approved test command, no
    cloud orchestrator, no commit/push.

.EXAMPLE
    .\b70-agent.ps1 -Worktree 'C:\Users\nicki\Projects\life-harness-worktrees\my-task' `
        -ApprovedTestCommand 'python -m pytest services\ai-gateway\tests\test_specific_file.py -q'

.EXAMPLE
    # Scripted one-shot mode (used for qualification/dogfood, not required for direct use):
    .\b70-agent.ps1 -Worktree ... -ApprovedTestCommand ... -Prompt 'Fix the bug in x.py.'
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Worktree,
    [string]$ApprovedTestCommand,
    [string]$Prompt,
    [ValidateRange(1, 12)][int]$MaxTurns = 6,
    [ValidateRange(1, 4)][int]$MaxTestInvocations = 2,
    # 32768 is the qualified normal default (see README for the full 8K/16K/
    # 32K/64K qualification ladder): a realistic multi-file read/create/edit/
    # correction task completed cleanly with ~9GB of GPU headroom remaining
    # and no latency regression. 8192 is the proven rollback profile (a
    # bounded two-file task previously exceeded it: "coding request exceeds
    # llama-server context limit"). 16384 is an intermediate/conservative
    # profile -- qualified for short multi-turn sessions, but a realistic
    # correction-loop task hit silent context truncation at 16384 rather
    # than a clean rejection. 65536 is an opt-in larger-task profile: it
    # also completed the full realistic task with comfortable memory
    # headroom, but is not the default -- see README for why 32768, not
    # 65536, was chosen as the normal profile.
    [ValidateRange(2048, 65536)][int]$ContextSize = 32768,
    [string]$ApprovedRoot,
    [switch]$AllowOutsideApprovedRoot
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'B70Agent.psm1') -Force

$SessionRoot = 'C:\Users\nicki\Projects\life-harness-sessions'
$LlamaServerExe = 'C:\Users\nicki\Projects\llama.cpp-b10235-sycl-prebuilt\llama-server.exe'
$LlamaServerDir = 'C:\Users\nicki\Projects\llama.cpp-b10235-sycl-prebuilt'
$ModelPath = 'C:\Users\nicki\Models\coding\Qwen3-Coder-30B-A3B-Instruct-Q4_K_M\Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf'
$LlamaAlias = 'local-qwen3-coder-b10235'
$CanonicalVenvPython = 'C:\Users\nicki\Projects\life-harness\services\ai-gateway\.venv\Scripts\python.exe'

function Write-Classification([string]$Value) {
    Write-Host "CLASSIFICATION=$Value"
    return $Value
}

# 1. Host boundary --------------------------------------------------------
if (-not (Test-B70Hostname)) {
    Write-Classification 'host_rejected'
    exit 1
}

# 2-5. Worktree validation -------------------------------------------------
$info = Get-B70GitWorktreeInfo -CandidatePath $Worktree
$root = if ($ApprovedRoot) { $ApprovedRoot } else { 'C:\Users\nicki\Projects\life-harness-worktrees' }
$decision = Resolve-B70ApprovedWorktree `
    -CandidatePath $Worktree `
    -ResolvedPath $info.ResolvedPath `
    -PathExists $info.Exists `
    -GitDir $info.GitDir `
    -GitCommonDir $info.GitCommonDir `
    -ApprovedRoot $root `
    -AllowOutsideApprovedRoot:$AllowOutsideApprovedRoot

if (-not $decision.Ok) {
    Write-Host "Worktree rejected: $($decision.Reason)"
    Write-Classification "worktree_rejected_$($decision.Reason)"
    exit 1
}
$worktreePath = $decision.ResolvedPath

# 6-7. Record initial state, require clean --------------------------------
$initial = Get-B70GitState -WorktreePath $worktreePath
if (-not (Test-B70CleanWorktree -GitStatusShortOutput $initial.StatusShort)) {
    Write-Host "Worktree is not clean:`n$($initial.StatusShort)"
    Write-Classification 'worktree_not_clean'
    exit 1
}

# Session directory outside the repository ---------------------------------
$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$sessionDir = Join-Path $SessionRoot $timestamp
New-Item -ItemType Directory -Path $sessionDir -Force | Out-Null
@{
    hostname = $env:COMPUTERNAME
    worktree = $worktreePath
    branch = $initial.Branch
    initialHead = $initial.Head
    approvedTestCommand = $ApprovedTestCommand
    maxTurns = $MaxTurns
    maxTestInvocations = $MaxTestInvocations
    contextSize = $ContextSize
    startedAt = (Get-Date).ToString('o')
} | ConvertTo-Json | Set-Content -Path (Join-Path $sessionDir 'session-config.json') -Encoding UTF8

$startedTasks = New-Object System.Collections.Generic.List[object]

try {
    # 8-9. llama-server: reuse if already healthy AND already running with
    # this session's requested context size, else start fresh. Reusing a
    # process silently started with a *different* context size than what
    # this session asked for would mean the session never actually got the
    # ContextSize it requested and had no way to know -- fail closed instead.
    $llamaHealthy = Wait-B70Health -Url 'http://127.0.0.1:8132/health' -TimeoutSeconds 3
    $llamaStartedByUs = $false
    if ($llamaHealthy) {
        $actualContextSize = Get-B70LlamaServerContextSize
        if ($actualContextSize -ne $ContextSize) {
            Write-Host "llama-server is already running with ctx-size=$actualContextSize, but this session requested -ContextSize $ContextSize."
            Write-Classification 'context_size_mismatch_llama_server'
            exit 1
        }
    }
    if (-not $llamaHealthy) {
        $llamaCmd = Join-Path $sessionDir 'launch-qwen.cmd'
        $llamaServerCommandLine = ConvertTo-B70LlamaServerCommandLine -ModelPath $ModelPath -Alias $LlamaAlias -ContextSize $ContextSize
        @"
@echo off
setlocal
cd /d "$LlamaServerDir"
set "PATH=$LlamaServerDir;%PATH%"
set "ZES_ENABLE_SYSMAN=1"
$llamaServerCommandLine 1>>"$sessionDir\qwen-server.stdout.log" 2>>"$sessionDir\qwen-server.stderr.log"
"@ | Set-Content -Path $llamaCmd -Encoding ASCII
        $launched = New-B70ScheduledTaskLauncher -TaskName "b70agent_qwen_$timestamp" -CommandPath $llamaCmd -ProcessImageName 'llama-server.exe' -WaitSeconds 20
        if (-not $launched.Started) {
            Write-Classification 'service_start_failed_llama_server'
            exit 1
        }
        $startedTasks.Add(@{ Name = "b70agent_qwen_$timestamp"; ProcessId = $launched.ProcessId; Service = 'llama-server'; ExpectedProcessName = 'llama-server'; PidFile = $null })
        $llamaStartedByUs = $true
        if (-not (Wait-B70Health -Url 'http://127.0.0.1:8132/health' -TimeoutSeconds 90)) {
            Write-Classification 'service_health_failed_llama_server'
            exit 1
        }
    }

    # ai-gateway and ACGW are always started fresh, scoped to this exact
    # session (worktree cwd + approved test command). If the ports are
    # already occupied, fail closed rather than silently reusing a
    # differently-configured process from another session.
    if (Wait-B70Health -Url 'http://127.0.0.1:8111/health' -TimeoutSeconds 2) {
        Write-Classification 'port_conflict_ai_gateway'
        exit 1
    }
    if (Wait-B70Health -Url 'http://127.0.0.1:8131/health' -TimeoutSeconds 2) {
        Write-Classification 'port_conflict_acgw'
        exit 1
    }

    $aiGatewayCmd = Join-Path $sessionDir 'launch-ai-gateway.cmd'
    $aiGatewayPidFile = Join-Path $sessionDir 'ai-gateway.pid'
    $aiGatewayStdout = Join-Path $sessionDir 'ai-gateway.stdout.log'
    $aiGatewayStderr = Join-Path $sessionDir 'ai-gateway.stderr.log'
    $toolsEnabledLine = 'set "SCOUT_ENABLE_REAL_CODING_TOOLS_LLAMA=1"'
    $approvedCommandLine = ''
    if (-not [string]::IsNullOrWhiteSpace($ApprovedTestCommand)) {
        $escaped = $ApprovedTestCommand -replace '"', '""'
        $approvedCommandLine = "set `"SCOUT_CODING_APPROVED_TEST_COMMAND=$escaped`""
    }
    # The service is started via PowerShell's Start-Process (not a direct
    # cmd.exe invocation) so this wrapper can capture the *real* uvicorn
    # worker PID and hand it off through a session-scoped file immediately —
    # deterministic, unlike matching 'python.exe' by name/recency, which is
    # ambiguous on this host (see New-B70ScheduledTaskLauncher). Wait-Process
    # keeps this Scheduled Task's own process alive for the service's
    # lifetime, preserving the original job-object-survival behavior.
    @"
@echo off
setlocal
cd /d "$worktreePath\services\ai-gateway"
set "SCOUT_PROVIDER=mock"
set "SCOUT_CODING_BACKEND=llama_server"
set "SCOUT_CODING_LLAMA_BASE_URL=http://127.0.0.1:8132"
set "SCOUT_CODING_LLAMA_MODEL=$LlamaAlias"
set "SCOUT_CODING_LLAMA_TIMEOUT_SECONDS=180"
set "SCOUT_CODING_LLAMA_CTX_SIZE=$ContextSize"
$toolsEnabledLine
set "SCOUT_CODING_MAX_TOOL_TURNS=$MaxTurns"
set "SCOUT_CODING_MAX_TEST_INVOCATIONS=$MaxTestInvocations"
set "SCOUT_CODING_WORKTREE_ROOT=$worktreePath"
set "SCOUT_CODING_WRITE_EVIDENCE_LOG=$sessionDir\write-evidence.log"
$approvedCommandLine
powershell -NoProfile -ExecutionPolicy Bypass -Command "`$p = Start-Process -FilePath '$CanonicalVenvPython' -ArgumentList @('-m','uvicorn','app.main:app','--host','127.0.0.1','--port','8111','--log-level','info') -WorkingDirectory '$worktreePath\services\ai-gateway' -RedirectStandardOutput '$aiGatewayStdout' -RedirectStandardError '$aiGatewayStderr' -PassThru -WindowStyle Hidden; Set-Content -LiteralPath '$aiGatewayPidFile' -Value `$p.Id -Encoding ascii -NoNewline; Wait-Process -Id `$p.Id"
"@ | Set-Content -Path $aiGatewayCmd -Encoding ASCII
    $aiLaunch = New-B70ScheduledTaskLauncher -TaskName "b70agent_aigw_$timestamp" -CommandPath $aiGatewayCmd -PidFilePath $aiGatewayPidFile -WaitSeconds 15
    if (-not $aiLaunch.Started) {
        Write-Classification 'service_start_failed_ai_gateway'
        exit 1
    }
    $startedTasks.Add(@{ Name = "b70agent_aigw_$timestamp"; ProcessId = $aiLaunch.ProcessId; Service = 'ai-gateway'; ExpectedProcessName = 'python'; PidFile = $aiGatewayPidFile })
    if (-not (Wait-B70Health -Url 'http://127.0.0.1:8111/health' -TimeoutSeconds 30)) {
        Write-Classification 'service_health_failed_ai_gateway'
        exit 1
    }

    $acgwCmd = Join-Path $sessionDir 'launch-acgw.cmd'
    $acgwPidFile = Join-Path $sessionDir 'acgw.pid'
    $acgwStdout = Join-Path $sessionDir 'acgw.stdout.log'
    $acgwStderr = Join-Path $sessionDir 'acgw.stderr.log'
    $streamToolsLine = if ([string]::IsNullOrWhiteSpace($ApprovedTestCommand)) { '' } else { 'set "ACGW_ENABLE_LOCAL_CODING_STREAM_TOOLS=1"' }
    # See the ai-gateway block above for why this uses Start-Process + a
    # PID-file handoff instead of a direct cmd.exe invocation.
    @"
@echo off
setlocal
cd /d "$worktreePath\services\anthropic-compat-gateway"
set "ACGW_PROVIDER=local_coding"
set "ACGW_ENABLE_LOCAL_CODING=1"
$streamToolsLine
set "ACGW_LOCAL_CODING_BASE_URL=http://127.0.0.1:8111"
set "ACGW_AUTH_TOKEN=b70-agent-session-$timestamp"
set "ACGW_ENABLE_REAL=0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "`$p = Start-Process -FilePath '$CanonicalVenvPython' -ArgumentList @('-m','uvicorn','app.main:app','--host','127.0.0.1','--port','8131','--log-level','info') -WorkingDirectory '$worktreePath\services\anthropic-compat-gateway' -RedirectStandardOutput '$acgwStdout' -RedirectStandardError '$acgwStderr' -PassThru -WindowStyle Hidden; Set-Content -LiteralPath '$acgwPidFile' -Value `$p.Id -Encoding ascii -NoNewline; Wait-Process -Id `$p.Id"
"@ | Set-Content -Path $acgwCmd -Encoding ASCII
    $acgwLaunch = New-B70ScheduledTaskLauncher -TaskName "b70agent_acgw_$timestamp" -CommandPath $acgwCmd -PidFilePath $acgwPidFile -WaitSeconds 15
    if (-not $acgwLaunch.Started) {
        Write-Classification 'service_start_failed_acgw'
        exit 1
    }
    $startedTasks.Add(@{ Name = "b70agent_acgw_$timestamp"; ProcessId = $acgwLaunch.ProcessId; Service = 'acgw'; ExpectedProcessName = 'python'; PidFile = $acgwPidFile })
    if (-not (Wait-B70Health -Url 'http://127.0.0.1:8131/health' -TimeoutSeconds 30)) {
        Write-Classification 'service_health_failed_acgw'
        exit 1
    }

    # 11-14. Configure and launch Claude Code ------------------------------
    $env:ANTHROPIC_BASE_URL = 'http://127.0.0.1:8131'
    $env:ANTHROPIC_API_KEY = "b70-agent-session-$timestamp"
    $env:ANTHROPIC_AUTH_TOKEN = "b70-agent-session-$timestamp"
    $env:ANTHROPIC_MODEL = 'local-qwen-coding'
    $env:CLAUDE_CODE_MAX_OUTPUT_TOKENS = '2048'
    $env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'

    # Claude Code's own client-side scope must match the command TEXT it
    # will actually receive from the gateway (the shell-transport-wrapped
    # form), not the bare approved command -- otherwise its own permission
    # layer denies every correctly-injected call before it reaches a shell.
    $allowedToolsCommand = if ([string]::IsNullOrWhiteSpace($ApprovedTestCommand)) {
        $ApprovedTestCommand
    } else {
        ConvertTo-B70ShellTransportCommand -ApprovedTestCommand $ApprovedTestCommand
    }
    $allowedTools = ConvertTo-B70AllowedToolsArgument -ApprovedTestCommand $allowedToolsCommand
    # --bare avoids Claude Code's normal session/context framework messages,
    # which the local coding lane's strict Anthropic wire validation
    # (user/assistant roles only) rejects. See ConvertTo-B70ClaudeCodeArguments
    # for why interactive and print-mode flags must never be merged: several
    # flags used below (--no-session-persistence, --output-format, --verbose)
    # are print-mode-only and fail Claude Code's own startup validation
    # ("... can only be used with --print mode.") when passed interactively.
    $claudeArgs = ConvertTo-B70ClaudeCodeArguments -Model 'local-qwen-coding' -AllowedTools $allowedTools `
        -PermissionMode 'dontAsk' -Prompt $Prompt
    Push-Location $worktreePath
    try {
        if ($Prompt) {
            $transcriptPath = Join-Path $sessionDir 'session.stream.jsonl'
            & npx.cmd --yes @anthropic-ai/claude-code @claudeArgs 2>"$sessionDir\session.stderr.log" |
                Tee-Object -FilePath $transcriptPath | Out-Null
            $claudeExit = $LASTEXITCODE
        } else {
            & npx.cmd --yes @anthropic-ai/claude-code @claudeArgs
            $claudeExit = $LASTEXITCODE
            # Interactive sessions write their own transcript under
            # ~/.claude/projects/; point at the newest one for this worktree.
            $encodedProject = $worktreePath -replace '[:\\]', '-'
            $autoLog = Get-ChildItem "$env:USERPROFILE\.claude\projects\*$encodedProject*" -Filter '*.jsonl' -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTime -Descending | Select-Object -First 1
            if ($autoLog) {
                Copy-Item -LiteralPath $autoLog.FullName -Destination (Join-Path $sessionDir 'session.stream.jsonl')
            }
        }
    } finally {
        Pop-Location
    }

    # 15-16. Record final state ---------------------------------------------
    $final = Get-B70GitState -WorktreePath $worktreePath
    git -C $worktreePath diff | Set-Content -Path (Join-Path $sessionDir 'session.diff') -Encoding UTF8
    @{
        finalHead = $final.Head
        finalStatus = $final.StatusShort
        claudeExitCode = $claudeExit
        completedAt = (Get-Date).ToString('o')
    } | ConvertTo-Json | Set-Content -Path (Join-Path $sessionDir 'session-result.json') -Encoding UTF8

    Write-Host "Session evidence: $sessionDir"
    Write-Host "Diff: $(Join-Path $sessionDir 'session.diff')"

    if ($claudeExit -eq 0) {
        Write-Classification 'session_completed'
    } else {
        Write-Classification 'session_claude_code_nonzero_exit'
    }
} finally {
    # 17. Cleanup: stop only what this launcher started ----------------------
    foreach ($task in $startedTasks) {
        Remove-B70ScheduledTaskLauncher -TaskName $task.Name -ProcessId $task.ProcessId `
            -ExpectedProcessName $task.ExpectedProcessName -PidFilePath $task.PidFile
    }
    @{
        servicesStartedByThisSession = $startedTasks
        llamaServerReused = -not $llamaStartedByUs
    } | ConvertTo-Json | Set-Content -Path (Join-Path $sessionDir 'cleanup.json') -Encoding UTF8
}
