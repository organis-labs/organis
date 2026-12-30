# Organis CLI manual

## Start here

From the extracted release, use `.\organis.cmd` in Windows PowerShell or
`./organis` on macOS and Linux. The examples use `organis` on your PATH. In a source checkout, use
`npm run cli --` in place of `organis`.

```sh
organis --version
organis status
organis agent codex check
organis help agent codex check
```

Use `-h` or `--help` by itself or as the last option of a command. For example,
`organis agent codex check --json --help` still prints plain-text help. Help
does not run the requested command. Unknown help topics exit with code 2.
The CLI also accepts `-v` for `--version`.

## Codex sign-in and connection check

```sh
organis agent codex login [--executable <absolute-path>] [--device-auth]
organis agent codex check [--executable <absolute-path>] [--json]
```

Run `organis agent codex check --help` to see which Codex CLI versions your Organis
build accepts. The default is to find Codex on
`PATH`. If more than one copy is installed, pass its absolute path and quote it
if it contains spaces. Use the native `codex.exe` on Windows. Use a native Linux
binary inside WSL2. Run `organis agent codex login` to open Codex's official
ChatGPT sign-in in your browser. Use `--device-auth` when working headlessly.
The CLI uses its own Codex profile. Sign-in is separate from the desktop app.

```powershell
.\organis.cmd agent codex check --executable "C:\Tools\Codex\codex.exe" --json
```

```sh
./organis agent codex check --executable /absolute/path/to/codex --json
```

| Exit code | Connection-check result |
| --- | --- |
| `0` | Passed discovery and the reported authentication check |
| `1` | Failed the check, for example missing executable or unsupported version |
| `2` | Invalid command or option |
| `130` | Interrupted |

With `--json`, a completed check emits one diagnostic object to stdout, even
when the check fails. Inspect `ok`, `code`, `version` and `capabilities`. Check
that `authentication` is present before reading `authentication.status`. Early
failures, such as a missing executable, can omit it. Argument errors go to
stderr. Windows also reports Codex's sandbox readiness. A successful check does
not make a model request or prove sandbox enforcement. Use `run codex` to
send a read-only question. See the [connection contract](specs/codex-connection-check.md)
for diagnostic behavior.

### Claude Code connection

```sh
organis agent claude terminal
organis agent claude check --json
```

The terminal command prints two commands for the installed, official Claude
Code executable. Run the sign-in command first, then the sample question command.
The latter disables tools and session persistence and prints the answer directly
in the terminal. The CLI profile lives under `~/.organis/claude/cli`; use the
desktop panel to get commands for the separate desktop profile. Neither profile
uses the normal Claude Code configuration directory. Claude Code owns credential
storage, including the macOS Keychain entry associated with each profile.

## Command reference

| Command | Purpose |
| --- | --- |
| `status [--json]` | Show Organis version, platform and feature availability without contacting Codex. |
| `project worktrees <directory>...` | Compare trusted Git roots. Each checkout reports visible changes in `dirty`. If `incompleteIndex` is true, Git may hide changes even when `dirty` is false. Inspect index flags and submodules before handoff. |
| `project list` | List saved projects. |
| `project add <directory>` | Register an absolute project path on this host. |
| `project history <registration-id>` | Inspect the checkout, local task links, execution history and handoff evidence. |
| `project sessions <registration-id>` | Read `{"query":"review","limit":25}` on stdin. Search this checkout’s local session IDs and task titles. Treat results as private. Ephemeral threads cannot be resumed. |
| `project patch-digest <registration-id>` | Read selected paths on stdin and print the [local commit and change digest](transfer-review.md#local-cli-comparison). |
| `project resume-preview <registration-id> <task-id> <target-host-uuid> <provider> [--selected-patch]` | Compare routes without launching. Ephemeral Codex threads require a new session. |
| `project review-transfer <registration-id> <task-id> <target-host-uuid> <target-checkout-uuid> <provider> <controller-generation>` | Print [sensitive review JSON](transfer-review.md) locally. No delivery. |
| `project compare-transfer <registration-id>` | Compare a local review document from stdin. No permission is granted. |
| `project plan` | Read a task graph and access declarations on stdin. Report ready tasks and blockers without dispatch. |
| `project show <project-id>` | Show the project, registered paths and requested policy. |
| `project remove <project-id>` | Remove the project and its path registrations. |
| `project set-path <project-id> <path> [--access read\|write\|deny]` | Save requested access to an absolute path. The default is `read`. |
| `project remove-path <project-id> <path-id>` | Remove one path registration. |
| `run codex <project-id> --prompt <text>` | Run the read-only Codex preview for a registered project. |
| `run fixture --workspace <directory>` | Run the bundled deterministic test. Use a workspace you trust. |
| `run list` / `run show <run-id>` | List runs or inspect one run. |
| `run events <run-id> [--after <sequence>]` | Show events after an exclusive sequence cursor. |
| `agent claude check [--executable <absolute-path>]` | Check the installed Claude Code CLI and its sign-in status without running a task. |
| `run deny <run-id> <approval-id>` | Record a denial for the pending Codex request. |
| `run cancel <run-id> [--command-id <uuid>]` | Request cancellation. Use `run show` to check the result. |
| `run reconcile` | Reconcile interrupted runs. |
| `update [--check]` | Check the installed CLI for updates. Without `--check`, install an available update from a writable standalone bundle. |

`organis agent claude check --json` uses Claude Code's own `auth status`
diagnostic. If signed out, run the sign-in command printed by
`organis agent claude terminal` for this profile and retry.
On Windows select the native Claude Code executable. Organis shows a
normalized status and does not import credentials or run a Claude task.

`organis run codex <project-id> --prompt <text> --show-approval` displays
pending request details in the owning process. With `--json`, it emits an
`approval-requested` record before the final result. Use this flag on a
private terminal because a preview can contain command or patch text.
Run events retain the request ID and method.

All `project` and `run` commands accept `--state-dir <directory>` and `--json`.
The default state directory is `~/.organis/runtime`, shared with the desktop.
Project commands print JSON, formatted by default and compact with `--json`.
Saved project access records are preferences.

Run JSON output normally contains `accepted` followed by `result` on stdout.
Ctrl+C while observing a duplicate submission, or a second interrupt while
waiting for cancellation, can produce `observation-stopped` in place of `result`
and exit with code 130. Termination remains unconfirmed in that case. A wait
error such as `WAIT_TIMEOUT` can produce an `error` record on stderr after
`accepted`, without a `result` on stdout. Inspect the exit code and use
`organis run show <run-id>` to check the saved run state.

The fixture accepts `--mode complete|fail|wait` (default `complete`),
`--duration <ms>` (default `250`), `--scope trusted-workspace` and
`--command-id <uuid>`. Reuse a command ID when reconciling a repeated
submission. See the [local execution contract](local-execution.md) for lifecycle
and recovery behavior, and the [CLI update instructions](../README.md#cli-updates)
for upgrade requirements.

### Preview work in dependency order

Pipe a JSON document like this one to `organis project plan --json`.
Use task IDs from the same graph. List file access with relative paths.
Read-only reviews can run together when their inputs do not overlap writes.

```json
{
  "snapshot": {
    "tasks": [{"taskId":"build"},{"taskId":"review"}],
    "edges": [{"kind":"predecessor","from":"build","to":"review"}]
  },
  "specs": [
    {"taskId":"build","stage":"execute","state":"pending","attempts":0,"reads":[],"writes":["src"]},
    {"taskId":"review","stage":"review","state":"pending","attempts":0,"reads":["src"],"writes":[]}
  ],
  "options": {"slots":2}
}
```

Only `build` is ready. After a verified completion, change its state to
`done` and recompute the plan. This preview neither starts work nor changes
a GitHub project. Recheck permissions, claims and resource availability
before execution.

Set `options.stoppedRoots` to a list of distinct task IDs to preview a
stop for those tasks and their visible descendants. For example,
`["build"]` stops build and leaves review waiting on its prerequisite.
Running descendants stay running with `stopRequested: true` until the
controller handles cancellation. The preview never sends a stop request.

### Read-only Codex preview

1. Run `organis agent codex login`, finish browser sign-in, then run `organis agent codex check`.
2. Register a trusted directory with `organis project add <absolute-directory> --json`.
3. Use the returned project ID in
   `organis run codex <project-id> --prompt "Reply with READY" --json`.
   For text that starts with `--`, use `--prompt=<text>`. For example,
   `organis run codex <project-id> --prompt="--help"` sends the literal prompt.
4. Inspect the returned run ID with `organis run show <run-id>` and
   `organis run events <run-id>`. Use `organis run cancel <run-id>` from another
   terminal or press Ctrl+C to request cancellation.

`--executable <absolute-path>` selects a native Codex executable instead of
searching PATH. `--model <id>` selects a model from the installed CLI's
OpenAI provider catalog. The provider checks account access when the turn runs.
Omit `--model` to use the CLI default. `--command-id <uuid>` identifies a retry
of the same submission while its project registration remains valid.
The preview accepts up to 16,384 UTF-8 bytes in `--prompt`, runs one ephemeral turn by default,
and has a 120-second deadline. Use text you intend to send to the signed-in Codex
provider. The task's final answer is saved locally and returned in a completed
`result`. The CLI accepts the prompt as an argument, so shells and OS process
inspection may expose it. The read-only preview supports projects without
additional path rules. See the [preview contract](specs/codex-read-only.md) for
its capability and retention limits.

### Resume a local CLI task

Choose this only for conversations you want Codex to retain. The provider
can save prompts, replies and tool context in the Organis CLI profile and
send prior context on the next turn. Keep the profile and state directory
private. An Organis withdrawal blocks reuse but does not erase provider files.

```sh
organis run codex "$project" --task-id "$task" --keep-session --prompt "Summarize the plan"
printf '%s' '{"query":"plan"}' | organis project sessions "$project" --json
organis run codex "$project" --task-id "$task" --resume-run "$run" --prompt "What comes next?"
```

Use the registration ID for `project`, the linked task UUID for `task` and
the latest completed saved Organis run ID for `run`. Session search matches
task titles and thread IDs. Check the returned task ID. A result marked
`resumable` is a candidate only. The provider and registry are checked again.
A failed attempt can supersede the prior run. Review the history before
starting a new conversation. Do not copy a profile or credentials to continue
on another device. Use the [transfer review](transfer-review.md) instead.

### Decline a request

If Codex requests authority during a read-only turn, the run reports
`awaiting_approval`. In another terminal, find the `approvalId` in
`organis run events <run-id>`, then run
`organis run deny <run-id> <approval-id>` to decline the request. Use the same
state directory as the running CLI. A successful command records the denial
before the owning process sends it to Codex. Use `run cancel` to interrupt the
entire run. Only one request can wait at a time, and the 120-second run deadline
still applies while it waits.

## Help and documentation conventions

Command help gives a short description, usage, applicable options and a common
example where useful. The manual holds setup steps, command details, output and
exit-code contracts, and platform caveats. When adding an option, document its
value, default and side effects. Preserve stdout for structured command results
and use stderr for argument errors. Add flags such as dry-run or verbosity when
a command has corresponding behavior and users need to control it.

References: [Command Line Interface Guidelines](https://clig.dev/#help),
[GNU command-line conventions](https://www.gnu.org/prep/standards/html_node/Command_002dLine-Interfaces.html)
and the [GitHub CLI manual](https://cli.github.com/manual/).
