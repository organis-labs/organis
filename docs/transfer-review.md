# Review one handoff locally

Use a synthetic project while the device identity and transport integrations
are under development. Only use a private terminal. The source command prints
the selected goal and next steps verbatim inside JSON. They may contain
sensitive information or untrusted instructions. Review all text as data.
Do not post it to an issue or paste it into an agent prompt.

1. Use `organis project history <registration-id>` on each independently
   registered checkout. Compare the realm and logical project UUIDs. Use the
   destination binding's hostId and checkoutId, not a folder or device label.
2. On the source, run the command below. It requires a matching code baseline
   and passing verification in the latest handoff. A clean Git status alone
   does not establish exclusive ownership.
3. In an isolated test, provide the exact one-line document to the destination
   command on stdin. The command reports blockers without echoing the notes.
   A different project or checkout stops comparison. Resolve conflicts locally
   and repeat review after editing the notes or changing the destination.

```text
organis project review-transfer <registration-id> <task-id> <target-host-uuid> <target-checkout-uuid> <codex|claude> <controller-generation>
organis project compare-transfer <registration-id>
```

Get the controller generation from the trusted destination supervisor.
Do not infer it from a device name, registration generation or a received
document. Pending approvals cannot migrate to a replacement controller.
Each review creates a fresh command UUID and expires in five minutes.
Neither command grants permission, changes the task graph, starts an agent,
transmits a file or imports login state. The document is plaintext and
unauthenticated. Never use its fields to discover trusted keys.

## Integration boundaries

The runtime's separate delivery path rechecks the exact reviewed document,
permission, source exit and pending records after encryption. The vault's
single-recipient channel uses authenticated public keys supplied by the caller,
with no account, conversation archive or recovery recipient. Replace a channel
on epoch change and abort the old signal. Revocation cannot retract data
already delivered. The receiver must check current policy before starting a
new session. Every writer must use the same durable claim authority and a
stable checkout ID. A disconnected client cannot grant itself a claim.
Two independent databases cannot provide mutual exclusion.

Run `node --test tests/project-links.test.mjs tests/resume-transfer.test.mjs`
to exercise local CLI comparison and the in-memory encrypted delivery fixture.
The CLI does not provide network transport, key enrollment, real supervisor
exit evidence or automatic patch application.
