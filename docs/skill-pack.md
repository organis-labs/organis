# Local skill pack rehearsal

This module exercises [#44](https://github.com/organis-labs/organis/issues/44)
with a private SQLite database and synthetic, product-owned templates. Run
`node --test tests/skill-pack.test.mjs` from the repository root. Tests generate
an ephemeral Ed25519 key pair and remove their temporary directory on exit.

## Trust and inputs

The trusted caller supplies a device UUID, an OS, a tool and positive integer
tool API level, plus a pinned Ed25519 public key. The database belongs to
one trusted local profile. Device IDs are private and never enter the signed
package. The module does not discover devices or keys.

The test fixture shows the wire format. The whole package is a compact UTF-8
JSON object with exactly two fields, `manifest` and base64 `signature`.
Sign the UTF-8 bytes of `JSON.stringify(manifest)` with Ed25519. Key order
matters. The maximum package size is 64 KiB. The manifest contains:

- `schema` = `organis-pack-v1`, `id` = `review-basics`, `source` = `organis-fixtures`,
  `license` = `CC0-1.0`, and `redistributable` = true. These are fixture
  declarations only. Verify provenance and distribution rights independently
  before extending the catalog.
- A positive integer version, supported OS list, tool and minimum tool API.
- Explicit requested permissions and a list of template IDs, exact built-in
  content and its SHA-256 digest. The fixed vocabulary excludes custom paths,
  account metadata, histories, private instructions and executable code.

## Review, activation and recovery

1. Call `skillPackStore(db, target).review(bytes)` on the selected package.
   Keep the store and ticket inside the same trusted process. The review shows
   the verified manifest, target, exact package digest, previous digest and
   newly requested permissions. No template is installed during review.
2. Call `store.report(ticket)` to compare the reviewed version to that
   device and tool's current slot. Applied items must belong to the exact
   reviewed version and have identical content. Missing and unexpected items
   are reported separately.
3. Only in response to an explicit user decision call
   `store.install(ticket, { approve, reread })`. The trusted synchronous
   approval callback must show the target, provenance, version, digest,
   requested permissions and additions to the reviewer and return literal
   true only on approval. Never auto-approve an update. The caller must bound
   and safely reopen the selected source for the synchronous reread callback.
   A replaced file, invalid signature, changed installed base or non-increasing
   version aborts the attempt. The one-use ticket is consumed even on failure.
4. A single SQLite transaction replaces the slot and its projected items
   and checks the result before commit. A failure rolls back both changes.
   After an interruption, reopen the store and review again before retrying.
   To repair a damaged projection, review an independently signed newer version.

The simulated projection stays in SQLite. Permission names are display metadata
and grant no rights. This rehearsal never writes to provider directories,
touches private overrides, transmits a bundle, or executes a skill. It does
not implement real device rollout, trust-root migration, database rollback
detection or a production approval UI.
