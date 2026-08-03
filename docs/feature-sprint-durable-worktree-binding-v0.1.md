# Durable Feature Sprint worktree binding

An implementation attempt owns one exact workspace: `repoPath`, `worktreePath`, and
`branchName`. This binding is durable attempt identity, rather than transient runner
metadata, so the kernel can verify that a terminal result and its implementation proof
came from the workspace it assigned.

## Stages

Claim still creates the durable legal-action ownership before any workspace exists.
While the attempt is `claimed` or `launching`, the controller reserves a linked
worktree through the existing runner worktree helper and atomically attaches the
normalized binding. The binding is immutable: a repeat with the same identity is
idempotent, while any repository, worktree, or branch mismatch fails closed.

Only after the binding and a linked runner-history row are durable does the controller
call the runner. It records `running` after that launch call is accepted, then attaches
the terminal response, ingests proof, and reconciles through the existing paths.

## Runner and recovery

The controller owns reservation. The runner receives the pre-bound workspace and only
validates and uses it; it does not select or replace the workspace for durable attempts.
The attempt journal retains and returns the binding, including its worktree path, so
restart status lookup can compare it to local durable state without respawning a provider.

Open legacy implementation attempts with no binding are not considered securely bound.
Pre-reservation attempts can continue through the normal reservation stage; an open
attempt with a missing or conflicting runner-status binding becomes ambiguous and must
be recovered manually. Historical terminal records may still hydrate without a
retroactive binding.

Proof ingestion requires exact attempt, history, and response binding agreement. Changed
file evidence must be relative to the assigned worktree; absolute or traversal paths are
rejected.

## Deferred work

This slice adds no backend-neutral local-worker task/result protocol, B70 integration,
worker profile, provider/model integration, tool calling, progress events, or UI controls.
