# Local project discovery

This optional Unix prototype is independent of the Node runtime and packaging.
From the repository root, use Node 24.22.2 and the engine lockfile (tested
with Rust 1.82 on macOS arm64).

```sh
(cd engine && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked && cargo build --locked --release)
node --test tests/rust-discovery.mjs
```

The explicit test command keeps Rust out of the default npm test glob. It
creates disposable trees, checks full responses against Node discoverProjects,
then reports five warm-run medians including stdio transport for Rust. Creation,
cleanup and process startup are outside the timings. No speed threshold applies.

## Protocol

Launch `engine/target/release/organis-discovery /absolute/approved/tree`
once per trusted directory. The launcher must approve the resolved destination
of any root alias. The process pins that directory and accepts only the startup
path or its canonical path, checking device and inode again on each scan.
Child traversal uses directory-relative opens with O_NOFOLLOW. A preview can
become stale during mutation. Revalidate before registration or execution.

Send one JSON-RPC 2.0 object per UTF-8 line (64 KiB including newline).
Allow one outstanding scan. To cancel, send the second line before completion.

```json
{"jsonrpc":"2.0","id":1,"method":"discoverProjects","params":{"input":"/absolute/approved/tree"}}
{"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":1}}
```

Success returns root, candidates, skipped and truncated in result. The scan
counts all entries across directories, stops on entry 50,001, and checks
markers through depth 8. It never reads marker contents. Invalid or unapproved
input yields -32602 (INVALID_ARGUMENT), overlap -32000 and cancellation -32800
without partial results. Cancellation is cooperative between entries and around
sorting. It cannot interrupt blocked filesystem calls. EOF drains the active
request. Batches are unsupported.

## Incremental refresh and change detection

```json
{"jsonrpc":"2.0","id":2,"method":"refreshProjects","params":{"input":"/absolute/approved/tree"}}
{"jsonrpc":"2.0","id":3,"method":"refreshProjects","params":{"input":"/absolute/approved/tree","waitMs":3000}}
```

The first refresh returns a baseline with `changed: true`. Each later response
compares its complete `preview` with the last successful refresh on the same
connection. A standalone `discoverProjects` always scans from scratch and
does not advance this baseline. Cancellation leaves the baseline intact.

`waitMs` defaults to zero and accepts integers through 30000. A positive
value polls immediately and then sleeps up to 200 ms between scans until the
preview changes or the wait expires. Scan time can extend the deadline.
Reissue after a response to keep watching. Idle processes do no polling.
The observable change is a difference in candidates, skips or truncation.
Edits to file contents, changes entirely inside excluded trees and changes
reverted between polls need not generate a response.

Each poll opens all reachable directories relative to their parents. Device,
inode, mtime and ctime determine whether to reread a listing. Cached positions
preserve native traversal order and charge even ordinary files against the
global budget. Only stable, reachable listings enter the next index.
Truncation forces a cold refresh next time. A full rebuild every 32 polls
limits stale reuse on coarse timestamp filesystems. Use a fresh scan when
timestamp reliability is unknown. Neither mode is an atomic snapshot.

`stats.reread` and `stats.reused` count directory cache misses and hits on the
last poll. Refresh still pays for directory opens, metadata, sorting and
sending the entire preview. A directory-heavy tree may see little benefit.

The benchmark replaces one of 500 .git directories with a marker file per
round, holding the entry count at 50,000. It also tests Node with a larger
opendir buffer and a test-only readdir substitution. The latter materializes
a complete directory before the budget check, so it can use excessive memory
on unbounded input. Compare timings on the same host with warm caches.

## Integration limits

- Windows needs a separate traversal implementation. Linux remains unverified.
- ICU root ordering may differ from Node localeCompare under other locales or
  ICU versions. Native enumeration order determines which entries fit the cap.
- Invalid UTF-8 names produce EILSEQ on the parent. Unmapped I/O errors
  fall back to EIO. An inaccessible startup root prevents launch.
- Paths remain local discovery hints. No projectId, roomId, eventId, sequence
  or provider session is created. Keep identity binding in the existing registry.
