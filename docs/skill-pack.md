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
   newly requested permissions. The ticket's frozen `current` inventory comes
   from the same read transaction as the installed package. No template is
   installed during review.
2. Call `store.report(ticket)` to compare the reviewed version to that
   device and tool's current slot. Applied items must belong to the exact
   reviewed version and have identical content. Missing and unexpected items
   are reported separately. Reports use `unexpectedCount` in place of the
   former `unexpected` name list. Local names and content stay private.
3. Only in response to an explicit user decision call
   `store.install(ticket, { approve, reread })`. The trusted synchronous
   approval callback must show the target, provenance, version, digest,
   requested permissions and additions to the reviewer and return literal
   true only on approval. Never auto-approve an update. The caller must bound
   and safely reopen the selected source for the synchronous reread callback.
   A replaced file, invalid signature, changed installed base or non-increasing
   version aborts the attempt. A change to projected items also requires
   fresh review, even if the signed bundle has not changed. The comparison
   checks the state at installation, not intervening edits later undone.
   The one-use ticket is consumed even on failure.
4. A single SQLite transaction replaces the slot and its projected items
   and checks the result before commit. A failure rolls back both changes.
   After an interruption, reopen the store and review again before retrying.
   To repair a damaged projection, review an independently signed newer version.

The simulated projection stays in SQLite. Permission names are display metadata
and grant no rights. This rehearsal never writes to provider directories,
touches private overrides, transmits a bundle, or executes a skill. It does
not implement real device rollout, trust-root migration, database rollback
detection or a production approval UI.

## Inspect a device after restart

Call `store.inventory()` on the trusted device and tool store. The read transaction
checks the installed signature and compares the signed items with projected
content. It needs neither a review ticket nor the original package file. A null
version means the slot is empty. Check compatibility separately from the lists
of matching, missing and changed items. Only a count is returned for unexpected
rows to keep local names private. A signature or slot mismatch aborts inspection.
Inspection never repairs a slot or installs a package.

## Terminal review

The CLI supports the same fixture catalog in a separate, local SQLite
profile. Use a new directory under a trusted private parent. Obtain the
public key independently of the package. Supply the Base64 encoding of
its DER SubjectPublicKeyInfo. Never pass private key material.

```sh
organis pack init "$PROFILE" "$PUBLIC_SPKI"
organis pack review "$PROFILE" codex 2 "$PACK"
organis pack apply "$PROFILE" codex 2 "$PACK"
organis pack inventory "$PROFILE" codex 2
```

Both paths must be absolute. The example assumes tool API level 2. Use
the actual API level for the selected tool. The CLI uses the current OS.
Initialization creates a local test device UUID and pins the public key.
It refuses to reuse a directory. Protect the profile with the local user
account and private filesystem permissions. On Windows, configure the
parent directory ACL before initialization.

Review and inventory open the profile read-only. Compare the signer
fingerprint with your independent reference. Check the target, source,
license, version, item hashes and requested permissions. Apply repeats the
review in a terminal, asks for the displayed phrase and reopens the selected
file before committing. A negative response or a noninteractive input
cannot approve an installation. Review again after any change. Treat the
device UUID as private when sharing diagnostic output.

### After an interrupted installation

Stop other writers. Keep the entire private profile together, including any
SQLite journal. Never remove the journal manually. If read-only inventory
cannot open the profile after a crash, explicitly run the following command
on that device with its tool and API level.

```sh
organis pack recover "$PROFILE" codex 2
```

This opens the existing database read-write so SQLite can roll back an
unfinished transaction. It checks database consistency and the selected
tool's inventory against the pinned signer. It never approves, installs
or exports a package. Check the reported version before deciding whether
to review a newer package. A commit may already have finished before the
application quit. Repeating recovery does not replay an approval.

Exit 0 indicates consistent inventory for the selected tool, including an
empty slot. Exit 1 signals incompatible or mismatched items. Exit 2 means
the profile could not be verified. Preserve damaged profiles for inspection.
Existing CLI profiles must contain both inventory tables. Reopening one
through the runtime requires `skillPackStore(db, target, { initialize: false })`.
Recovery cannot detect a coherent rollback of the entire database or replace
a missing trust anchor. Check other tools and devices separately.

Only the test profile changes. The CLI does not enroll a physical device,
edit an agent configuration, or install files into a tool directory.

## Compare profiles against the same selection

Run this command separately on each device with its own initialized profile,
the actual tool API level and the same independently obtained signed package.

```sh
organis pack compare "$PROFILE" codex 2 "$PACKAGE"
```

Compare the returned package digests first. Each report covers one local
SQLite profile. It omits device IDs, paths, signer information and template
text. Keep track of which device produced each report locally. The command
never contacts another device, installs templates or requests approval.

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | `matched` | The exact signed package and all installed rows match. |
| 1 | `empty` | No signed package is installed. |
| 1 | `update` | The installed version is older. Review before applying. |
| 1 | `newer-installed` | The installed version is newer. Do not downgrade. |
| 1 | `version-conflict` | Different signed bytes share a version. Check the source. |
| 1 | `damaged` | The package matches but the local rows differ. |
| 2 | Error | Check the profile, signature, file and target compatibility. |

`matching`, `missing` and `changed` describe requested templates. A match
requires an intact row from the installed signed catalog. `excluded` lists
installed catalog IDs outside the selection, even if their rows are missing.
Only a count is shown for unexpected local rows. `compatible` describes the
installed package and is null on an empty profile. Matching individual rows
does not establish that permissions and versions agree. Use `verify` separately
to check exported files.

## Export the approved templates

After applying a pack to the isolated profile, run the following with the
same tool and API level. The original package file is no longer required.

```sh
organis pack export "$PROFILE" codex 2
organis pack verify "$PROFILE" codex 2
```

The CLI rechecks the signature, platform, API level and installed content.
Export stages one directory per signed template with a single UTF-8
`SKILL.md`. The output directory is relative to the profile and named
`<tool>-<package-digest>`. The digest identifies the signed input. The
generated Markdown includes local formatting and is verified by regenerating
the expected bytes. No profile identifier, local path or credential is added.

Verify does not write files. Both commands return 1 for a missing, changed
or unexpected entry, and 2 for an invalid selection or unsafe root. Unknown
entries are counted without printing their names. Export leaves existing
snapshots untouched. An interrupted export can leave a private staging
folder. A new attempt uses a separate staging directory. Keep the profile
under a trusted private parent outside any tool discovery paths. Each
version remains separate. No live skill is activated or rolled back by
these commands.

## Check Codex discovery on macOS

Run the optional smoke test with a trusted native executable. Shell wrappers
that depend on the current home directory cannot be used.

```sh
node scripts/smoke-pack-codex.mjs "$NATIVE_CODEX"
```

The script generates a disposable signer and two overlapping selections.
It uses separate temporary home, Codex and working directories. It asks
fresh app-server processes for the skill list over standard I/O. It checks
the following states by name, source path, scope, description and enabled flag:

1. An export alone contributes no discoverable templates.
2. Copying the first selection into the temporary profile enables both items.
3. Disabling one item in local configuration leaves one enabled.
4. Swapping in the second selection preserves the opt-out for the shared item.
5. Restoring the first directory restores the original names and preserves
   the exact local configuration.

This exercise copies and restores files only in the test directory. It does
not run a model turn or install into a personal profile. A successful discovery
probe does not extend the supported Codex execution or approval version range.
