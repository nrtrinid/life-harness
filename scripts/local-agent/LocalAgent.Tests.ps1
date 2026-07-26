Import-Module (Join-Path $PSScriptRoot 'LocalAgent.psm1') -Force

Describe 'local agent launcher contract' {
    It 'requires a task' {
        { Get-LocalAgentClaudeArguments -Task '   ' } | Should Throw
    }

    It 'validates the working directory before startup' {
        { Invoke-LocalAgent -WorkingDirectory (Join-Path $TestDrive 'missing') -Task 'read' } |
            Should Throw
    }

    It 'preserves quotes, apostrophes, and Windows paths with spaces as one task argument' {
        $task = 'Read "C:\Path With Spaces\it''s file.md" exactly.'
        $args = Get-LocalAgentClaudeArguments -Task $task
        $args[-1] | Should Be $task
        ($args | Where-Object { $_ -eq $task }).Count | Should Be 1
    }

    It 'uses a single-line system prompt' {
        $args = Get-LocalAgentClaudeArguments -Task 'read'
        $prompt = $args[[Array]::IndexOf($args, '--system-prompt') + 1]
        $prompt | Should Not Match "[`r`n]"
        $prompt | Should Match 'copy it verbatim'
        $prompt | Should Match 'Do not commit or push'
    }

    It 'uses the local base URL and model alias without dangerous flags' {
        (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'LocalAgent.psm1')) |
            Should Match 'http://127\.0\.0\.1:8131'
        (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'LocalAgent.psm1')) |
            Should Match "CLAUDE_CODE_MAX_OUTPUT_TOKENS = '2048'"
        $args = Get-LocalAgentClaudeArguments -Task 'read'
        ($args -contains 'local-qwen-coding') | Should Be $true
        ($args -contains '--dangerously-skip-permissions') | Should Be $false
        ($args -contains '--allow-dangerously-skip-permissions') | Should Be $false
        ($args -contains 'bypassPermissions') | Should Be $false
    }

    It 'allows only Read and Edit and explicitly forbids unsafe tools' {
        $args = Get-LocalAgentClaudeArguments -Task 'edit'
        ($args -contains 'Read,Edit') | Should Be $true
        ($args -contains 'Bash,Write,Glob,Grep,WebFetch,WebSearch') | Should Be $true
        $args -join ' ' | Should Not Match 'git commit|git push|deploy'
    }

    It 'defaults to four turns' {
        $args = Get-LocalAgentClaudeArguments -Task 'read'
        $args[[Array]::IndexOf($args, '--max-turns') + 1] | Should Be '4'
    }

    It 'read-only mode disables Edit' {
        $args = Get-LocalAgentClaudeArguments -Task 'read' -ReadOnly
        ($args -contains 'Read') | Should Be $true
        ($args -contains 'Read,Edit') | Should Be $false
    }

    It 'rejects non-loopback endpoints' {
        { Assert-LoopbackUrl -Url 'http://0.0.0.0:8111' } | Should Throw
        { Assert-LoopbackUrl -Url 'http://localhost:8111' } | Should Throw
        { Assert-LoopbackUrl -Url 'https://127.0.0.1:8111' } | Should Throw
    }

    It 'reports a missing Claude Code executable' {
        InModuleScope LocalAgent {
            Mock Get-Command { $null }
            Mock Test-Path { $false }
            { Find-ClaudeExecutable } | Should Throw
        }
    }

    It 'reports a missing model asset' {
        Mock git { @() } -ModuleName LocalAgent
        { Find-ServiceRuntime -RepositoryRoot $TestDrive `
                -ServiceRelativePath 'services\ai-gateway' `
                -RequiredAssetRelativePath 'models\qwen3-8b-int4-ov' } |
            Should Throw
    }

    It 'times out health checks deterministically' {
        InModuleScope LocalAgent {
            Mock Invoke-RestMethod { throw 'offline' }
            Mock Start-Sleep {}
            { Wait-LocalHealth -Url 'http://127.0.0.1:8111' -TimeoutSeconds 0 -Validator { $true } } |
                Should Throw
        }
    }

    It 'cleans up launcher-owned processes after child failure' {
        InModuleScope LocalAgent {
            $owned = [pscustomobject]@{ Id = 42; HasExited = $false }
            Mock Stop-Process {}
            Mock Write-Warning {}
            Add-Member -InputObject $owned -MemberType ScriptMethod -Name Refresh -Value {}
            Add-Member -InputObject $owned -MemberType ScriptMethod -Name WaitForExit -Value { param($ms) $true }
            Stop-OwnedProcess -Process $owned
            Assert-MockCalled Stop-Process -Times 1 -Exactly -ParameterFilter { $Id -eq 42 }
        }
    }

    It 'refuses occupied ports without stopping unrelated processes' {
        InModuleScope LocalAgent {
            Mock Get-PortOwner { [pscustomobject]@{ OwningProcess = 9001 } }
            Mock Get-Process { [pscustomobject]@{ ProcessName = 'unrelated' } }
            Mock Stop-Process {}
            { Assert-PortAvailable -Port 8111 } | Should Throw
            Assert-MockCalled Stop-Process -Times 0 -Exactly -ParameterFilter { $Id -eq 9001 }
        }
    }
}
