import { codexVersionRange } from '../../../packages/runtime/src/agent-compatibility.mjs';
import { version } from './version.mjs';

const manual = 'https://github.com/organis-labs/organis/blob/main/docs/cli.md';
const codexUsage = 'organis agent codex check [--executable <absolute-path>] [--json]';
const codexHelp = `Check the installed Codex CLI and its reported sign-in state.
Supported Codex CLI: ${codexVersionRange}.
This check does not run a task, verify sandbox enforcement, or handle approvals.

Usage:
  ${codexUsage}

Options:
  --executable <absolute-path>  Select Codex explicitly instead of searching PATH.
  --json                        Print one diagnostic JSON record on stdout.
  -h, --help                    Show this help.

Examples:
  organis agent codex check
  organis agent codex check --json

Sign in with organis agent codex login if needed, then repeat the check.
On Windows, select the native codex.exe instead of a .cmd or .bat wrapper.
Exit codes: 0 passed, 1 failed, 2 invalid arguments, 130 interrupted.`;

const claudeHelp = `Use your installed Claude Code with the separate Organis CLI profile.

Usage:
  organis agent claude check [--executable <absolute-path>] [--json]
  organis agent claude terminal [--executable <absolute-path>] [--json]

Options:
  --executable <absolute-path>  Select Claude Code explicitly instead of searching PATH.
  --json                        Print one diagnostic JSON record on stdout.
  -h, --help                    Show this help.

The terminal command prints native Claude Code sign-in and tool-free first
answer commands. Run them yourself in a terminal, then repeat the check.
On Windows, select the native Claude Code .exe instead of a .cmd or .bat wrapper.
Exit codes: 0 passed, 1 failed, 2 invalid arguments, 130 interrupted.`;

const sections = {
  '': `Organis ${version}

Usage:
  organis <command> [options]
  organis help [command ...]

Commands:
  pack     Review signed templates in a private test profile.
  status   Show the Organis version, platform and available features.
  agent    Sign in to Codex or check a Codex or Claude Code connection.
  project  Manage locally saved projects and requested path access.
  run      Run a read-only Codex task or fixture and inspect saved runs.
  update   Check for or install a CLI update.

Options:
  -h, --help     Show help for Organis or a command.
  -v, --version  Print the Organis CLI version.

Get started:
  organis status
  organis agent codex check --help
  organis agent codex check --json
  organis agent claude check --json

Codex connection checks support ${codexVersionRange}.
Read-only Codex preview: organis run codex --help.`,
  agent: `${codexHelp}\n\nClaude Code connection check: organis agent claude check --help.`,
  'agent claude': claudeHelp,
  'agent claude check': claudeHelp,
  'agent claude terminal': claudeHelp,
  'agent codex': codexHelp,
  'agent codex check': codexHelp,
  'agent codex login': `Sign in to Codex for Organis CLI using your ChatGPT account.

Usage:
  organis agent codex login [--executable <absolute-path>] [--device-auth]

Codex opens its official sign-in page in your browser. Use --device-auth for
Codex device-code sign-in on a headless host. This uses a separate Organis CLI profile.`,
  status: `Show local capabilities without contacting Codex.

Usage:
  organis status [--json]

Options:
  --json  Print one status JSON record on stdout.`,
  project: `Manage project registrations and requested path access.

Usage:
  organis project github <login> <number> <owner/repo>... --read-github [--organization] [--worker-ids] [--hierarchy]
  organis project discover <directory>  Preview Git roots without registering them.
  organis project worktrees <directory>...  Inspect explicitly trusted Git roots.
  organis project guidance <target> <global-file> <area>... [--diagnose]  Check guide order and missing paths.
  organis project task <directory>  Inspect local notes and compare the trusted checkout.
  organis project list
  organis project add <directory>
  organis project new-project <registration-id> <realm-uuid>
  organis project link-checkout <registration-id> <realm-uuid> <project-uuid>
  organis project unlink-checkout <registration-id> <checkout-uuid>
  organis project history <registration-id>
  organis project sessions <registration-id>
      Read {"query":"text","limit":100} on stdin. Find local Codex session IDs and task titles.
  organis project brief <registration-id> <relative-folder>  Show parent guides and recorded handoffs. Use . for root.
  organis project brief <registration-id> --here  Use the current folder inside that checkout.
    --review includes folder and stamp. With --open pipe {folder,stamp,taskId,eventId} from that review.
  organis project recall <registration-id> <task-id>
      Read {query,byteBudget,selected:[eventId]} on stdin. Set automatic:true instead of selected
      for a one-time local summary search. Optional dismissed:[eventId]. Never launches an agent.
      With automatic:true, latestFailure:true searches the last failed check per task.
  organis project patch-digest <registration-id>  Pipe {"paths":["file.txt"]} for commit and changes.
  organis project resume-preview <registration-id> <task-id> <target-host-uuid> <codex|claude>
  organis project review-transfer <registration-id> <task-id> <target-host-uuid> <target-checkout-uuid> <codex|claude> <controller-generation> [--return-to-event <destination-event-uuid>] [--include-unresolved]
      Print local review JSON with goal and next steps. Unresolved items require explicit inclusion. Expires in five minutes. No send.
  organis project compare-transfer <registration-id>  Read review JSON on stdin. No approval or write.
    With --selected-patch, pipe {"paths":["file.txt"]} to resume-preview or review-transfer, or
    {"paths":["file.txt"],"document":"<exact review string>"} to compare-transfer.
  organis project compare-models [--json]  Show limits and model options from a worker review on stdin. No launch.
  organis project compare-summaries  Compare reviewed quality, token counts and costs on stdin. No inference.
  organis project plan  Preview dependencies and file conflicts from JSON on stdin. No dispatch.
  organis project devices <registration-id>  Show local realm metadata only.
  organis project register-device <registration-id> <device-id> <agent|execution-only> <label>
  organis project rename-device <registration-id> <device-id> <label> [--generation N]
  organis project pair-device <registration-id> <device-id> [--generation N]  Local status only. No credentials issued.
  organis project retire-device <registration-id> <device-id> [--generation N]
  organis project reregister-device <registration-id> <device-id> [--generation N]
  organis project record-memory <registration-id> <task-id>  Read a reviewed JSON event from stdin.
  organis project memory <registration-id> <task-id>
  organis project evidence <registration-id> <task-id> <event-id>
  organis project lineage <registration-id> <task-id>  Trace recorded forks and merges without event bodies.
  organis project derive-task <registration-id>  Read {title,eventId,parents:[{taskId,eventId}]} on stdin.
      Two parents require decision, rationale and next. Context only. No Git writes or session reuse.
  organis project new-task <registration-id> <title>
  organis project link-task <registration-id> <from> <to> <parent|predecessor|derived>
  organis project show <project-id>
  organis project remove <project-id>
  organis project set-path <project-id> <path> [--access read|write|deny]
  organis project remove-path <project-id> <path-id>

Options:
  --state-dir <directory>  Use a separate runtime state directory.
  --json                   Print compact JSON on stdout.
  --access <mode>          Requested access for set-path (default: read).

GitHub preview requires a private user project and explicit repository names.
It uses gh once per request without saving a local task list.
The default state directory is ~/.organis/runtime. Saved access is a preference.`,
  run: `Start a local run or manage saved runs.

Usage:
  organis run codex <project-id> --prompt <text> [--task-id <uuid>] [--keep-session | --resume-run <run-id>] [--executable <absolute-path>] [--model <id>]
  organis run fixture --workspace <directory> [--mode complete|fail|wait]
      [--duration <ms>] [--scope trusted-workspace] [--command-id <uuid>]
  organis run list
  organis run show <run-id>
  organis run events <run-id> [--after <sequence>]
  organis run deny <run-id> <approval-id>
  organis run cancel <run-id> [--command-id <uuid>]
  organis run reconcile

Options:
  --state-dir <directory>  Use a separate runtime state directory.
  --json                   Print JSON records on stdout, one per line.
  --duration <ms>          Fixture duration (default: 250).
  --mode <mode>            Fixture outcome (default: complete).
  --scope trusted-workspace
                           Acknowledge the fixture's trusted workspace scope.
  --command-id <uuid>      Reuse for the same fixture or cancellation submission.
  --after <sequence>       Show events after this exclusive cursor (default: 0).

Example:
  organis run fixture --workspace . --json

The fixture uses a trusted workspace. Cancel requests termination and does
not confirm it. Inspect the run with organis run show <run-id>.`,
  'run codex': `Run one read-only Codex task for a registered project.

Usage:
  organis run codex <project-id> --prompt <text> [--task-id <uuid>] [--keep-session | --resume-run <run-id>] [--executable <absolute-path>] [--model <id>]
      [--state-dir <directory>] [--command-id <uuid>] [--show-approval] [--json]

Uses signed-in Codex CLI ${codexVersionRange} and a read-only,
ephemeral turn by default with a 120-second limit. With --task-id, use
--keep-session to let Codex retain conversation history in its local CLI profile.
Use --resume-run with the latest completed saved run ID in the same checkout.
Resuming sends prior context to Codex. No fallback to a fresh session.
Shell commands and approval grants
are disabled. This preview rejects projects with additional path rules.
Use --prompt="--help" to send text that starts with --.
Use --model to select a Codex catalog model. Omit it to use the Codex default.
Read-only does not limit reads to the project directory.
Use a compatible Codex configuration without MCP server definitions.
Use synthetic or otherwise shareable text. The prompt is sent to Codex and
the final reply is saved locally in run events. Press Ctrl+C or use
organis run cancel <run-id> in another terminal to request cancellation.
Use --show-approval to display pending request details in the owning process.
This can print sensitive command or patch text. Organis does not save these details.

Exit codes: 0 completed, 1 failed or interrupted, 2 invalid arguments, 130 cancelled.`,
  'run deny': `Deny a pending Codex request by its approval ID.

Usage:
  organis run deny <run-id> <approval-id> [--state-dir <directory>] [--json]

Find the pending approval ID in organis run events <run-id>.
Use the same state directory as the owning run.`,
  pack: `Inspect signed templates in an isolated SQLite test profile.

Usage:
  organis pack init <new-directory> <base64-ed25519-spki>
  organis pack inventory <directory> <codex|claude> <tool-api>
  organis pack recover <directory> <codex|claude> <tool-api>
  organis pack export <directory> <codex|claude> <tool-api>
  organis pack verify <directory> <codex|claude> <tool-api>
  organis pack compare <directory> <codex|claude> <tool-api> <package>
  organis pack review <directory> <codex|claude> <tool-api> <package>
  organis pack apply <directory> <codex|claude> <tool-api> <package>

Recover allows SQLite crash recovery without installing any package.
Compare checks the signed selection without writing or printing the device ID.
Use absolute paths and a separately trusted public key. Apply requires
interactive confirmation. No provider files or credentials are changed.`,
  update: `Check for or install a CLI update.

Usage:
  organis update [--check]

Options:
  --check  Check for an update without installing it.

Installing requires the standalone CLI bundle and a writable install location.`
};

const groupedCommands = {
  pack: new Set(['init','inventory','review','compare','recover','apply','export','verify']),
  project: new Set(['github', 'discover', 'worktrees', 'guidance', 'task', 'list', 'add', 'new-project', 'link-checkout', 'unlink-checkout', 'history', 'sessions', 'brief', 'recall', 'resume-preview', 'patch-digest', 'review-transfer', 'compare-transfer', 'compare-summaries', 'compare-models', 'plan', 'devices', 'register-device', 'rename-device', 'pair-device', 'retire-device', 'reregister-device', 'record-memory', 'memory', 'evidence', 'new-task', 'derive-task', 'lineage', 'link-task', 'show', 'remove', 'set-path', 'remove-path']),
  run: new Set(['codex', 'fixture', 'list', 'show', 'events', 'deny', 'cancel', 'reconcile'])
};

export function getHelp(args) {
  const hasHelpFlag = ['-h', '--help'].includes(args.at(-1));
  let topic;
  if (args.length === 0) topic = [];
  else if (args[0] === 'help') topic = args.slice(1, hasHelpFlag ? -1 : undefined);
  else if (hasHelpFlag && !args.includes('--')) {
    topic = args.slice(0, args.findIndex(arg => arg.startsWith('-')));
    // A known run or project subcommand may already have positional arguments.
    if (Object.hasOwn(groupedCommands, topic[0]) && groupedCommands[topic[0]].has(topic[1])) {
      topic = topic.slice(0, 2);
    }
  } else return undefined;

  const key = topic.join(' ');
  const section = Object.hasOwn(sections, key) ? sections[key]
    : topic.length === 2 && Object.hasOwn(groupedCommands, topic[0]) && groupedCommands[topic[0]].has(topic[1])
      ? sections[topic[0]] : null;
  return section === null ? null : `${section}\n\nManual: ${manual}`;
}
