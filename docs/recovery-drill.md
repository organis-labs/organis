# Rehearse recovery without the source

Run `node scripts/recovery-drill.mjs` in a development checkout. It uses
only generated keys, a simulated relay, 100 synthetic notes and one 88 KiB
text attachment. It does not read existing accounts, vaults or backups.
The source runs in a separate process with only the public recovery key.
After it exits, the coordinator stores the encrypted objects in SQLite,
checks their hashes, saves the signed checkpoint separately and registers
it with two simulated authorities using separate signing keys and SQLite files. Only the test coordinator holds the
recovery private key. Temporary storage is removed on exit from the drill.

The first restore deliberately withholds the attachment on the second page.
The target must retain its first 100 positions while refusing normal pulls
and search access. On separate reopens, the drill disconnects the second
authority and then attempts a downgrade to the first authority alone. Both
attempts must stop before reading backup bodies, preserve all 100 positions
and keep search locked. With both authorities back, it supplies the attachment,
checks the restored counts and reopens the database again. It compares every
decrypted note and the attachment digest, denies one simulated unlock, then
searches for the final note with a fresh approval and clears the view.

The JSON report contains aggregate measurements only.

- `missingAttachment` must remain unverified even inside the time limits.
  `afterRetry` covers all attempts through successful search and locking.
- `interrupted` counts failed witness exchanges and backup reads during the
  two blocked retries. Check for zero reads and 100 retained positions.
- `lossWindowMs` measures the age of the last included input at the simulated
  incident after checkpoint publication. It does not count lost records.
- `within24h` and `within48h` require verified recovery and test the recovery
  point and elapsed recovery time respectively. Check both fields. A zero
  exit status alone does not establish that the targets were met.
- `uploadDelayMs` runs from the start of attachment collection through
  acknowledgement of the batch by the simulated relay. `searchMs` covers
  the final search after unlock. Neither measures network performance.
- `unlocks` counts simulated authentication decisions. Three approved attempts
  still cannot access incomplete data. A cancellation is not a missing file.

All stores are on one machine. The drill excludes device provisioning,
physical key recovery, real backup cadence and off-site transfer. Repeat
those checks separately before relying on any production recovery target.

The drill opts into local queue timing. In `sourceUpload`, `queueMs` is the
last attachment's wait after local collection and `durationMs` covers the
individual upload attempt. The batch measurement `uploadDelayMs` also includes
collection work. The recovery target has no upload sample of its own.

## Resume a task while the requesting device is offline

Run this separate synthetic test from the checkout root:

```sh
node --test --test-name-pattern="recalled evidence" tests/worker-recovery.test.mjs
```

The test saves a failure followed by a successful check. It recalls the
superseded failure and keeps the latest decision as the plan. A simulated
critical memory reading triggers an encrypted checkpoint. The first transfer
fails, so the source retains its reservation. After a successful retry and
confirmed source exit, a single successor Worker opens the temporary project
database read-only and verifies the task, event, excerpt and previous result.

The requester closes its SQLite connection before the Worker starts. On
reopening, the first attempt to fetch the missing completion fails. The gap
survives another restart. A late result from the source attempt leaves the
successor unconfirmed. Only the successor's completion fills that gap.
A duplicate produces one generic notification, and opening it requires a
fresh permission check.

The test harness connects the components and supplies the event feed. It uses
one machine, a local Worker thread and a temporary requester database. It
does not contact an AI provider, trigger real memory exhaustion, send a push
notification or verify a phone UI.
