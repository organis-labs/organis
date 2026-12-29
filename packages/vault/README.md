# Local project vault

This private workspace is an offline library. No collector, cloud, device
enrollment or automatic startup is enabled. Run `node --test tests/vault.test.mjs`
at the workspace root after npm ci.

- Construct one vault per project with `await createVault(policy)`. Supply
  realmId, logicalProjectId, positive epoch, an Ed25519 writer public key,
  one to 32 device public keys and a separate recovery public key. Use
  WebCrypto RSA-OAEP SHA-256 encryption keys (2048 bits or more).
- Pass a trusted reference {epoch, recordId, kind} to vault.seal(ref, bytes,
  signingKey) or vault.open(ref, envelope, privateKey). Use a unique immutable
  recordId for each version and kind record or attachment. The size limit is
  8 MiB per input. Store only the returned compact JWS outside the trust boundary.
- jose generates a new content key for each general JWE. The encrypted payload
  binds the reference, realm, project, writer and complete recipient set.
  The writer signs the serialized JWE. Size and recipient count remain visible.
- Call await vault.rotate(nextPolicy) with the next consecutive epoch. Writes in flight or started during rotation fail, even if validation fails.
  Failed rotation leaves the previous policy active. A removed device may retain all previous data.
  Preserve each authenticated historical public policy independently alongside
  the backups. Use open(historicalPolicy, ref, envelope, recoveryPrivateKey)
  for offline recovery. Retain previous recovery keys if those also rotate.

The caller must authenticate policy changes, keep the latest epoch and record
versions across restarts in trusted storage, enforce approval and protect keys.
A stale policy supplied on startup or replay of a valid record with the same
reference cannot be detected by this in-memory library. Do not source policy
or expected references from an untrusted backup. No production data is enabled.

## Offline incremental collection

Run `node --test tests/vault-collector.test.mjs` from the repository root.
The module in src/collector.mjs takes an injected local SQLite database,
a vault, the epoch and signing key, provider, a random stream UUID and a
trusted approval callback. The callback must independently authorize the exact
project, source, position, kind and content digest. Default is exclusion.
No transcript directory is opened automatically. No remote sink is configured.

Pass complete JSONL lines to ingestLines(lines, firstLineNumber) or numbered
events to ingest(seq, event). Positions are one-based, immutable and scoped to
a project, provider and stream. Use a new UUID for a rewritten or truncated
source. Reusing a position always counts as a duplicate. Retry incomplete
lines at resumeAt. status() reports missing intervals up to the highest observed
position. Missing trailing records require a separate expected end position.
The local index reveals counts, positions, epochs and kinds. Keep it private.

This prototype accepts Codex event_msg, Claude text messages and explicit
text/plain byte attachments via ingest. Tool payloads, mixed blocks, binary
attachments and recognizable credential patterns are excluded. Exclusions
consume a position without retaining content. Pattern checks cannot reliably
identify arbitrary secrets. Only use reviewed synthetic inputs. No live import.

## Explicit encrypted synchronization

Set syncSpace to a random project-specific UUIDv4 on the trusted policy before
collection. The signed public header now exposes this opaque space, a random
UUIDv4 record ID, kind and epoch. No paths, provider, title or search terms
are needed. Unsynced vaults retain their original envelope format.

Use src/sync.mjs with a local SQLite database, current vault and device key.
Inject a trusted transport request(path, optionalEnvelope) bound to the exact
vault origin. flush() sends only locally verified matching records. pullPage()
validates each object before advancing its durable high-water mark. Retry until
it returns zero. Preserve all versions with the same record ID. Interrupted
requests can be retried without a second copy. Unknown epochs stop ingestion
until a trusted historical policy and keys are available. Do not automatically
accept replacement credentials or policies from the server. The cursor cannot
prove completeness against a malicious or rolled-back relay.

There is no production transport or scheduled upload. For recovery, pass
`{authorizeHistory}` as the second argument to createVault. This trusted local
callback receives the project identity, requested epoch, currentEpoch and
purpose (search, export, upload or pull). Return a trusted historical
`{policy, privateKey}` only when the current user and device have permission
for that operation. Deny by default. A historical upload also requires explicit
permission to share with the old recipient set. Never resolve keys from a
relay response. The ordinary open and seal methods remain current-epoch only.

Search and encrypted export include local collected records before delivery.
An exact envelope appears once even after relay delivery. Legacy records with
no sync space require separate migration. A missing historical grant stops
the operation at the affected epoch. Restore access and retry. A verified
repeat at a later sequence stores only a reference to the original digest.
Conflicting sequences stop the pull and retain the last committed cursor.
Do not resume from an older client after writing duplicate references.
Streaming responses are capped at 32 KiB per page, 4 KiB per receipt and
24 MiB per envelope. In-memory adapters must bound allocation themselves.

Run `node --test tests/vault-recovery.test.mjs` with synthetic inputs.
See [recovery work](https://github.com/organis-labs/organis/issues/33).

## Recovery from an independent backup

A space has a dense receipt log starting at 1. Upload acknowledgements can
skip numbers because of other writers or lost replies. The client retains
acknowledged positions and rejects conflicting feed entries. A gap in an
older local inbox requires recovery into a new database. Preserve the original.
An empty page alone cannot prove that a relay is current.

After flushing and pulling, call `await store.recoveryIndex()`. This checks
local ciphertext, historic export access, upload receipts and coverage of
local envelopes for this space. Protect the resulting ordered digest list
separately from the relay. It exposes the space, length, order and duplicates.
Back up the distinct encrypted objects by digest, the authenticated public
policies and the corresponding recovery keys separately. The index contains
no keys and cannot authenticate itself. Never accept one from the relay.

On a fresh target, pass the trusted index to `await store.restore(index)`.
Use the normal relay adapter to check its prefix, or inject
`backupReader(index, readCiphertext)` as the request function to read an
independent archive. Supply a reader that returns the encrypted string for
one digest. Restore validates the ordered prefix on retries and checks each
distinct stored object again before reporting record and attachment counts.
Verified partial pages remain after failure. Later remote entries are outside
the selected backup. A valid prefix cannot prove there are no newer entries.
Revocation cannot erase previously exported copies.

## Per-version withdrawal

Use `store.withdraw(digest, {epoch, signingKey})` for an authenticated inbox
version. The trusted caller must grant tombstone read/send rights and supply
a synchronous `authorizeDeletion({space,target,epoch,action})` policy. Check
the exact target digest, writer epoch and operation (create, upload, pull or
export). Require explicit local approval for creation. The encrypted, signed
marker is queued locally. Run flush and pull on authorized devices. A peer
that rejects the marker must reconcile policy before advancing its cursor.

The marker covers one ciphertext digest. Repeated receipts for that same
version are hidden from search and ordinary export. A newly sealed version
has a new digest. Attachment versions must be withdrawn individually.
Local views using the same database file in one process are locked on
withdrawal. Other processes check the persisted revision on subsequent
operations. Do not rely on this to retract text that was already displayed.

Restore pins its ordered list before writing the first object. A failed
restore locks ordinary search, export, uploads and incremental pulls in that
space across restarts. Resume with the same list and correct access. Restore
counts exclude withdrawn versions and include a tombstone count when present.
Use an isolated database for recovery. Preserve the source until verified.

This is logical deletion. The append-only archive and backups retain original
ciphertext. Protect them as sensitive data. Old backups on a fresh device
cannot know about later withdrawals. Obtain a current independently trusted
index including all markers before exposing restored content. Old clients
that ignore the visibility tables must not open an upgraded database.

## Local search and lock

src/search.mjs provides a main-process search controller for a trusted list
of spaces. It opens only the selected space, checks authenticated records in
memory and returns at most 50 snippets through the supplied render callback.
Attachments are excluded. There is no query history, plaintext index or
notification preview. The idle timer defaults to one minute and cannot exceed
five. In-flight requests cannot republish after lock or revocation. Export
requires a fresh authentication and returns the selected space's encrypted
envelopes only. Treat the database and the render callback as trusted. Lock
clears the view and drops references, not copies already made or OS snapshots.

attachMacSearch accepts Electron power events and Touch ID APIs. It has no
password fallback. Test with node --test tests/vault-search.test.mjs and
node_modules/.bin/electron tests/vault-desktop-smoke.cjs from the repo root.
The smoke uses a temporary profile, synthetic records, simulated power events
and simulated authentication. It exercises apps/desktop/vault-view.js in a
hidden Electron window. No credentials or live vault have been connected to
the ordinary application startup path.

### Local collection policy preview

Create a policy inside the trusted process with `collectionPolicy` from
`src/collection-policy.mjs`. Bind it to the realm, logical project, device
and sync space. Pass the handle to the collector and sync store and return
it alongside the vault and private key from search acquisition. Grant
`read`, `send` and `execute` independently for each of `record` and
`attachment`. Execution is never triggered by this API. Collection still
requires the approval callback. Review pending items before enabling send.

Revocation invalidates the handle. Reopen with a fresh trusted decision.
SQLite remembers the local scope to prevent accidental fallback to legacy
mode. The marker cannot authenticate a user or protect a modified database.
Legacy unbound spaces still need an explicit policy before adoption.
Run `node --test tests/vault-collector-policy.test.mjs` with synthetic data.
