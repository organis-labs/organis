# Local project links

Start with trusted Git checkouts registered with `organis project add`.
Choose a UUIDv4 for the realm. Give the second checkout the project UUID
returned by the first command.

```text
organis project new-project <registration-a> <realm-uuid>
organis project link-checkout <registration-b> <realm-uuid> <project-uuid>
organis project new-task <registration-a> "Review changes"
organis project new-task <registration-b> "Verify changes"
organis project link-task <registration-a> <review-id> <verify-id> predecessor
organis project history <registration-b>
organis project unlink-checkout <registration-b> <checkout-uuid>
```

Links are explicit, local metadata. The host ID identifies this registry.
Use separate state directories on different devices. Do not copy a live
registry or use an identifier as a credential. Removing a link preserves
the task graph. A changed directory fails inspection. Registering a
replacement invalidates its old link and requires a fresh checkout ID.

Edges point from parent to child, prerequisite to dependent, or original to
derived task. All three participate in one cycle check. The CLI history
command and Desktop's **View local task** read the selected checkout's notes,
the linked project graph and up to 50 recent linked runs. They do not
read sibling checkout notes, start an agent or grant access. The task
field in a Markdown note is untrusted and never creates a link.

An explicit CLI Codex run can include `--task-id <uuid>`. The task must
already belong to the selected registration's project. The creation event
stores the binding in the run transaction. Each new run has an independent
attempt ID. A recorded Codex turn provides the provider session ID. Runs
without a binding remain outside the project history. Reusing a directory,
a branch, a commit or a command ID cannot attach an old run to a new task.

Only inspect trusted local worktrees. Note reads reject links, multiple
hard links, oversized files and detected replacements. POSIX opens request
nonblocking and no-follow flags where available. Filesystem metadata
checks cannot guarantee confinement against an adversary controlling the
parent directory. No remote synchronization or runtime migration is enabled.
