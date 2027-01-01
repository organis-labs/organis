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

## Integration limits

- Windows needs a separate traversal implementation. Linux remains unverified.
- ICU root ordering may differ from Node localeCompare under other locales or
  ICU versions. Native enumeration order determines which entries fit the cap.
- Invalid UTF-8 names produce EILSEQ on the parent. Unmapped I/O errors
  fall back to EIO. An inaccessible startup root prevents launch.
- Paths remain local discovery hints. No projectId, roomId, eventId, sequence
  or provider session is created. Keep identity binding in the existing registry.
- Next, invalidate changed subtrees and compare incremental results with a
  fresh scan. Fall back to a full scan on lost events or truncation.
