# Organis

Desktop and CLI foundation for a general-purpose agent workspace. Both clients
run a bundled deterministic fixture through a shared local execution runtime,
with saved state, ordered events, command deduplication and cancellation.
Codex connection checks are available in both clients. The CLI also offers a
bounded read-only Codex execution preview for registered projects. Desktop can
run a [local Claude and Codex collaboration](docs/specs/local-collaboration.md)
with explicit approval to apply one file. Synchronization remains planned.
See the [execution contract](docs/local-execution.md)
for ownership, recovery and scope limitations.

## Development

Use Node **24.22.2** with its bundled npm.

```sh
npm ci --ignore-scripts
node node_modules/electron/install.js
node node_modules/esbuild/install.js
npm run typecheck
npm test
npm start
npm run cli -- status --json
npm run build
npm run verify:platform
```

Run `node scripts/cutover-drill.mjs` to [rehearse a writer switch and
rollback](docs/cutover-parity.md#offline-rehearsal) using synthetic data.
This exercise requires only Node and the source checkout.

The shared execution and collaboration contracts are checked with TypeScript.
`npm test` and the native packaging script both require the type check to pass.

Nx models `cli`, `desktop` and their shared `runtime` dependency. `npm run build`
packages both applications independently; `npm run build:cli` and
`npm run build:desktop` package one app. Each runs its own smoke checks and writes
assets, `manifest.json` and `SHA256SUMS` under `dist/<app>/<target>/`. Build commands
never publish a release. Native signing and installer generation are not cached.

To inspect changes before building:

```sh
npx nx show projects --affected --with-target build --base=origin/main --head=HEAD
npm run build:affected -- --base=origin/main --head=HEAD --dry-run
npm run build:affected -- --base=origin/main --head=HEAD
```

CI and `build:affected` use `scripts/affected.mjs` to combine Nx with conservative handling of unknown
inputs and version-only release bookkeeping. CLI changes affect CLI, desktop
changes affect desktop, and runtime changes affect both. Documentation-only
changes skip packaging. Shared tooling/lockfile changes or uncertain history
select both apps. Nx runs locally without Nx Cloud or an account.
The local `build:affected` command also includes staged, unstaged and untracked
files (excluding Git-ignored files), with the same documentation and version-only
filters. CI continues to compare immutable commits only.

`verify:platform` builds development application directories with the same runtime
resources and standalone CLI, then exercises completion, persistence, duplicate
commands, failure and desktop cancellation. It does not sign, notarize, create
installers or publish. The PR workflow runs this on GitHub-hosted Windows x64,
macOS arm64 and Linux x64 runners without maintainer secrets or personal hosts.
Its result is package/runtime verification, not release-installation acceptance.
All three OS jobs retain their required check names and run tests; packaging runs
only for selected apps. Independent outputs use `dist/verify-<app>-<target>/`.

To verify both apps without Nx, run `node scripts/build.mjs --verify-only --app all`.
The same CI verifier runs the CLI and desktop separately against one Git commit,
using each app's own version. Check the exit status before using the reports.
A failed check stops the sequence and may leave older output directories.

## Independent releases and existing installations

Each app owns its version in `apps/<app>/package.json`. Future releases use
`cli-v<version>` and `desktop-v<version>` tags and contain only that app's three
native targets. Runtime/package root versions do not determine a client's version.
The private coordinator compares each app against its last published source,
bumps selected app versions and matching lockfile entries, waits for exact-source
CI, and builds/publishes only those apps. Documentation alone causes no release.

Migration requires the compatible infrastructure change to merge **before** this
product change. `release-policy.json` reserves `v0.1.0-beta.4` as a one-time
complete legacy bridge containing the new app-aware updaters. The legacy native
entry point `node scripts/build.mjs` remains available for that bridge; after it,
the coordinator/publisher use app-specific tags and schema 2 manifests. Do not
publish another legacy `v*` release with incomplete assets. No published release
is overwritten, and an app failure cannot authorize a partial three-OS release.

Existing beta.3 installations can update to the bridge, then discover their own
app releases. Old desktop clients read a bounded GitHub Atom feed and old CLI
clients inspect only the first 100 releases. Once the bridge leaves those feeds,
delayed users must install the bridge or a current app package manually. Keeping
the bridge assets available does not remove that legacy discovery limit. The new
updaters paginate app releases and report incomplete/error responses visibly.

## Local execution

Run `organis --help` or `organis help agent codex check` for terminal help. The
[CLI manual](docs/cli.md) lists commands, options and exit codes.

Sign in with Codex through Organis, then check the connection without starting a task:

```sh
organis agent codex login
organis agent codex check --json
organis agent codex check --executable /absolute/path/to/codex --json
```

Use `organis run codex --help` to run a text task from the CLI and inspect its
saved run and events. See the [read-only execution preview](docs/specs/codex-read-only.md)
for supported settings and platform verification.

In the desktop app, select **Sign in to Codex** and complete sign-in in your
browser. Choose and register a trusted folder in **Project permissions**, then
send a message under **Ask Codex**. Both clients require Codex **0.164.0** and
keep independent Codex profiles. On Windows, use the native `codex.exe`.
If Codex is missing from the desktop app's PATH, choose the executable explicitly.
See the [read-only preview](docs/specs/codex-read-only.md) for scope and setup.

In **Connect Codex**, select **Check account usage** to request the current
account windows from the desktop profile. The snapshot shows the percentage
used and the local reset time when available. A normal connection check skips
this request. Unsupported or stale results show as unavailable. The snapshot
does not provide a model price or a daily token budget, change the selected
model, or authorize a worker.

Use `organis agent claude terminal` or **Connect Claude → Show terminal commands**
to set up the CLI or desktop Claude Code profile. Run the printed commands in
PowerShell on Windows or Terminal on macOS. Sign in through Claude Code's
official browser flow, then run the sample question with tools disabled.
The answer appears in your terminal. The CLI and desktop keep separate
`CLAUDE_CONFIG_DIR` profiles under `~/.organis/claude`. After signing in, use
`organis agent claude check --json` or **Check connection** to verify the
corresponding profile. Use Claude Code 2.1.268 or newer for profile verification
and a build that supports `--safe-mode` for the sample commands.

### Private GitHub Project task preview

This optional command contacts github.com through a trusted, authenticated
`gh` executable on PATH. Use an account with read access to the selected
private user or organization Project and its issues. Do not pass a token to Organis.

```sh
organis project github example 12 example/demo example/docs --read-github --json
organis project github example-org 12 example-org/demo --read-github --organization --json
```

The login selects a user by default. Pass `--organization` for an organization.
Every membership check uses the selected owner type without trying the other
type on failure. Supply a Project number, one or more exact repository names
and the network opt-in on each invocation. Public Projects, wildcard matches and
automatic background refresh are unsupported.

The initial query reads membership metadata, including issue IDs and
repository names across the Project. Only selected issues are queried for
titles, state and blocker references. Drafts and pull requests are skipped.
Each unique issue gets a stable `github.com:issue:<node-id>` task ID.
`blockedBy` lists unique in-scope task IDs. `hasExternalBlockers` indicates
other references without revealing their identifiers. No task is created,
executed or marked ready. Treat returned titles as untrusted text.

For a worker plan, add `--worker-ids`. The command omits issue titles
from the GitHub query and maps both tasks and their in-scope prerequisites
to stable IDs accepted by the budget and claim APIs. Repository, issue
number, state and external blocker indicators remain in the response.
The preview stays private. Worker scheduling requires a fresh read through
`githubWorkerController` with a fixed repository selection. See
[worker assignment](docs/worker-assignment.md) before binding local scopes.

To include the visible issue hierarchy, add `--hierarchy` with or without
`--worker-ids`. Each task lists its in-scope `parentTaskId` or null.
`hasExternalParent` flags a visible parent outside the selection without
printing its ID. Null can also mean no parent is visible to the caller.
The planner reports direct `childTaskIds` within the selection. These are
groupings, not prerequisites. A parent can wait for a child when the parent
explicitly lists it in `blockedBy`. Missing fields, cycles or changed visible
parent relationships during the two reads suppress the entire preview.

The preview reads up to five pages of 100 Project items, including drafts
and pull requests. It rejects more than 500 items, 100 distinct issues in
the selected repositories or 50 blockers per selected issue. Repeated issue
references on different cards count once toward the issue limit. Two distinct
issue IDs with the same repository and issue number invalidate both the
title preview and the worker plan, even if repository casing differs. A repeated
card, a missing continuation cursor or a changed total within a pass aborts
the read. The preview reads selected issue details twice in batches of 25.
It checks private visibility and selected membership before, between and
after those reads. If the projected tasks differ, it discards both results.
An access error, redacted item, incomplete page or failed recheck
suppresses all task output. These reads cannot guarantee an atomic snapshot.
Organis keeps no local task cache. Access revocation cannot
erase previously printed output, terminal history or redirected files.

### Personal device inventory

In **Settings → Personal devices**, select a local UTF-8 JSON export up to
256 KiB. This offline preview does not probe hosts, connect to agents, grant
access or save an inventory. **Clear preview** and closing Settings both
discard the displayed records. Use only a trusted personal export. Realm
labels are declarations and cannot authenticate the origin of a file.

Save this example as `example.json` to try the preview.

```json
{
  "realmId": "personal",
  "hosts": [
    {"realmId": "personal", "host_id": "desk", "label": "Desk", "role": "controller", "agents": ["demo-cli"]},
    {"realmId": "personal", "deviceId": "desk", "tools": ["editor"], "models": ["demo-model"]},
    {"realmId": "personal", "deviceId": "runner", "role": "execution-only"}
  ],
  "skills": [
    {"realmId": "personal", "host_id": "desk", "skill_id": "inspect"}
  ]
}
```

Expect two devices. The two Desk records share an ID. The runner needs no
AI model. Each record requires exactly one stable ID (`host_id`, `hostId`
or `deviceId`). Optional roles are `controller`, `agent` and `execution-only`.
Agent CLIs and tools appear together, separately from models and skills.
Skill records accept `name` or `skill_id` and only join an existing host.
Imported `permissions` are ignored. The limit is 512 host and 4,096 skill
records. Changing even one realm to another value or omitting a realm
rejects the entire preview. Unknown fields are rejected. Do not select
raw host configuration, credentials or company data.

### Project permissions preview

The desktop **Project permissions** panel and the CLI share a local registry.
Select a project folder, then register context files or directories with
requested read, write or deny access. The default for a new path is read.
A registration lasts until removed. Removing a project removes its path
registrations. These operations leave workspace files untouched.

```sh
organis project discover /absolute/path/to/parent --json
organis project worktrees /trusted/checkout /trusted/linked-checkout --json
organis project guidance /trusted/checkout/module /trusted/profile/AGENTS.md /trusted/area --json
organis project task /trusted/checkout --json
organis project add /absolute/path/to/project --json
organis project list --json
organis project set-path <project-id> /absolute/path/to/file --access read --json
organis project show <project-id> --json
organis project remove-path <project-id> <path-id>
organis project remove <project-id>
```

Discovery previews nested Git candidates under the selected directory without
opening the registry or running Git. A `.git` directory or file is a hint only.
Review `skipped` for inaccessible paths, symbolic links, dependency directories
(`node_modules`, `.venv`), `.hg`, `.svn` and directories deeper than eight levels.
The command sets `truncated` if the 50,000-entry budget is exceeded. Use a narrower
root to retry. Only register trusted directories with `project add`.

For trusted roots only, `project worktrees` explicitly runs Git (including
`git status`, which may invoke configured filters). It groups the supplied
roots by canonical common Git directory and reports branch, commit and dirty
state per checkout. Detached HEAD has a null branch. Unborn branches have a
null commit. Status ignores submodules. Failed inspections appear in `skipped`,
never as clean checkouts. This command does not register projects.

For trusted development checkouts, `project guidance` accepts an absolute target,
an explicit global guide and all relevant area roots. It uses Git metadata to
select the nearest configured ancestor of the common Git directory, even for
a linked checkout elsewhere. It lists the global guide, area AGENTS.md, checkout
AGENTS.md and CLAUDE.md, then optional ancestor module guides in order. Missing
required files, symbolic links, hard-linked guides, invalid or conflicting area
directories and two scopes pointing to the same file fail the preview.
Separate files with identical contents retain their own scopes.
Add `--diagnose` to list each layer, including optional module files that
are absent. Check `complete` in the returned report. Missing required files,
inaccessible paths, unsafe entries or two scopes using the same file leave
`guides` empty. An unresolved area boundary suppresses all file paths.
The report checks structure only and cannot detect contradictory instructions.
Only paths and scope labels are returned. No policy text is executed or used
to grant access.

On one trusted checkout, `project task` uses the same Git inspection and reads only
`.ai-context/current.md` and `journal.md` (UTF-8, 256 KiB each). It displays
the selected goal, status, verification, next action and last 2,048 journal
characters. Legacy notes without a task ID and malformed notes are identified
separately. Versioned summaries use the local-handoff-v1 marker. A matching
commit is a comparison with a reported ID, never proof of verification.
Uncommitted work or a recorded change bundle requires transfer review.
Keep local notes excluded from Git or untracked notes also count as changes.
Output may contain private text. Do not publish or execute it.

To check the desktop preview offline, use a disposable trusted Git checkout.
Run `npm start` and confirm **Recent work** prompts for a selection. Register
the checkout in **Settings**, select it under **Project**, then choose
**View local task**. Compare the branch, commit, goal and warnings with
`organis project task /trusted/checkout --json`. Edit a tracked fixture file
and hide and reopen the preview to check the transfer warning. Switch projects
to clear the notes. Projects with extra path rules cannot be previewed.
Viewing a task never sends its contents to an agent or resumes a session.

To branch from a specific handoff, open **View local task**, select the
record under **Saved decisions** and check its event ID and unresolved items.
Expand **Start a separate task from this record**, enter a title and choose
**Create local task**. Reopen the list to inspect the new task. Its verification
starts at `not-run`. This only writes local task history. It does not restore
files, change Git branches, copy a session or start an agent. If the source
task changes during review, select its evidence again before saving.

To combine two handoffs, select **Use this record in a new combined task**
under each of two different tasks. Review both event IDs, enter the title,
decision, reason and next step, then choose **Save combined task**. The saved
commit and patch must match each other. This compares historical records,
not the current files. The new task retains both origins and all outstanding
items. Recheck the code before continuing.

In **View folder history**, select a reference task and open **Trace forks
and merges**. Expand a numbered row to see which events it used and whether
either source has changed. Selecting a different task closes the trace.

Use `organis project lineage <registration-id> <task-id>` to trace a local
handoff back through recorded forks and merges. Each parent points to the
exact event selected when the child was created. If `isLatest` is false,
compare that event with the parent's latest event using
`organis project evidence <registration-id> <task-id> <event-id>` before
deciding which revision to use. The report lists each task once, even when
two branches selected different events from the same task. It omits note
bodies and session identifiers. Manual task links do not establish event
ancestry. A missing handoff or more than 1024 tasks stops the lookup.

The registry stores canonical paths and metadata in `projects.sqlite` under
`~/.organis/runtime`, separately from the fixture run database so the CLI and
desktop can update independently. Preview shows requested settings and marks
missing or changed targets. Registering the same project folder again keeps its
project ID and registered paths. After a context file is replaced, choose the
same file again or run `project set-path` to confirm its new identity and requested
access. A file-to-directory change requires a new path registration.
Effective permissions are unavailable until native
enforcement is verified. Project registration does not start or authorize a run.

### Fixture runs

In the desktop app, choose a trusted workspace and start a test. Select Complete,
Fail or Wait for cancellation, then inspect the saved run and events. Cancelling
is a request until process termination is confirmed. Quitting the desktop requests
cancellation of its own runs and waits for cleanup; it does not cancel runs owned
by a separate CLI process. On macOS, closing the last window leaves the app running.

The same fixture works without Electron or a display:

```sh
organis run fixture --workspace /path/to/workspace --json
organis run list --json
organis run show <run-id> --json
organis run events <run-id> --after 0 --json
organis run cancel <run-id> --json
organis run reconcile --json
```

Use a Windows path on Windows, quoting paths with spaces. In a source checkout,
replace `organis` with `npm run cli --`. Both clients use `~/.organis/runtime` by
default. The CLI accepts `--state-dir <directory>` for isolated testing. A fixture
emits an `accepted` JSON record followed by its final `result`; other commands emit
one record. Supply the same UUID `--command-id` to reconcile a repeated submission;
changed payloads with the same ID are rejected. No automatic retry replays work.
Ctrl+C requests cancellation for a run started by that invocation and waits for
termination. On a duplicate submission it stops observing without cancelling the
original owner's run. A second Ctrl+C stops waiting without claiming termination;
inspect the saved state and reconcile uncertain work. The standalone launcher waits
for the CLI to drain its first cancellation request.

The fixture is trusted bundled code, not an OS sandbox or a general shell runner.
It does not edit workspace files. Requests for unsupported enforcement are rejected.
Private local state must stay out of Git and shared folders. Persistent background
hosting, real approval decisions and remote/mobile transport are later milestones.

| Native build host | Target | Desktop / CLI |
| --- | --- | --- |
| Windows x64 | windows-x64 | Per-user NSIS installer / tar.gz |
| macOS Apple Silicon | macos-arm64 | Developer ID signed DMG and ZIP / tar.gz |
| Linux x64 | linux-x64 | AppImage / tar.gz |

Linux needs Electron system libraries, Xvfb (`xvfb-run`), and an unprivileged
account with a functioning Chromium sandbox. Builds never disable the sandbox.
On the disposable Ubuntu CI runner, an AppArmor profile allows user namespaces
only for the packaged test executable; global namespace restrictions stay enabled.
macOS builds require Apple's command-line developer tools and a GUI session for
the renderer smoke check. No cross-compilation or untested architecture support
is implied. WSL execution is reported separately from native Linux coverage.

Install the desktop application from a [GitHub Release](https://github.com/organis-labs/organis/releases).
On Linux, make the AppImage executable and launch it from a writable location;
the host must support AppImage/FUSE. Extract the CLI archive and run
`organis.cmd` on Windows or `./organis` on Unix. The CLI includes Node and its
license, so a separate Node installation is not needed. Windows builds are unsigned;
operating systems may apply normal downloaded-application trust checks. These
are early beta builds, not a complete agent runtime.

## Desktop updates

Installed releases check the public GitHub beta feed at startup and every four
hours, then download a newer version automatically. Choose **Restart and install**
when ready; closing the app alone does not install an update. Downgrades are
disabled. No GitHub account or maintainer token is needed on users' machines.
Development mode, smoke tests, and Linux launches outside the AppImage do not
check for updates.

## CLI updates

Launch the extracted bundle through `organis.cmd` (Windows) or `./organis` (Unix).
Run `organis update --check` to check the public beta feed and `organis update` to
download and install a newer version. No account or separate Node installation
is required. The launcher must remain in a writable directory.

Updates verify the release manifest and archive checksum, reject unsafe archive
paths/links, and smoke-test the downloaded CLI. Each version is installed under
`.organis/versions/`; the launcher switches through an atomic version pointer.
Running processes and older versions are left intact. Downgrades are refused.
The CLI never updates itself during ordinary commands. Source checkouts can check
for updates, but cannot be replaced by this command. If an update process crashes,
confirm no update is still running before removing its empty `.organis/update.lock`
directory to retry. Old versions are retained deliberately.

macOS release builds require `ORGANIS_MAC_SIGNING_IDENTITY` referencing an existing
Developer ID Application identity in the build user's keychain. Required
`ORGANIS_NOTARY_PROFILE` references an existing notarytool keychain profile. The
manifest records signing and notarization separately; releases require both.
Never put certificates, passwords,
or keychain exports in this repository.

## Code review guidance

CodeRabbit uses the repository's `AGENTS.md` and the path-specific instructions in
`.coderabbit.yaml`. The configuration maps `docs/local-execution.md` to the runtime,
clients and their verification code, and `docs/roadmap.md` to the whole repository.
Desktop, runtime and collaboration test reviews also reference the
[R08 collaboration spec](docs/specs/room-collaboration.md) and the
[R09 local collaboration contract](docs/specs/local-collaboration.md).

For a new spec or guide under `docs/`, use the filename suffix that matches
the code it governs. CodeRabbit picks up these names automatically.

- `.desktop.md` for `apps/desktop/`
- `.runtime.md` for `packages/runtime/`
- `.cli.md` for `apps/cli/`
- `.shared.md` for all three

For documents that govern a narrower set of files or also cover tests or build
scripts, use an explicit `files` and `applyTo` entry in
`knowledge_base.code_guidelines.filePatterns`. Add path-specific checks under
`reviews.path_instructions`. Label drafts and open decisions in each document,
and update the implementation contract when behavior changes.

## Layout

- `apps/desktop`: isolated Electron shell and local static UI.
- `apps/cli`: headless entry point, independent of Electron.
- `packages/runtime`: local execution contracts, persistence, deterministic fixture and Codex adapter.
- `scripts/build.mjs`: native packaging, smoke checks, checksums, provenance.
- `tests`: CLI behavior checks.

Release CI is orchestrated by private build infrastructure for an explicitly
selected full source commit after all three main CI targets pass. CI completion
notifies the private coordinator, which increases the beta version when needed.
The version commit's CI completion then triggers building and publication. Build
completion resumes any newer verified changes that arrived during the build;
merges before publication may be combined into one release. Failed builds
require maintainer inspection and manual retry. Public PR verification uses disposable GitHub-hosted
runners; this repo has no self-hosted PR workflow.
Successful complete release builds are validated and published to this repository's
GitHub Releases by a separate publisher. The manifest records source/tool versions;
checksums detect corruption, not a compromised host. The initial build must be
installed manually before its updater can install subsequent versions.

Licensing has not been selected yet. No open-source license grant is implied by
this initial public scaffold.

`NODE-LICENSE.txt` is the unmodified third-party Node v24.22.2 license from
https://github.com/nodejs/node/blob/v24.22.2/LICENSE, bundled with the CLI runtime.
Electron packaging preserves Electron and Chromium license files.
CLI update dependencies' license texts are included in `THIRD-PARTY-LICENSES.txt`.
