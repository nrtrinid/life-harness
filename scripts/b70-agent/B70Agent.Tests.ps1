$moduleRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Import-Module (Join-Path $moduleRoot 'B70Agent.psm1') -Force

Describe 'Test-B70Hostname' {
    It 'accepts the required B70 hostname' {
        Test-B70Hostname -ActualHostname 'DESKTOP-3DQ17ED' | Should Be $true
    }
    It 'rejects any other hostname' {
        Test-B70Hostname -ActualHostname 'SOME-LAPTOP' | Should Be $false
    }
}

Describe 'Resolve-B70ApprovedWorktree' {
    $approvedRoot = 'C:\Users\nicki\Projects\life-harness-worktrees'

    It 'rejects a nonexistent path' {
        $result = Resolve-B70ApprovedWorktree `
            -CandidatePath 'C:\nope' `
            -ResolvedPath 'C:\nope' `
            -PathExists $false `
            -ApprovedRoot $approvedRoot
        $result.Ok | Should Be $false
        $result.Reason | Should Be 'worktree_path_does_not_exist'
    }

    It 'rejects a path with no git-dir (not a git repository at all)' {
        $result = Resolve-B70ApprovedWorktree `
            -CandidatePath "$approvedRoot\plain-folder" `
            -ResolvedPath "$approvedRoot\plain-folder" `
            -PathExists $true `
            -GitDir $null `
            -GitCommonDir $null `
            -ApprovedRoot $approvedRoot
        $result.Ok | Should Be $false
        $result.Reason | Should Be 'not_a_git_worktree'
    }

    It 'rejects the canonical checkout by exact path' {
        $result = Resolve-B70ApprovedWorktree `
            -CandidatePath 'C:\Users\nicki\Projects\life-harness' `
            -ResolvedPath 'C:\Users\nicki\Projects\life-harness' `
            -PathExists $true `
            -GitDir 'C:\Users\nicki\Projects\life-harness\.git' `
            -GitCommonDir 'C:\Users\nicki\Projects\life-harness\.git' `
            -ApprovedRoot $approvedRoot
        $result.Ok | Should Be $false
        $result.Reason | Should Be 'canonical_checkout_rejected'
    }

    It 'rejects any main checkout (git-dir equals git-common-dir) even outside the canonical path' {
        # A structural check, not just a hardcoded path comparison: any
        # non-linked-worktree main checkout is rejected the same way.
        $result = Resolve-B70ApprovedWorktree `
            -CandidatePath "$approvedRoot\some-other-main-checkout" `
            -ResolvedPath "$approvedRoot\some-other-main-checkout" `
            -PathExists $true `
            -GitDir "$approvedRoot\some-other-main-checkout\.git" `
            -GitCommonDir "$approvedRoot\some-other-main-checkout\.git" `
            -ApprovedRoot $approvedRoot
        $result.Ok | Should Be $false
        $result.Reason | Should Be 'not_a_linked_worktree'
    }

    It 'rejects a path outside the approved worktree root by default' {
        $result = Resolve-B70ApprovedWorktree `
            -CandidatePath 'C:\Users\nicki\Desktop\my-task' `
            -ResolvedPath 'C:\Users\nicki\Desktop\my-task' `
            -PathExists $true `
            -GitDir 'C:\Users\nicki\Projects\life-harness\.git\worktrees\my-task' `
            -GitCommonDir 'C:\Users\nicki\Projects\life-harness\.git' `
            -ApprovedRoot $approvedRoot
        $result.Ok | Should Be $false
        $result.Reason | Should Be 'outside_approved_worktree_root'
    }

    It 'allows a path outside the root when explicitly overridden' {
        $result = Resolve-B70ApprovedWorktree `
            -CandidatePath 'C:\Users\nicki\Desktop\my-task' `
            -ResolvedPath 'C:\Users\nicki\Desktop\my-task' `
            -PathExists $true `
            -GitDir 'C:\Users\nicki\Projects\life-harness\.git\worktrees\my-task' `
            -GitCommonDir 'C:\Users\nicki\Projects\life-harness\.git' `
            -ApprovedRoot $approvedRoot `
            -AllowOutsideApprovedRoot
        $result.Ok | Should Be $true
    }

    It 'accepts a genuine linked worktree inside the approved root' {
        $result = Resolve-B70ApprovedWorktree `
            -CandidatePath "$approvedRoot\my-task" `
            -ResolvedPath "$approvedRoot\my-task" `
            -PathExists $true `
            -GitDir 'C:\Users\nicki\Projects\life-harness\.git\worktrees\my-task' `
            -GitCommonDir 'C:\Users\nicki\Projects\life-harness\.git' `
            -ApprovedRoot $approvedRoot
        $result.Ok | Should Be $true
        $result.Reason | Should Be 'ok'
    }

    It 'is not fooled by a sibling directory whose name is a prefix of the approved root leaf' {
        # e.g. "...worktrees-evil" must not pass a naive StartsWith($root) check
        $result = Resolve-B70ApprovedWorktree `
            -CandidatePath 'C:\Users\nicki\Projects\life-harness-worktrees-evil\x' `
            -ResolvedPath 'C:\Users\nicki\Projects\life-harness-worktrees-evil\x' `
            -PathExists $true `
            -GitDir 'C:\Users\nicki\Projects\life-harness\.git\worktrees\x' `
            -GitCommonDir 'C:\Users\nicki\Projects\life-harness\.git' `
            -ApprovedRoot $approvedRoot
        $result.Ok | Should Be $false
        $result.Reason | Should Be 'outside_approved_worktree_root'
    }
}

Describe 'Test-B70CleanWorktree' {
    It 'treats empty status as clean' {
        Test-B70CleanWorktree -GitStatusShortOutput '' | Should Be $true
    }
    It 'treats whitespace-only status as clean' {
        Test-B70CleanWorktree -GitStatusShortOutput "`n  `n" | Should Be $true
    }
    It 'treats any modified-file line as not clean' {
        Test-B70CleanWorktree -GitStatusShortOutput ' M services/ai-gateway/app/config.py' | Should Be $false
    }
}

Describe 'ConvertTo-B70AllowedToolsArgument' {
    It 'offers Read,Edit,Write when no test command is configured' {
        ConvertTo-B70AllowedToolsArgument -ApprovedTestCommand $null | Should Be 'Read,Edit,Write'
    }
    It 'scopes Bash to the exact approved command when one is configured' {
        $result = ConvertTo-B70AllowedToolsArgument -ApprovedTestCommand 'python -m pytest tests/test_x.py -q'
        $result | Should Be 'Read,Edit,Write,Bash(python -m pytest tests/test_x.py -q)'
    }
    It 'treats an empty string the same as no command' {
        ConvertTo-B70AllowedToolsArgument -ApprovedTestCommand '' | Should Be 'Read,Edit,Write'
    }
}

Describe 'ConvertTo-B70ClaudeCodeArguments' {
    # Regression: a live run failed startup with "--no-session-persistence
    # can only be used with --print mode." because the interactive branch
    # unconditionally included print-only flags.
    #
    # NOTE: Pester 3.4's `Should Contain` unrolls a piped array one element
    # at a time and treats each element as a *file path* to inspect (see
    # Functions\Assertions\Contain.ps1) -- it is not an array-membership
    # check here. Use PowerShell's own -contains operator against the whole
    # array instead, asserted with `Should Be`.
    It 'omits --no-session-persistence in interactive mode (no Prompt)' {
        $result = ConvertTo-B70ClaudeCodeArguments -Model 'local-qwen-coding' -AllowedTools 'Read,Edit' -PermissionMode 'dontAsk'
        ($result -contains '--no-session-persistence') | Should Be $false
    }

    It 'omits --print / -p in interactive mode (no Prompt)' {
        $result = ConvertTo-B70ClaudeCodeArguments -Model 'local-qwen-coding' -AllowedTools 'Read,Edit' -PermissionMode 'dontAsk'
        ($result -contains '-p') | Should Be $false
        ($result -contains '--print') | Should Be $false
    }

    It 'interactive mode still carries --bare, --model, --allowedTools, and --permission-mode' {
        $result = ConvertTo-B70ClaudeCodeArguments -Model 'local-qwen-coding' -AllowedTools 'Read,Edit' -PermissionMode 'dontAsk'
        $result | Should Be @('--bare', '--model', 'local-qwen-coding', '--allowedTools', 'Read,Edit', '--permission-mode', 'dontAsk')
    }

    It 'print mode (Prompt supplied) retains -p and --no-session-persistence' {
        $result = ConvertTo-B70ClaudeCodeArguments -Model 'local-qwen-coding' -AllowedTools 'Read,Edit' -PermissionMode 'dontAsk' -Prompt 'Fix the bug in x.py.'
        ($result -contains '-p') | Should Be $true
        ($result -contains '--no-session-persistence') | Should Be $true
    }

    It 'print mode retains --output-format stream-json and --verbose, with the prompt text last' {
        $result = ConvertTo-B70ClaudeCodeArguments -Model 'local-qwen-coding' -AllowedTools 'Read,Edit' -PermissionMode 'dontAsk' -Prompt 'Fix the bug in x.py.'
        $result | Should Be @('--bare', '--model', 'local-qwen-coding', '--allowedTools', 'Read,Edit', '--permission-mode', 'dontAsk', '-p', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', 'Fix the bug in x.py.')
    }

    It 'an empty-string Prompt is treated the same as no Prompt (interactive)' {
        $result = ConvertTo-B70ClaudeCodeArguments -Model 'local-qwen-coding' -AllowedTools 'Read,Edit' -PermissionMode 'dontAsk' -Prompt ''
        ($result -contains '--no-session-persistence') | Should Be $false
        ($result -contains '-p') | Should Be $false
    }
}

Describe 'ConvertTo-B70LlamaServerCommandLine' {
    It 'passes the default 8192 context size exactly' {
        $result = ConvertTo-B70LlamaServerCommandLine -ModelPath 'C:\Models\model.gguf' -Alias 'local-qwen3-coder-b10235' -ContextSize 8192
        $result | Should Match '--ctx-size 8192( |$)'
    }

    It 'passes an explicit 16384 context size exactly, not 8192' {
        $result = ConvertTo-B70LlamaServerCommandLine -ModelPath 'C:\Models\model.gguf' -Alias 'local-qwen3-coder-b10235' -ContextSize 16384
        $result | Should Match '--ctx-size 16384( |$)'
        $result | Should Not Match '--ctx-size 8192'
    }

    It 'passes an explicit 32768 context size exactly' {
        $result = ConvertTo-B70LlamaServerCommandLine -ModelPath 'C:\Models\model.gguf' -Alias 'local-qwen3-coder-b10235' -ContextSize 32768
        $result | Should Match '--ctx-size 32768( |$)'
    }

    It 'passes an explicit 65536 context size exactly' {
        $result = ConvertTo-B70LlamaServerCommandLine -ModelPath 'C:\Models\model.gguf' -Alias 'local-qwen3-coder-b10235' -ContextSize 65536
        $result | Should Match '--ctx-size 65536( |$)'
    }

    It 'quotes only the model path (unchanged from the prior hardcoded invocation)' {
        $result = ConvertTo-B70LlamaServerCommandLine -ModelPath 'C:\Models\has space\model.gguf' -Alias 'my-alias' -ContextSize 8192
        $result | Should Be 'llama-server.exe -m "C:\Models\has space\model.gguf" --alias my-alias --host 127.0.0.1 --port 8132 --ctx-size 8192 --batch-size 2048 --ubatch-size 512 --n-gpu-layers 99 --parallel 1 --slots --metrics -lv 4'
    }

    It 'never changes batch-size, ubatch-size, n-gpu-layers, or parallel across context sizes' {
        $small = ConvertTo-B70LlamaServerCommandLine -ModelPath 'C:\m.gguf' -Alias 'a' -ContextSize 8192
        $large = ConvertTo-B70LlamaServerCommandLine -ModelPath 'C:\m.gguf' -Alias 'a' -ContextSize 65536
        foreach ($fixedFlag in @('--batch-size 2048', '--ubatch-size 512', '--n-gpu-layers 99', '--parallel 1')) {
            $small | Should Match ([regex]::Escape($fixedFlag))
            $large | Should Match ([regex]::Escape($fixedFlag))
        }
    }
}

Describe 'Get-B70LlamaServerContextSize' {
    It 'returns the reported n_ctx from a healthy /slots response' {
        # [pscustomobject], not a plain hashtable: Invoke-RestMethod deserializes
        # JSON into PSCustomObject, whose keys are real PSObject properties --
        # a hashtable's keys are not, so a hashtable mock here would not
        # exercise the same PSObject.Properties.Name check the real path does.
        $prober = { param($u) @([pscustomobject]@{ id = 0; n_ctx = 16384; speculative = $false; is_processing = $false }) }
        Get-B70LlamaServerContextSize -Url 'http://127.0.0.1:8132/slots' -Prober $prober | Should Be 16384
    }

    It 'returns $null when the probe throws (server unreachable or errored)' {
        $prober = { param($u) throw 'connection refused' }
        Get-B70LlamaServerContextSize -Url 'http://127.0.0.1:8132/slots' -Prober $prober | Should Be $null
    }

    It 'returns $null when the response has no slots' {
        $prober = { param($u) @() }
        Get-B70LlamaServerContextSize -Url 'http://127.0.0.1:8132/slots' -Prober $prober | Should Be $null
    }

    It 'returns $null when the first slot has no n_ctx field' {
        $prober = { param($u) @([pscustomobject]@{ id = 0; speculative = $false }) }
        Get-B70LlamaServerContextSize -Url 'http://127.0.0.1:8132/slots' -Prober $prober | Should Be $null
    }
}

Describe 'ConvertTo-B70ShellTransportCommand mirrors the Python-side wrapper exactly' {
    It 'wraps a Windows backslash path unchanged inside cmd.exe //c' {
        $command = 'C:\Users\nicki\Projects\life-harness\services\ai-gateway\.venv\Scripts\python.exe -m pytest services/ai-gateway/tests/test_dogfood_math.py -q'
        $result = ConvertTo-B70ShellTransportCommand -ApprovedTestCommand $command
        $result | Should Be "cmd.exe //c '$command'"
    }
    It 'escapes an embedded single quote with the standard POSIX idiom' {
        $result = ConvertTo-B70ShellTransportCommand -ApprovedTestCommand "echo it's a test"
        $result | Should Be "cmd.exe //c 'echo it'\''s a test'"
    }
    It 'the --allowedTools scope built from the wrapped command matches what the gateway actually injects' {
        # This is the exact regression a live qualification found: the
        # client-side --allowedTools scope must describe the same command
        # text Claude Code will actually receive, or its own permission
        # layer denies every correctly-injected approved-test call.
        $command = 'python -m pytest services/ai-gateway/tests/test_specific_file.py -q'
        $wrapped = ConvertTo-B70ShellTransportCommand -ApprovedTestCommand $command
        $result = ConvertTo-B70AllowedToolsArgument -ApprovedTestCommand $wrapped
        $result | Should Be "Read,Edit,Write,Bash(cmd.exe //c '$command')"
    }
}

Describe 'New-B70ScheduledTaskLauncher and Remove-B70ScheduledTaskLauncher process/task ownership' {
    It 'creates and runs exactly the named task, and reports the newest matching process' {
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Get-CimInstance {
            [pscustomobject]@{ ProcessId = 4242; CreationDate = (Get-Date) }
        } -ModuleName B70Agent

        $result = New-B70ScheduledTaskLauncher -TaskName 'b70agent_test_1' -CommandPath 'C:\x\launch.cmd' -ProcessImageName 'python.exe' -WaitSeconds 2

        $result.Started | Should Be $true
        $result.ProcessId | Should Be 4242
        Assert-MockCalled Invoke-B70Schtasks -ModuleName B70Agent -Scope It -ParameterFilter { $Arguments -contains '/create' } -Times 1
        Assert-MockCalled Invoke-B70Schtasks -ModuleName B70Agent -Scope It -ParameterFilter { $Arguments -contains '/run' } -Times 1
    }

    It 'reports not-started when no matching process ever appears' {
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Get-CimInstance { $null } -ModuleName B70Agent
        Mock Start-Sleep {} -ModuleName B70Agent

        $result = New-B70ScheduledTaskLauncher -TaskName 'b70agent_test_2' -CommandPath 'C:\x\launch.cmd' -ProcessImageName 'python.exe' -WaitSeconds 1
        $result.Started | Should Be $false
        $result.ProcessId | Should Be $null
    }

    It 'stops only the exact PID and task name it was given, nothing else' {
        Mock Invoke-B70Taskkill {} -ModuleName B70Agent
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Get-Process { [pscustomobject]@{ Id = 9999; ProcessName = 'python' } } -ModuleName B70Agent

        Remove-B70ScheduledTaskLauncher -TaskName 'b70agent_only_this_one' -ProcessId 9999 -ExpectedProcessName 'python'

        Assert-MockCalled Invoke-B70Taskkill -ModuleName B70Agent -Scope It -ParameterFilter {
            ($Arguments -join ' ') -match '9999'
        } -Times 1
        Assert-MockCalled Invoke-B70Schtasks -ModuleName B70Agent -Scope It -ParameterFilter {
            ($Arguments -join ' ') -match 'b70agent_only_this_one'
        } -Times 1
        # Never called with any other PID/task in this scenario.
        Assert-MockCalled Invoke-B70Taskkill -ModuleName B70Agent -Scope It -Times 1
        Assert-MockCalled Invoke-B70Schtasks -ModuleName B70Agent -Scope It -Times 1
    }

    It 'does not attempt to kill a process when no PID was recorded (never started)' {
        Mock Invoke-B70Taskkill {} -ModuleName B70Agent
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent

        Remove-B70ScheduledTaskLauncher -TaskName 'b70agent_never_started' -ProcessId 0

        Assert-MockCalled Invoke-B70Taskkill -ModuleName B70Agent -Scope It -Times 0
        Assert-MockCalled Invoke-B70Schtasks -ModuleName B70Agent -Scope It -Times 1
    }

    It 'does not kill a PID that no longer identifies any live process (stale or reused)' {
        # Guards the exact defect a live qualification found: a recorded PID
        # (from CIM image-name matching) that no longer belongs to the
        # intended service must never be blindly killed.
        Mock Invoke-B70Taskkill {} -ModuleName B70Agent
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Get-Process { $null } -ModuleName B70Agent

        Remove-B70ScheduledTaskLauncher -TaskName 'b70agent_stale' -ProcessId 12345 -ExpectedProcessName 'python'

        Assert-MockCalled Invoke-B70Taskkill -ModuleName B70Agent -Scope It -Times 0
        # The scheduled task registration is still removed regardless.
        Assert-MockCalled Invoke-B70Schtasks -ModuleName B70Agent -Scope It -Times 1
    }

    It 'does not kill a live process whose name does not match ExpectedProcessName (PID reused by something unrelated)' {
        Mock Invoke-B70Taskkill {} -ModuleName B70Agent
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Get-Process { [pscustomobject]@{ Id = 12345; ProcessName = 'notepad' } } -ModuleName B70Agent

        Remove-B70ScheduledTaskLauncher -TaskName 'b70agent_reused' -ProcessId 12345 -ExpectedProcessName 'python'

        Assert-MockCalled Invoke-B70Taskkill -ModuleName B70Agent -Scope It -Times 0
    }

    It 'kills without an ownership check when no ExpectedProcessName is supplied (backward-compatible default)' {
        Mock Invoke-B70Taskkill {} -ModuleName B70Agent
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Get-Process { [pscustomobject]@{ Id = 4242; ProcessName = 'llama-server' } } -ModuleName B70Agent

        Remove-B70ScheduledTaskLauncher -TaskName 'b70agent_no_expected_name' -ProcessId 4242

        Assert-MockCalled Invoke-B70Taskkill -ModuleName B70Agent -Scope It -Times 1
    }

    It 'removes the session PID handoff file during cleanup' {
        Mock Invoke-B70Taskkill {} -ModuleName B70Agent
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Get-Process { [pscustomobject]@{ Id = 5555; ProcessName = 'python' } } -ModuleName B70Agent
        $pidFile = Join-Path $env:TEMP ("b70agent-cleanup-pidfile-" + [guid]::NewGuid().ToString('N') + '.pid')
        '5555' | Set-Content -LiteralPath $pidFile -Encoding ascii -NoNewline

        Remove-B70ScheduledTaskLauncher -TaskName 'b70agent_cleanup' -ProcessId 5555 -ExpectedProcessName 'python' -PidFilePath $pidFile

        Test-Path -LiteralPath $pidFile | Should Be $false
    }

    It 'removing the PID handoff file does not depend on the process still being alive' {
        Mock Invoke-B70Taskkill {} -ModuleName B70Agent
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Get-Process { $null } -ModuleName B70Agent
        $pidFile = Join-Path $env:TEMP ("b70agent-cleanup-pidfile-gone-" + [guid]::NewGuid().ToString('N') + '.pid')
        '5555' | Set-Content -LiteralPath $pidFile -Encoding ascii -NoNewline

        Remove-B70ScheduledTaskLauncher -TaskName 'b70agent_cleanup_gone' -ProcessId 5555 -ExpectedProcessName 'python' -PidFilePath $pidFile

        Test-Path -LiteralPath $pidFile | Should Be $false
    }
}

Describe 'New-B70ScheduledTaskLauncher PID handoff file (deterministic child-PID capture)' {
    It 'reads the real service PID from a session-owned handoff file, not image-name matching' {
        # Simulates the real flow: the generated wrapper (invoked by
        # schtasks /run) is what writes the PID file, *after* launch --
        # never pre-seeded, since New-B70ScheduledTaskLauncher deliberately
        # clears any pre-existing file first (see the "stale pre-existing
        # PID file" test below).
        $global:pidHandoffFixturePath = Join-Path $env:TEMP ("b70agent-pidfile-" + [guid]::NewGuid().ToString('N') + '.pid')
        if (Test-Path -LiteralPath $global:pidHandoffFixturePath) { Remove-Item -LiteralPath $global:pidHandoffFixturePath -Force }
        Mock Invoke-B70Schtasks {
            param($Arguments)
            if ($Arguments -contains '/run') {
                '54321' | Set-Content -LiteralPath $global:pidHandoffFixturePath -Encoding ascii -NoNewline
            }
        } -ModuleName B70Agent
        Mock Get-Process { [pscustomobject]@{ Id = 54321; ProcessName = 'python' } } -ModuleName B70Agent
        try {
            $result = New-B70ScheduledTaskLauncher -TaskName 'b70agent_test_pidfile' -CommandPath 'C:\x\launch.cmd' -PidFilePath $global:pidHandoffFixturePath -WaitSeconds 2
            $result.Started | Should Be $true
            $result.ProcessId | Should Be 54321
        } finally {
            Remove-Item -LiteralPath $global:pidHandoffFixturePath -Force -ErrorAction SilentlyContinue
        }
    }

    It 'clears any stale pre-existing PID file before starting a new session' {
        # A leftover file from an earlier, unrelated session must never be
        # trusted for this one -- this is what "session-bound" means.
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Start-Sleep {} -ModuleName B70Agent
        $pidFile = Join-Path $env:TEMP ("b70agent-stale-preexisting-" + [guid]::NewGuid().ToString('N') + '.pid')
        '111111' | Set-Content -LiteralPath $pidFile -Encoding ascii -NoNewline
        try {
            # Nothing rewrites the file in this scenario (schtasks is a
            # no-op mock) -- if the stale value were trusted, ProcessId
            # would come back 111111. It must not.
            $result = New-B70ScheduledTaskLauncher -TaskName 'b70agent_test_fresh' -CommandPath 'C:\x\launch.cmd' -PidFilePath $pidFile -WaitSeconds 1
            $result.Started | Should Be $false
            $result.ProcessId | Should Not Be 111111
        } finally {
            Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        }
    }

    It 'reports not-started when the PID file never appears (startup failure)' {
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Start-Sleep {} -ModuleName B70Agent
        $pidFile = Join-Path $env:TEMP ("b70agent-missing-pidfile-" + [guid]::NewGuid().ToString('N') + '.pid')
        if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force }

        $result = New-B70ScheduledTaskLauncher -TaskName 'b70agent_test_missing_pidfile' -CommandPath 'C:\x\launch.cmd' -PidFilePath $pidFile -WaitSeconds 1
        $result.Started | Should Be $false
        $result.ProcessId | Should Be $null
    }

    It 'reports not-started when the PID file contains malformed content' {
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Start-Sleep {} -ModuleName B70Agent
        $pidFile = Join-Path $env:TEMP ("b70agent-malformed-pidfile-" + [guid]::NewGuid().ToString('N') + '.pid')
        'not-a-pid' | Set-Content -LiteralPath $pidFile -Encoding ascii -NoNewline
        try {
            $result = New-B70ScheduledTaskLauncher -TaskName 'b70agent_test_malformed_pidfile' -CommandPath 'C:\x\launch.cmd' -PidFilePath $pidFile -WaitSeconds 1
            $result.Started | Should Be $false
        } finally {
            Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        }
    }

    It 'does not accept a PID-file entry whose process is not actually running' {
        Mock Invoke-B70Schtasks {} -ModuleName B70Agent
        Mock Start-Sleep {} -ModuleName B70Agent
        Mock Get-Process { $null } -ModuleName B70Agent
        $pidFile = Join-Path $env:TEMP ("b70agent-dead-pid-" + [guid]::NewGuid().ToString('N') + '.pid')
        '424242' | Set-Content -LiteralPath $pidFile -Encoding ascii -NoNewline
        try {
            $result = New-B70ScheduledTaskLauncher -TaskName 'b70agent_test_dead_pid' -CommandPath 'C:\x\launch.cmd' -PidFilePath $pidFile -WaitSeconds 1
            $result.Started | Should Be $false
        } finally {
            Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe 'Wait-B70Health' {
    It 'returns true as soon as the prober returns a truthy result' {
        $calls = 0
        $prober = { param($u) $script:calls = 1; @{ status = 'ok' } }
        Wait-B70Health -Url 'http://127.0.0.1:8111/health' -TimeoutSeconds 5 -Prober $prober | Should Be $true
    }

    It 'returns false once the timeout elapses with no healthy response' {
        $prober = { param($u) throw 'connection refused' }
        Wait-B70Health -Url 'http://127.0.0.1:8111/health' -TimeoutSeconds 1 -Prober $prober | Should Be $false
    }
}

Describe 'Get-B70GitState records real repository identity' {
    It 'reports branch line, head, and status from a real temporary git repo' {
        $temp = Join-Path $env:TEMP ("b70agent-test-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $temp | Out-Null
        try {
            git -C $temp init -q
            git -C $temp config user.email 'test@example.com'
            git -C $temp config user.name 'Test'
            'hello' | Set-Content -Path (Join-Path $temp 'a.txt')
            git -C $temp add a.txt
            git -C $temp commit -q -m 'initial'

            $state = Get-B70GitState -WorktreePath $temp
            $state.Head | Should Not BeNullOrEmpty
            $state.StatusShort | Should Be ''

            'changed' | Set-Content -Path (Join-Path $temp 'a.txt')
            $dirtyState = Get-B70GitState -WorktreePath $temp
            $dirtyState.StatusShort | Should Match 'a.txt'
        } finally {
            Remove-Item -Recurse -Force -LiteralPath $temp -ErrorAction SilentlyContinue
        }
    }
}
