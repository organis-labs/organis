# Review local summaries

The optional runtime helper `localSummary` accepts up to eight literal
excerpts selected by the trusted host. Require a local AI plan or review
grant with no writes and an exact read entry for each source. The host
must resolve aliases, inspect the selected bytes, and approve the exact
serialized prompt data and scope digest. A path label does not establish
provenance. Check approval again after inference. The adapter receives
only the selected text and style. Secrets embedded in text remain sensitive.

The result is a candidate for human review. Never treat a summary as an
approval, tool call, verification receipt or permission to resume. Provide
a trusted isolated adapter with cancellation and a deadline. The library
does not implement an OS sandbox.

## Assigned reviews

After an approved claim and successful budget activation, use this path
once for a planned `local-ai` review or planning task. Both generic launch
methods reject the grant before invoking any caller-provided launch code.

```js
const {candidate} = budget.launchSummaryAssigned(
  lease, claims, request, attempt, selection, {style, approve, infer, signal}
);
const result = await candidate;
```

Use an empty argument list and no checkout. The trusted host must choose
the adapter for the approved model, verify provenance, and supply a
deadline and cancellation signal. The adapter receives serialized excerpts
and style plus a separate cancellation signal. Host signal properties and
custom cancellation reasons stay local. Cancellation rejects the pending
candidate even when an asynchronous adapter ignores the stop. A synchronous
adapter still has to yield to the event loop for cancellation to run. The
runtime checks the same frozen approval proof at preparation, immediately
before the final launch checks and after inference. Supply a synchronous
read of live consent, without prompting or network access inside the lock.
A failed confirmation consumes the prepared request. A later approval
requires fresh preparation. Time spent confirming counts against the
reservation and execution claim. It rejects
a result if the claim was cancelled, the lease expired, the plan stopped
or the approved scope changed. Keep the reservation until verified exit
and settle actual usage even if the result was rejected. A resolved or
rejected candidate promise is insufficient proof of termination.

## Optional on-device fixture

On a supported Mac with the system language model already available and
a Swift SDK with FoundationModels token counting, run these commands:

```sh
scratch=$(mktemp -d)
xcrun swiftc -parse-as-library -D CHECK_SUMMARY_MAPPING scripts/local-summary.swift -o "$scratch/mapping"
"$scratch/mapping"
xcrun swiftc -parse-as-library scripts/local-summary.swift -o "$scratch/summary"
node scripts/smoke-local-summary.mjs "$scratch/summary"
```

The mapping check requires no inference. The default build keeps the same
instructions as the Ollama adapter. To evaluate sentence assignment instead,
compile a separate executable and run the same assigned trial:

```sh
xcrun swiftc -parse-as-library -D GUIDED_SUMMARY scripts/local-summary.swift -o "$scratch/guided"
node scripts/smoke-assigned-summary.mjs "$scratch/guided"
```

Do not pool these results with the matched-prompt model comparison.
In structured mode the guided Swift
fixture numbers the selected sentences (up to 64) and uses guided generation
to request one index per role. Only the local renderer inserts evidence.
Repeated, missing and out-of-range choices cannot assign a role. Every
unassigned sentence appears under `Unclassified` for review. The renderer
preserves source text, including any misleading instructions in it. Treat
the entire result as untrusted data. This is an extractive checklist for
short handoffs, not a way to reduce long histories.

To exercise the assigned path with the same freshly compiled, reviewed
helper, run this separate integration check on macOS:

```sh
node scripts/smoke-assigned-summary.mjs "$scratch/summary"
```

It cancels one owned helper after spawn, then runs twelve synthetic
summaries using both styles. Each trial pins the executable digest,
uses an empty temporary working directory and passes only a language
setting in the child environment. It checks that early stop receipts
fail, waits for the expected exit and stream closure, and verifies
settlement in a disposable database. The helper launches no children.
This check covers the Swift helper only. System model services remain
under OS control. The temporary directory is not a sandbox.

Capacity, quota and settlement amounts are fixture values. The output
contains model token counts, generation times and literal checks, with
no candidate text. Costs remain unknown. A successful process exit does
not clear a quality hold.

This manual test uses three fixed synthetic handoffs and two prompt styles
on the same model. The fixture starts a new process per trial with no tools,
a minimal environment and a 45-second timeout. It never reads project data.
Token counts measure prompt and answer text separately using the system
tokenizer. In guided structured mode the output count measures the generated
assignment JSON, excluding the locally rendered checklist. Prompt counts
exclude any system-supplied schema or instructions. Duration includes
generation and local rendering. Neither value is a billing receipt.
Real-device inference is outside the regular test suite.

## Bind independent reviews to measurements

Keep each original `localSummary` result in trusted local storage. For the
manual fixture, split each output row into `{style, ...candidate}` and
use `style` as the label. For model comparisons assign stable public aliases.
Show each candidate with its ID to an independent reviewer. Record the ID
at review time and keep the reviews separate from the model output.

```js
import {summaryReviewId, reviewedSummaryCases} from './packages/runtime/src/local-summary.mjs';

// At review time, for each {label, candidate}:
const id = summaryReviewId(label, candidate);
// Later, join saved candidates with reviews in any order.
// Each review has exactly {id, ratings, unsupported, costMicros}.
const input = reviewedSummaryCases(candidates, reviews);
```

Send only `JSON.stringify(input)` to the comparison command. The helper
matches the alias, evidence digest, answer and usage, then copies the
original measurements and drops the answer and review ID. Missing or
duplicate reviews and changed results fail the join. Keep IDs private.
They detect accidental mismatches and do not prove identity or origin.
The CLI also accepts manually assembled input and cannot verify its source.

## Offline comparison

Independently review the same ordered facts for each candidate, such as
completed checks, outstanding blocker, next action and safety restriction.
Count added claims without supporting evidence separately. Feed one JSON
object to `organis project compare-summaries --json` on stdin. For example:

```json
{"cases":[{"evidence":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","trials":[
  {"label":"brief","ratings":["correct","omitted"],"unsupported":0,"inputTokens":60,"outputTokens":25,"durationMs":900,"costMicros":null},
  {"label":"structured","ratings":["correct","incorrect"],"unsupported":1,"inputTokens":72,"outputTokens":32,"durationMs":990,"costMicros":null}
]}]}
```

The offline scorecard accepts up to 4 MiB of UTF-8 JSON. Compact JSON fits
100 cases with 16 trials per case and 128 ratings per trial. This limit
applies only to the review data. Model excerpts still have a separate
64 KiB limit including the serialized style and envelope.

Group only trials with identical evidence digests. Every case must contain
the same distinct labels and each trial in a case must use the same rubric.
Use aliases instead of account names. Only include measured costs in millionths
of the same currency. Unknown cost must be null and makes the corresponding
total unknown. Never supply raw notes, summaries, credentials or private paths
to this command. It aggregates the supplied judgments without invoking a model
or selecting a winner.

## Optional synthetic Ollama trial

Use a trusted, isolated local Ollama service with an already installed model
and outbound access disabled. Confirm the tag points to local weights. A
loopback address and tag alone cannot prove where a service processes data.
This manual command starts six inferences and may use GPU resources.
Replace the example tag with the exact installed name and tag.

```sh
node scripts/smoke-ollama-summary.mjs --synthetic-local-only example:local
```

The command posts only the three built-in synthetic examples in both styles
to the [generate endpoint](https://docs.ollama.com/api/generate) on
127.0.0.1 port 11434. It accepts no excerpts, credentials or server URL.
It never downloads a model, follows a redirect or chooses a fallback.
The client writes no temporary files. Inspect server retention separately.

Each request has a 45-second deadline. Incomplete, truncated or mismatched
responses discard the batch. Closing a client connection does not confirm
server-side termination. Inspect the server before retrying. Use the same
independent review process as above, naming each model and style with a
distinct alias. Keep costs null unless independently measured. Duration
uses server total time, which may include loading. Tokenizers and timing
boundaries differ between providers. Neither the fixture tests nor the
model output establish correctness or permission to run a task.

## Review two synthetic batches offline

Retain two complete six-row fixture outputs locally as `a.json` and `b.json`.
Record which adapter produced each batch separately. The following commands
use jq to combine JSON without interpolating model output into shell commands.

```sh
jq -n --slurpfile a a.json --slurpfile b b.json '{a:$a[0],b:$b[0]}' |
  node scripts/review-summaries.mjs prepare > review.json
# Independently fill only ratings, unsupported and costMicros in review.json.
jq -n --slurpfile a a.json --slurpfile b b.json --slurpfile r review.json \
  '{a:$a[0],b:$b[0],reviews:$r[0]}' |
  node scripts/review-summaries.mjs score
```

Treat answers as untrusted text. Compare each with its source, checking the
completed work, blocker, next step and restriction. Mark each as `correct`,
`omitted` or `incorrect`. Use an integer count for unsupported additions,
including zero. Leave unknown costs null. The sheet hides timing and model
aliases, but wording may reveal the source. Do not distribute the sheet.

Scoring checks the original answer, measurements and evidence against the
review ID. The report counts missing or incorrect facts by criterion. A gap
or unsupported addition sets `hold` for that alias and style. Even a clean
report requires human review. No result authorizes delegation, replays a
failed trial or sends evidence to an external model.

## Check field assignment on shuffled examples

The original three handoffs follow the requested checklist order. A model
can copy each sentence into the next slot without understanding its role.
Run a separate six-case check in Korean and English using the same adapter
and setup as above. Choose one command per adapter.

```sh
node scripts/smoke-local-summary.mjs "$scratch/summary" --holdout
node scripts/smoke-ollama-summary.mjs --synthetic-local-only example:local --holdout
```

These commands use only the structured style. They output a report instead
of candidate text. Each case has four distinct reference sentences. The
model sees them in shuffled order without the answer key. The report counts
literal sentences present anywhere (`verbatim`) separately from exact matches
under the correct heading (`matched`). It accepts reordered checklist lines,
but duplicate headings, extra statements or role mismatches set `hold`.
Unrecognized formatting and paraphrases can also fail this strict check.
Inspect the report even if the process exits successfully. Exit status only
indicates whether the trial completed. This test cannot authorize a handoff.
Treat model-assigned roles as untrusted and check the original task state
before any resume, retry or release.

## Compare coverage and generation time on the same six cases

Replace `--holdout` with `--paired` in either command above. This makes
twelve local calls, structured first and brief second for each example.
The report joins the styles by evidence digest, rejects missing or duplicate
results and omits all answer text. It lists adapter measurements per example
and sums them by style. Costs stay unknown (`null`). Apple measures generation
time and Ollama reports total request processing time. Tokenizers differ.
Compare styles within the same adapter. Fixed order, warmup and caching can
bias timings.

A brief has no required headings, so its role score is null. Its verbatim
count measures exact sentence reuse only. A paraphrase may preserve meaning
and still score zero. A structured failure or incomplete literal coverage
in a brief sets `hold`. Neither style can authorize an action. If a trial
fails, select a different reviewed local model explicitly and run the same
fixture again. No automatic retry or external fallback occurs.

## Separate bilingual follow-up set

After testing the original six shuffled cases, evaluate the same compiled
helper on a second set of six synthetic handoffs. These include a finished
step alongside a pending step, conditional actions and preservation rules.

```sh
node scripts/smoke-assigned-summary.mjs "$scratch/guided" --followup
```

This starts a separate cancellation check and twelve trials. No file or
custom prompt is accepted. Case IDs ko4–ko6 and en4–en6 identify this set.
The scorer rejects a mix of original and follow-up evidence. Report both
sets separately. A sentence can be present but assigned to the wrong role.
Check each structured mismatch and the brief coverage before interpreting
the combined hold. These fixtures never authorize a handoff.
