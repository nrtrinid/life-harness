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

    # C4A: bounded extended turn budget (default 4, range 1-12).
    foreach ($n in 1, 4, 5, 8, 12) {
        It "accepts MaxTurns $n and forwards the exact value to --max-turns" {
            $args = Get-LocalAgentClaudeArguments -Task 'read' -MaxTurns $n
            $args[[Array]::IndexOf($args, '--max-turns') + 1] | Should Be ([string]$n)
        }
    }

    foreach ($n in 0, -1, 13) {
        It "rejects MaxTurns $n" {
            { Get-LocalAgentClaudeArguments -Task 'read' -MaxTurns $n } | Should Throw
        }
    }

    It 'default invocation remains backward compatible with no -MaxTurns supplied' {
        $args = Get-LocalAgentClaudeArguments -Task 'read'
        $args[[Array]::IndexOf($args, '--max-turns') + 1] | Should Be '4'
        ($args -contains 'Read,Edit') | Should Be $true
    }

    It 'the PowerShell wrapper declares the same 1-12 MaxTurns range' {
        $cmd = Get-Command (Join-Path $PSScriptRoot '..\run-local-agent.ps1')
        $validateRange = $cmd.Parameters['MaxTurns'].Attributes |
            Where-Object { $_ -is [System.Management.Automation.ValidateRangeAttribute] }
        $validateRange.MinRange | Should Be 1
        $validateRange.MaxRange | Should Be 12
    }

    It 'the Invoke-LocalAgent entry point declares the same 1-12 MaxTurns range' {
        $cmd = Get-Command Invoke-LocalAgent -Module LocalAgent
        $validateRange = $cmd.Parameters['MaxTurns'].Attributes |
            Where-Object { $_ -is [System.Management.Automation.ValidateRangeAttribute] }
        $validateRange.MinRange | Should Be 1
        $validateRange.MaxRange | Should Be 12
    }

    It 'the CMD entry point forwards all arguments, including MaxTurns, to the PowerShell wrapper' {
        $cmdContent = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '..\..\local-agent.cmd')
        $cmdContent | Should Match '%\*'
        $cmdContent | Should Match 'run-local-agent\.ps1'
    }

    It 'keeps the one-tool-call-per-turn and deliberate-turn-budget instructions in the system prompt' {
        $args = Get-LocalAgentClaudeArguments -Task 'read'
        $prompt = $args[[Array]::IndexOf($args, '--system-prompt') + 1]
        $prompt | Should Not Match "[`r`n]"
        $prompt | Should Match 'Emit exactly one tool call per assistant turn'
        $prompt | Should Match 'Never batch, parallelize, or combine multiple tool calls'
        $prompt | Should Match 'Use the available turn budget deliberately'
        $prompt | Should Match 'Do not repeat an unchanged failed action'
    }

    It 'does not introduce dangerous permission flags at an extended turn budget' {
        $args = Get-LocalAgentClaudeArguments -Task 'edit' -MaxTurns 12
        ($args -contains '--dangerously-skip-permissions') | Should Be $false
        ($args -contains '--allow-dangerously-skip-permissions') | Should Be $false
        ($args -contains 'bypassPermissions') | Should Be $false
    }

    It 'still forbids Bash, Write, Glob, Grep, and web tools at an extended turn budget' {
        $args = Get-LocalAgentClaudeArguments -Task 'edit' -MaxTurns 12
        ($args -contains 'Read,Edit') | Should Be $true
        ($args -contains 'Bash,Write,Glob,Grep,WebFetch,WebSearch') | Should Be $true
        $args -join ' ' | Should Not Match 'git commit|git push|deploy'
    }

    It 'bounds the child session to a finite timeout scaled by the selected MaxTurns' {
        $psm1 = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'LocalAgent.psm1')
        $psm1 | Should Match 'ChildSecondsPerTurn'
        $psm1 | Should Match 'WaitForExit'
        $psm1 | Should Match 'exceeded the bounded child-process timeout'
    }

    It 'reads the process Handle before WaitForExit so ExitCode is reliably populated' {
        # Regression coverage: Start-Process -PassThru without -Wait, followed by a
        # manual WaitForExit(), silently returns an empty ExitCode unless .Handle is
        # touched first while the process is still running (a real .NET/PowerShell
        # process-handle-rights quirk, confirmed via direct reproduction). -Wait
        # does this internally; the manual timeout path added in this slice must do
        # it explicitly.
        $psm1 = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'LocalAgent.psm1')
        $handleLine = ($psm1 -split "`n" | Select-String -Pattern '\$claudeProcess\.Handle').LineNumber
        $waitLine = ($psm1 -split "`n" | Select-String -Pattern 'WaitForExit\(\$childTimeoutSeconds').LineNumber
        $handleLine | Should Not Be $null
        $waitLine | Should Not Be $null
        $handleLine | Should BeLessThan $waitLine
    }

    It 'cleans up launcher-owned processes even when the child fails after budget exhaustion' {
        # Invoke-LocalAgent's cleanup runs in an unconditional finally block, so
        # Stop-OwnedProcess is invoked identically whether the child failed via
        # Claude Code's own turn-exhaustion exit code or via the new bounded
        # child-process timeout added in this slice; this exercises that shared
        # cleanup path directly, as the max-turns/timeout failure itself is a
        # thrown/exit-code condition already covered by the range and timeout
        # tests above.
        InModuleScope LocalAgent {
            $owned = [pscustomobject]@{ Id = 4242; HasExited = $false }
            Mock Stop-Process {}
            Mock Write-Warning {}
            Add-Member -InputObject $owned -MemberType ScriptMethod -Name Refresh -Value {}
            Add-Member -InputObject $owned -MemberType ScriptMethod -Name WaitForExit -Value { param($ms) $true }
            Stop-OwnedProcess -Process $owned
            Assert-MockCalled Stop-Process -Times 1 -Exactly -ParameterFilter { $Id -eq 4242 }
        }
    }

    # C4B: launcher-to-provider tool-turn budget propagation.
    foreach ($n in 1, 4, 8, 12) {
        It "propagates -MaxTurns $n to SCOUT_CODING_MAX_TOOL_TURNS for ai-gateway" {
            # Set-StrictMode -Version Latest (top of LocalAgent.psm1) breaks
            # ordinary lexical closure capture of the outer foreach variable
            # across the InModuleScope boundary ("variable cannot be
            # retrieved because it has not been set"); an explicitly assigned
            # global variable is read fine under strict mode.
            $global:c4bTestMaxTurns = $n
            InModuleScope LocalAgent {
                $script:capturedEnv = $null
                # Pester 3.4.0 mocks persist across It blocks within the same
                # Describe; an earlier test mocks Test-Path { $false }, which
                # would otherwise leak in here and fail the working-directory
                # check before Start-LocalProcess is ever reached.
                Mock Test-Path { $true }
                Mock Assert-ServiceSourcesClean {}
                Mock Assert-PortAvailable {}
                # Avoid real Get-NetTCPConnection polling in cleanup (up to
                # 15s per port) -- the mapping under test is proven well
                # before cleanup runs.
                Mock Wait-PortReleased { $true }
                Mock Find-ServiceRuntime {
                    param($RepositoryRoot, $ServiceRelativePath, $RequiredAssetRelativePath)
                    [pscustomobject]@{
                        RepositoryRoot = $RepositoryRoot
                        ServiceRoot    = (Join-Path $RepositoryRoot $ServiceRelativePath)
                        Python         = 'fake-python.exe'
                        Asset          = 'fake-asset'
                    }
                }
                Mock Find-ClaudeExecutable { 'fake-claude.exe' }
                Mock Start-LocalProcess {
                    param($FilePath, $ArgumentList, $WorkingDirectory, $Environment, $StdoutPath, $StderrPath)
                    if ($Environment.ContainsKey('SCOUT_CODING_MAX_TOOL_TURNS')) {
                        $script:capturedEnv = $Environment
                    }
                    # Abort right after the ai-gateway launch is attempted; no
                    # real health check, ACGW start, or Claude invocation is
                    # needed to prove the environment mapping.
                    throw 'stop after capturing the ai-gateway environment'
                }
                try {
                    # $TestDrive is not reliably visible inside InModuleScope
                    # (it changes execution to the target module's scope), so
                    # a real, always-present directory is used instead; this
                    # test never touches its contents.
                    Invoke-LocalAgent -WorkingDirectory $env:TEMP -Task 'read' -MaxTurns $global:c4bTestMaxTurns
                } catch {}
                $capturedEnv | Should Not Be $null
                $capturedEnv['SCOUT_CODING_MAX_TOOL_TURNS'] | Should Be ([string]$global:c4bTestMaxTurns)
            }
        }
    }

    It 'does not set SCOUT_CODING_MAX_TOOL_TURNS on ACGW (ai-gateway only)' {
        $psm1 = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'LocalAgent.psm1')
        # Locate the ACGW Start-LocalProcess block specifically and confirm the
        # ai-gateway-only setting is not duplicated onto it: ACGW has no
        # SCOUT_CODING_MAX_TOOL_TURNS in its own settings contract.
        $acgwBlockStart = $psm1.IndexOf('ACGW_PROVIDER')
        $acgwBlockEnd = $psm1.IndexOf('-StdoutPath', $acgwBlockStart)
        $acgwBlockStart | Should BeGreaterThan 0
        $acgwBlockEnd | Should BeGreaterThan $acgwBlockStart
        $acgwBlock = $psm1.Substring($acgwBlockStart, $acgwBlockEnd - $acgwBlockStart)
        $acgwBlock | Should Not Match 'SCOUT_CODING_MAX_TOOL_TURNS'
    }
}
