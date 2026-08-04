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
    It 'offers only Read,Edit when no test command is configured' {
        ConvertTo-B70AllowedToolsArgument -ApprovedTestCommand $null | Should Be 'Read,Edit'
    }
    It 'scopes Bash to the exact approved command when one is configured' {
        $result = ConvertTo-B70AllowedToolsArgument -ApprovedTestCommand 'python -m pytest tests/test_x.py -q'
        $result | Should Be 'Read,Edit,Bash(python -m pytest tests/test_x.py -q)'
    }
    It 'treats an empty string the same as no command' {
        ConvertTo-B70AllowedToolsArgument -ApprovedTestCommand '' | Should Be 'Read,Edit'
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

        Remove-B70ScheduledTaskLauncher -TaskName 'b70agent_only_this_one' -ProcessId 9999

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
