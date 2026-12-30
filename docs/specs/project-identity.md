# Project and execution identity

[AttemptIdentity](../../packages/runtime/src/identity-types.mts) is a correlation
contract for local clients. It adds no persistent tables, remote permissions,
registration or network calls. The [local execution](../local-execution.md)
schema and the host-local project registry remain unchanged.

| Reference | Lifetime and source |
| --- | --- |
| Realm | An isolated collection of hosts and projects. Matching names or remote URLs never join realms. |
| Logical project | Allocate an opaque ID on first enrollment and reuse it on explicitly linked checkouts. A rename preserves the ID. A clone requires confirmation before linking. |
| Checkout | Scope a local registration to its execution host and logical project. Each worktree has its own registration. The registry's existing `projectId` identifies this local root, not the cross-host project. |
| Controller and executor | Reference independently registered hosts in the same realm. They can coincide. A changed host name does not transfer access. |
| Task | One unit of work across handoffs. Workflow importers map each source task once; a workflow containing several tasks does not collapse them. |
| Run and attempt | A run belongs to one task. Every execution attempt gets its own ID. Map existing snapshots from `taskId`, `id` and `attemptId`; keep `commandId` for deduplication. |
| Session | Optional provider reference on the origin host. A task may reference several sessions through separate attempts. Sessionless builds use explicit `null`. Labels, models and room participants are not session IDs. |

For a moved directory, revalidate the local registration before linking it
back to the same logical project. Paths, Git common directories, names, commits
and display labels are observations, never durable project keys. Replacing a
directory must still trigger the registry's existing identity checks.

Importers must resolve all references in a trusted registry and reject conflicting
bindings before accepting a record. The tuple helper only groups records; it
cannot prove ownership, success, authorization or the freshness of a checkout.
