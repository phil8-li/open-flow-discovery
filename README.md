# Open Flow Discovery

Open Flow Discovery checks an event log against rules you write; it does not discover a process or work out the rules for you.

Release engineering teams need to know which test and review preceded each deployment. A warehouse needs to know whether every reseal followed a fresh scan and weighing.

**The problem in short.** A review, then an edit, then a publish. The review approved an older version, so it does not count for that publish. This package finds such cases, names the events that count, and says `"unknown"` when missing data or tied timestamps could change the answer.

To see it visually, clone the [repository](https://github.com/phil8-li/open-flow-discovery) and open `demo/index.html` in a browser, or run `node demo/serve.mjs`. Choose **Simulate an edit** and watch the earlier review stop counting.

**Status (2026-12-31):** Version `0.6.1` reference implementation (unreleased on `main`; `v0.3.0` tagged). The package sets `"private": true` and is not published to npm. A static product site lives under `site/` and the interactive demo lives under `demo/` (staged together by `site/stage.mjs` for planned GitHub Pages canonical `https://phil8-li.github.io/open-flow-discovery/`, pending Pages enablement).

## Check your own file (CLI quick start)

Requires Node.js 22.12+ or 24 (or a browser for the JS API). Zero runtime dependencies, accounts, or paid APIs.

Install the packed tarball into any folder (no npm registry availability is implied):

~~~sh
npm install /absolute/path/to/open-flow-discovery-0.6.1.tgz
~~~

**Before your first command — three rules that save time:**

1. **`flow-check` always reads from stdin (`< file`), never a positional filename.** Passing `flow-check file.csv` exits `2` (`Invalid arguments`). Use `npx flow-check ... < your-file.csv` (or `node node_modules/open-flow-discovery/cli.js ... < your-file.csv`).
2. **Understand `--complete`, `completeness`, `status`, and `recorded`:**
   - **Without `--complete` (the default for CSV, XES, and OCEL):** `report.completeness` is `"unknown"`, every check has `status: "unknown"`, and `totals.gap` is `0` — even when a review is visibly missing — because the tool will not certify a pass or gap unless you say no rows are missing from the export.
   - **With `--complete`:** `report.completeness` becomes `"attested"` (meaning *you* declared the file complete, not that the tool proved it), and checks report `"observed"` or `"gap"` (staying `"unknown"` only when tied timestamps make order ambiguous).
   - **With `--explain`:** stdout wraps `{report, explanation}` with human-readable `sentence` text, 1-based line numbers, and `explanation.cases[].checks[].recorded` (`"observed"` or `"gap"` for what the present rows say even when `--complete` is omitted, or `null` on a timestamp tie). Raw `report.cases[].report.checks[]` does **not** include `recorded`.
3. **Quote `";"` and `"|"` in your shell** when passing `--delimiter`, or the shell treats them as command separators.

Run your first check on a CSV file using the built-in `release-review` preset (`review` required before `publish`, reset by `edit`):

~~~sh
npx flow-check --format csv --preset release-review --complete --explain < your-file.csv
~~~

### Your file → your flags

| Your file | Command & flags | Notes |
| --- | --- | --- |
| Comma CSV (`.csv`), standard headers | `npx flow-check --format csv --preset release-review --complete --explain < file.csv` | Matches `case`/`case_id`/`case id`/`caseid`/`case:concept:name`, `activity`/`step`/`event`/`concept:name`, `timestamp`/`time`/`time:timestamp` (case-insensitive). |
| Semicolon CSV (European spreadsheets) | `npx flow-check --format csv --delimiter ";" --preset release-review --complete --explain < file.csv` | Always quote `";"`. Delimiters are never guessed. |
| Tab-separated (`.tsv`) | `npx flow-check --format csv --delimiter tab --preset release-review --complete --explain < file.tsv` | Literal word `tab` (or a real tab character). |
| Pipe-separated (`.txt`) | `npx flow-check --format csv --delimiter "\|" --preset release-review --complete --explain < file.txt` | Always quote `"\|"`. |
| Custom CSV column names | Add `--column case=COL --column activity=COL --column timestamp=COL` | Repeatable; matched exactly against trimmed headers. Add `--column id=COL` when your file has an event-ID column such as `event_id`. |
| XES (`.xes`) | `npx flow-check --format xes --preset release-review --lifecycle complete --complete --explain < file.xes` | `--lifecycle complete` counts finished work (normal choice). `--lifecycle all` also counts `schedule`, `start`, `withdraw`, and `ate_abort`. Required whenever the file contains non-`complete` transitions. |
| OCEL 2.0 (`.json`) | `npx flow-check --format ocel --object-type "TYPE" --preset release-review --complete --explain < file.json` | `--object-type` is required when the file has more than one object type; quote names with spaces (e.g. `"Purchase Order"`). Inspect `"objectTypes"` in the JSON to list available types. OCEL 1.0 is not supported. |
| Single-stream JSON (`{events, policy, missing?}`) | `npx flow-check --explain < input.json` | `--format json` is the default; `policy` lives inside the JSON, so do not pass `--preset` or `--policy`. |
| Large or multi-stream JSONL (`.jsonl`, > 1 MiB) | `npx flow-check-stream --preset release-review --complete --input file.jsonl` | Streams chunk-by-chunk (no 1 MiB cap). Add `--scope NAME` for one stream, `--only-review` to suppress clean summaries. To find the line of a reset/event id (e.g. `"e6"`), run `grep -n '"id":"e6"' file.jsonl`. |

**Spreadsheets (Excel, Google Sheets, Numbers, LibreOffice):** export as **CSV UTF-8** (`.xlsx` workbooks are ZIP files and cannot be read directly), format long numeric case IDs as **Text** before saving so spreadsheets do not round them into scientific notation like `1.23457E+14`, and use **ISO 8601** timestamps (`2026-03-02T09:00:00Z` or `2026-03-02 09:00:00`). Non-UTF-8 files such as Windows-1252 / Latin-1 fail with `Invalid CSV input.` (no line number); convert first with `iconv -f WINDOWS-1252 -t UTF-8 file.csv > file-utf8.csv`.

**Writing your own rule (`--policy FILE`):** save a JSON file (up to 1 MiB) with `{rules, complete?, version?}` — **omit `scope`** for CSV/XES/OCEL because each case in the log is its own stream (`--complete` on the CLI overrides `complete` in the file; `--preset` rules run before `--policy` rules):

~~~json
{
  "version": "1.0",
  "complete": true,
  "rules": [
    { "id": "release-review", "before": "publish", "require": ["review", "test"], "reset": ["edit", "hotfix"] }
  ]
}
~~~

~~~sh
npx flow-check --format csv --policy policy.json --explain < file.csv
~~~

**Filtering long `--explain` output:** `flow-check` writes the complete JSON report to stdout (hundreds of cases can be tens of thousands of lines). Pipe stdout to a one-line Node filter to print totals, warnings, and only cases that are not `observed`:

~~~sh
npx flow-check --format csv --preset release-review --complete --explain < big.csv \
  | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log("totals:", d.report.totals); if (d.report.warnings) console.log("warnings:", d.explanation.warnings); for (const c of d.explanation.cases) { for (const k of c.checks) if (k.status!=="observed") console.log(c.stream, k.sentence); for (const r of c.rules) console.log(c.stream, r.sentence); }'
~~~

### What you see → what it means → what to do

| What you see | What it means | What to do |
| --- | --- | --- |
| **Exit `0`** (empty stderr) | At least one case; every rule triggered after its latest reset; zero `gap`, zero `unknown`, zero `warnings`, complete coverage. | Nothing to investigate in the recorded checks. |
| **Exit `1`** (`Review needed (exit code 1)...` on stderr, valid JSON on stdout) | **Not a parse error.** At least one check is `gap` or `unknown`, a rule is `untriggered`/`undetermined`, coverage is incomplete (`--complete` omitted), or `report.warnings` is present. | Read stdout JSON (use the filter above on large files). Check `totals`, `unseenSteps`, `warnings`, and each non-`observed` sentence. |
| **Exit `2`** (empty stdout, fixed message on stderr) | Missing/invalid flag, malformed or unsupported file, or exceeded limit (never echoes raw input or flag values). | Check whether a **flag** is missing (e.g. `--delimiter ";"` for semicolon CSV, `--object-type` for multi-type OCEL, `--lifecycle` for XES) vs a **bad file** (stderr names the 1-based line when known; for the exact `FlowError.code`, call `parseCsv`/`parseXes`/`parseOcel` in Node). |
| `status: "unknown"` with `completeness: "unknown"` | `--complete` was not passed, so `totals.gap` stays `0` even if rows show a gap. | Check `explanation.cases[].checks[].recorded` (with `--explain`), or pass `--complete` if you attest the export has no missing rows. |
| `status: "unknown"` with `order.reason: "ambiguous-order"` | Two events in the same case have overlapping timestamp precision intervals (for example, same-day date-only rows `2026-03-02`), so order cannot be proven. | Export higher-precision timestamps (with time and offset), or pass `--order document` only if you attest file row order is true order. |
| `untriggered` (and `0` checks with exit `1`) | The rule's `before` step never appeared after the latest reset. **This means "rule did not apply", NOT "passed".** | Check `report.unseenSteps` and your activity names (or in OCEL, check another `--object-type`). |
| `report.unseenSteps` | Rule step names (`before`, `require`, `reset`) that never appeared anywhere in the parsed log (exact string match). | Check for typos, capitalization, or trailing spaces (e.g. `"Edit "` vs `"edit"`). In OCEL, a step linked only to another object type also lands here when no counted event has it; the `other-object-event` warning names its line. |
| `skipped.unrelated` (OCEL) | Events with no relationship to the chosen `--object-type` (either unlinked to any object, or linked only to a *different* object type). | Inspect other object types from `"objectTypes"` in the file if a rule step belongs to another type; check `warnings`: `other-object-event` names rule steps linked only to other object types, and `unplaced-event` names rule steps linked to no object at all. |
| `skipped.lifecycle` (XES) | Events dropped by your `--lifecycle` filter. | Verify you want `--lifecycle complete` (finished work) rather than `--lifecycle all`, and check `warnings` (`unfinished-step`) for started/unfinished resets. |
| `totals.tied > 0` with `totals.unknown: 0` | `totals.tied` counts all overlapping timestamps anywhere in the log, including steps unrelated to your rules. | Safe to ignore for these rules if `totals.unknown` is `0`: only ties that can change a rule's outcome turn a check `unknown`. |
| `report.warnings` / `explanation.warnings` (when present) | Optional list of input-quality doubts (absent when empty): `similar-step`, `similar-case`, `rounded-case`, `repeated-event-id`, `unplaced-event`, `other-object-event`, `unfinished-step`. Forces exit `1` without mutating checks or guessing fixes. | Inspect the named line numbers and fix the export or rule before trusting any `observed` check. |

**Output JSON shapes at a glance:**
- **`parseCsv` / `parseXes` / `parseOcel`:** `{ format, order, cases: [{ stream, events: [{ id, stream, step, seq, line }] }], skipped: { replayed, lifecycle, unrelated } }` (note: each case is under `.stream`, even when the CSV column is `case`).
- **`inspectLog` / `report`:** `{ format, order, complete, completeness, cases: [{ stream, report: { complete, checks, untriggered, undetermined, coverage } }], totals: { cases, events, tied, observed, gap, unknown }, skipped: { replayed, lifecycle, unrelated }, unseenSteps, warnings? }`.
- **`explainLog` / `explanation`:** `{ cases: [{ stream, summary: { observed, gap, unknown, untriggered, undetermined }, checks: [{ ..., status, recorded, sentence, causes, resolve, exhaustive }], rules: [{ rule, status, sentence, causes, resolve, exhaustive }], coverage }], warnings? }` (`checks` holds triggered checks; `rules` holds pending `untriggered` / `undetermined` rules).

## Compare two exports or two policies

### Compare two log exports (e.g. `release-v1.csv` vs `release-v2.csv`)

`flow-check` checks one file at a time (`createFlowHistory` and `backfillInspect` are for late-event backfill on a single stream, not diffing two files). To see which cases changed between an older and a newer export, inspect both files with the same policy and compare their `explanation` sentences per case:

~~~ts
import {readFileSync} from 'node:fs'
import {explainLog, inspectLog, parseCsv, presetRule} from 'open-flow-discovery'

const policy = {complete: true, rules: [presetRule('release-review')]}
const run = (path, opts) => {
  const log = parseCsv(readFileSync(path, 'utf8'), opts)
  const exp = explainLog(inspectLog(log, policy), log, policy)
  return new Map(exp.cases.map(c => [c.stream, c.checks.map(k => ({status: k.status, line: k.trigger.line, sentence: k.sentence}))]))
}

const v1 = run('release-v1.csv')
const v2 = run('release-v2.csv', {delimiter: ';'}) // pass file-specific options when needed
for (const id of new Set([...v1.keys(), ...v2.keys()])) {
  const a = v1.get(id) ?? [], b = v2.get(id) ?? []
  if (JSON.stringify(a.map(x => x.status)) !== JSON.stringify(b.map(x => x.status))) {
    console.log(id, '\n  before:', a, '\n  after: ', b)
  }
}
~~~

### Compare two policies on one log (`comparePolicies`)

**Important `scope` rule:**
- Multi-case log functions (`inspectLog`, `inspectCsv`, CLI `--policy FILE`) **forbid** `policy.scope` (each case in the log is its own stream).
- Single-stream functions (`inspect`, `inspectWindow`, `comparePolicies`, `createFlowHistory`) **require** `policy.scope` and take **one case's `events` array** (`c.events`), not the whole `parseCsv()` log. Passing a parsed log or a policy without `scope` fails with `FlowError: invalid stream` (`ERR_INVALID_STREAM`).

Loop over `log.cases` and attach `{...policy, scope: c.stream}`:

~~~ts
import {readFileSync} from 'node:fs'
import {comparePolicies, parseCsv} from 'open-flow-discovery'

const log = parseCsv(readFileSync('release-v1.csv', 'utf8'))
const before = JSON.parse(readFileSync('policy-v1.json', 'utf8'))
const after = JSON.parse(readFileSync('policy-v2.json', 'utf8'))

for (const c of log.cases) {
  const diff = comparePolicies(c.events, {...before, scope: c.stream}, {...after, scope: c.stream})
  for (const item of diff.checks.changed) {
    console.log(c.stream, item.rule, item.before.status, '->', item.after.status, {statusChanged: item.statusChanged})
  }
}
~~~

**Watch `statusChanged`:** `diff.checks.changed` lists every check whose output changed in *any* field — including an `observed` check that gained an extra `evidence` step (`item.statusChanged === false`). Filter on `item.statusChanged` when you only want verdict flips (`observed` ↔ `gap` ↔ `unknown`).

## JavaScript quick start: 3-column CSV to explained report

Save the snippet below as `first.mjs` in an empty directory after installing `open-flow-discovery-0.6.1.tgz`, and run `node first.mjs`. (From a repository checkout, `npm test`, `node example.mjs`, `npm pack`, and `node scripts/consumer-check.mjs --tsc <path to tsc>` verify this snippet's stdout verbatim in a temporary empty directory, then run the longer example, the CLI, and a strict TypeScript check.)

~~~js
import {explainLog, inspectLog, parseCsv, presetRule} from 'open-flow-discovery'

const csv = [
  'case,activity,timestamp',
  'rel-101,review,2026-01-05T09:00:00Z',
  'rel-101,edit,2026-01-05T09:30:00Z',
  'rel-101,publish,2026-01-05T10:00:00Z',
].join('\n')

const log = parseCsv(csv)
const policy = {rules: [presetRule('release-review')]} // complete defaults to false
const report = inspectLog(log, policy)
const explained = explainLog(report, log, policy)
const check = explained.cases[0].checks[0]
console.log(JSON.stringify({
  completeness: report.completeness,
  status: check.status,
  recorded: check.recorded,
  line: check.trigger.line,
  sentence: check.sentence,
}, null, 2))
~~~

~~~text
{
  "completeness": "unknown",
  "status": "unknown",
  "recorded": "gap",
  "line": 4,
  "sentence": "\"release-review\": \"publish\" \"L4\" (line 4) is unknown; missing \"review\" after \"edit\" \"L3\" (line 3) (earlier \"review\" \"L2\" (line 2) no longer counts); log completeness is unknown."
}
~~~

`completeness` starts as `'unknown'` because `complete` defaults to `false` on imported logs: `status` stays `'unknown'` until you pass `complete: true` to attest the log is complete, while `recorded` and `sentence` still show what the present rows say (here a missing `review` after `edit` on line 3). Each entry in `report.cases` and `explained.cases` identifies its case under `.stream`. Use `inspectCsv(csv, policy)` (or `inspectXes` / `inspectOcel`) when you only need the report. Try the CLI on the synthetic [examples/release-log.csv](https://github.com/phil8-li/open-flow-discovery/blob/main/examples/release-log.csv):

~~~sh
node node_modules/open-flow-discovery/cli.js --format csv --preset release-review --explain < node_modules/open-flow-discovery/examples/release-log.csv
~~~

## Log formats, presets, timestamps and what software cannot see

All three parsers are zero-dependency, browser-safe, and reject syntax or schema errors with a 1-based `FlowError.line` (never echoing raw input text into `message`). Input-quality issues that are syntactically valid (near-miss step spellings, rounded spreadsheet IDs, repeated unmapped event IDs, unlinked events, non-complete lifecycles) are flagged rather than silently corrected; see the limits below for cases no file parser can detect alone.

- **CSV** (`parseCsv(text, options?)` / `inspectCsv(text, policy, options?)`): RFC 4180 (UTF-8 BOM stripped; CRLF, LF or CR; empty lines and all-blank rows skipped; cell values preserved untrimmed except timestamps). Default delimiter is `,`; pass `delimiter: ';'` / `'\t'` / `'|'` (never guessed). Default headers match case-insensitive aliases (`case`/`case_id`/`case id`/`caseid`/`case:concept:name`, `activity`/`step`/`event`/`concept:name`, `timestamp`/`time`/`time:timestamp`), or pass explicit `columns: {case, activity, timestamp, id?}` (matched exactly against trimmed headers). Missing/ambiguous headers fail with `ERR_UNKNOWN_COLUMN` at the header line; ragged rows, stray quotes, and unclosed quotes fail with `ERR_MALFORMED_LOG`. Without an `id` column, ids are `L<line>`.
- **XES** (`parseXes(xml, options?)` / `inspectXes(xml, policy, options?)`): Small IEEE 1849 reader with limited XML support. It is not a full XML validator (5 standard entities, numeric refs, CDATA, comments, processing instructions; `DOCTYPE` rejected with `ERR_MALFORMED_LOG`). Reads direct children of `<trace>` and `<event>`, ignores `<global>`, keeps empty traces, and assigns `E<n>` ids — **`E<n>` is the 1-based ordinal `<event>` element in the file**, which lets you pinpoint an event in minified single-line XES files where every witness reports `(line 1)`. If any `lifecycle:transition` is not `complete`, pass `lifecycle: ['complete']` (normal choice for finished work; `--lifecycle complete` on the CLI), `lifecycle: 'all'`, or an explicit list of values (`ERR_LIFECYCLE`); dropped events are counted in `skipped.lifecycle`.
- **OCEL 2.0** (`parseOcel(json, options?)` / `inspectOcel(json, policy, options?)`): strict RFC 8259 JSON parser with 1-based line numbers, duplicate-key rejection (`ERR_MALFORMED_LOG`), and depth limit 64 (`order: 'document'` is rejected; OCEL 1.0 is not supported). Pass `objectType` when the file declares more than one type (`ERR_OBJECT_TYPE`). Each object of that type becomes a case; events linked to several objects appear in each; events not linked to the chosen type (including events linked only to *other* object types) are counted in `skipped.unrelated`.

**Built-in presets** (`PRESETS` and `presetRule(name, overrides?)`, pass `reset: null` to drop the reset):

| Preset / rule id | `before` | `require` | `reset` | Notes |
| --- | --- | --- | --- | --- |
| `release-review` | `publish` | `['review']` | `'edit'` | Review before publish, again after edit. |
| `shipment-scan` | `ship` | `['scan']` | `'repack'` | Scan before ship, again after repack. |
| `payment-approval` | `pay` | `['approve']` | `'amend'` | One approval covers subsequent payments until an `amend` resets it. |

**Accepted timestamp forms and ties (`order: 'time'`, default):**
- **Accepted ISO 8601:** `T`, `t`, or a **space** separator (`2026-03-02T09:00:00Z`, `2026-03-02 09:00:00`, `2026-03-02T09:00:00.123456+08:00`, `2026-03-02 09:00:00+00` two-digit offsets when minutes are present, `2026-03-02T09:00`, or date-only `2026-03-02`), with up to 9 fractional digits. Date-only values count as no-offset.
- **Accepted integers:** plain safe integers (e.g. `1709370000`), all using the same unit.
- **Rejected (`ERR_INVALID_TIMESTAMP`):** locale dates (`03/02/2026`, `2/3/26`), named zones (`UTC`, `EST`), leap seconds (`:60`), or mixing offset, no-offset, and integer timestamps in one file.
- **Precision intervals & ties:** each timestamp covers its stated precision (`11:00` covers `11:00:00` up to `11:01:00`; `2026-03-02` covers the whole day). Overlapping events in a case share a `seq` group and are **never silently ordered**: checks affected by a tie become `unknown` with `order: {reason: 'ambiguous-order', tied}` (and passing tied events directly to `inspectWindow` fails with `ERR_AMBIGUOUS_SEQUENCE`). Pass `order: 'document'` (CSV and XES only) to attest file order is true order; a timestamp ending at or before the previous event starts fails with `ERR_CONFLICTING_ORDER`.

### What the tool cannot verify from the file alone

Software cannot see facts absent from the bytes. Keep these six limits in mind before treating an `observed` report as final:

1. **Midnight-padded dates:** `2026-03-02` ties all events on that day as `unknown`, but `2026-03-02 00:00:00` is read as exact midnight — if an upstream export padded a date-only field with `00:00:00`, the parser cannot tell.
2. **Local times across daylight-saving (autumn) clock changes:** timestamps without a UTC offset (such as `2026-11-01T01:30:00`) cannot distinguish the first and second pass of a repeated hour and can sort out of real order. Always export UTC offsets (`Z` or `±HH:MM`) across DST boundaries.
3. **Mixed integer timestamp units:** seconds (`1700000000`) and milliseconds (`1700000000000`) in the same column are both valid integers and will misorder events silently.
4. **`--order document` on reversed exports:** when you attest file order, a newest-first file with no timestamps (or non-conflicting timestamps) is read backwards.
5. **Sequence holes in JSON and JSONL:** `seq: 0` followed by `seq: 2` is **not** flagged as a missing event (`seq` defines order only, so `10, 20, 30` is valid). Declare lost sequence numbers explicitly in `missing` (e.g. `[[1, 1]]`).
6. **Clean line-boundary truncation & intentional warning scope:** a file cut off mid-line fails to parse, but a file cut off cleanly at a newline looks syntactically valid (`--complete` is your attestation). Also note that `similar-step` warnings do not run on JSON or JSONL streaming inputs (whose checkpoint format is fixed), and case IDs differing only in letter case (`r1` vs `R1`) stay distinct on purpose because many ID schemes are case-sensitive.

## CLI reference

Run `node node_modules/open-flow-discovery/cli.js < node_modules/open-flow-discovery/example.json`. The sample deliberately exits 1 for review.

~~~sh
flow-check [--format json|csv|xes|ocel] [--preset NAME] [--policy FILE] [--complete] \
  [--column key=name] [--delimiter ,|;|tab||] [--object-type NAME] [--lifecycle VALUE|all] \
  [--order time|document] [--explain] [--max-output-bytes N] [--max-checks N] < input
~~~

- **JSON (default, or `--format json`):** one strict UTF-8 JSON object up to 1 MiB with `events`, `policy` and optionally `missing`. Other keys are invalid, and so is a key that is repeated in one object, also inside event metadata that the tool ignores. Only `--explain`, `--max-output-bytes` and `--max-checks` are allowed with JSON. With `missing`, the CLI runs `inspectWindow`; without it, `inspect` (the 0.3 fields plus `historyFingerprint`).
- **Log formats (`--format csv|xes|ocel`):** strict UTF-8 up to 1 MiB on stdin (the parser API accepts up to 64 MiB). Require at least one `--preset` (repeatable) or `--policy FILE` (JSON up to 1 MiB with `{rules, complete?, version?}`, no `scope`). Preset rules come before file rules; `--complete` overrides the file. Use `--column key=name` (repeatable; keys: `case`, `activity`, `timestamp`, `id`) and `--delimiter` (quote `";"` and `"|"`) for CSV, `--lifecycle` (repeatable or `all`) for XES, `--object-type` for OCEL, and `--order time|document` for CSV/XES.
- **`--explain`:** wraps the JSON report on stdout as `{report, explanation}` (using `explainReport` for JSON and `explainLog` for logs).
- **Exit codes:** Exit `0` requires at least one case and means all configured rules triggered after their latest resets, with no historical gaps, no unknown checks, no undetermined rules, no input warnings, and complete coverage (no missing ranges); stderr stays empty. Exit `1` means review: stdout is unchanged JSON and stderr prints one fixed hint line pointing to the report, and a second line when the report has warnings. Exit `2` means invalid arguments or input, or an exceeded limit; stdout stays empty and stderr names the fixed reason (including line number when known, never echoing input values, flag values or paths).
- **Budgets:** `--max-output-bytes` (default 16 MiB, at most 256 MiB) bounds every byte written to stdout, including the final newline. `--max-checks` (default and maximum 100,000) bounds checks across the whole input. Both apply before any report text exists.

### Large JSONL streaming (`open-flow-discovery/stream`)

For streams larger than the 1 MiB JSON CLI limit, the separate Node-only subpath `open-flow-discovery/stream` (`streamInspect`) and `flow-check-stream` CLI process JSON Lines chunk-by-chunk with atomic checkpoint/resume (never imported by `index.js` or `browser.js`):

~~~sh
flow-check-stream --policy FILE | --preset NAME [--scope NAME] [--complete] \
  [--input FILE] [--output FILE] [--checkpoint FILE] [--checkpoint-every N] \
  [--max-streams N] [--max-identity-entries N] [--only-review]
~~~

- **Paths & staging:** output and checkpoint paths must be distinct from each other and every input. File output is staged beside the target and renamed on completion; keep the `.partial` file alongside an unfinished checkpoint for resume. Put missing ranges on their own JSONL lines.
- **Streams & limits:** with `policy.scope` (or `--scope`), only that stream is accepted; without it, up to `maxStreams` (1 to `LIMITS.maxStreams`, default 10,000) streams are tracked within `LIMITS.maxStreamStateBytes` (64 MiB), and each chunk stages at most 16 MiB of check output (`ERR_OUTPUT_LIMIT`).
- **Locating a finding line:** `flow-check-stream` has no `--explain` flag; a gap reports the trigger/reset event `id` (for example `"e6"`). Locate its line in the JSONL file with `grep -n '"id":"e6"' file.jsonl`.
- **Exit codes & crash recovery:** exits `0` on clean complete coverage, `1` with `MESSAGES.review` on stderr, `2` on error. Checkpoints fsync output and verify byte offsets and 64 KiB tail hashes on resume; see [architecture](docs/ARCHITECTURE.md) for full storage and recovery details.

## JavaScript API

### Windows, snapshots and output budgets

~~~js
import {inspect, inspectWindow, createSnapshot, resumeInspect, encodeReport} from 'open-flow-discovery'
const events=['review','publish','edit','publish'].map((step,seq)=>
  ({stream:'demo',id:seq+1,step,seq}))
const policy={scope:'demo',complete:true,
  rules:[{id:'publish-check',before:'publish',require:['review'],reset:'edit'}]}
console.log(inspect(events,policy))

// Sequences 4 and 5 were lost: a hidden edit could have reset the cycle.
const late=[...events,{stream:'demo',id:7,step:'publish',seq:6}]
const window=inspectWindow(late,policy,{missing:[[4,5]]})
console.log(window.checks.map(c=>c.status)) // [ 'observed', 'gap', 'unknown' ]

// Resume from a stored snapshot instead of replaying the whole stream.
const first=resumeInspect(createSnapshot(policy),late.slice(0,2),policy)
const next=resumeInspect(JSON.parse(JSON.stringify(first.snapshot)),late.slice(2),policy,{missing:[[4,5]]})
console.log([...first.report.checks,...next.report.checks].length) // 3

// Fail before building output text larger than the budget.
console.log(encodeReport(window,{maxOutputBytes:4096}).length)
~~~

Backfilling a late event without modifying earlier revisions (`createFlowHistory`):

~~~js
import {createFlowHistory} from 'open-flow-discovery'
const history = createFlowHistory({scope: 'doc', complete: true,
  rules: [{id: 'r', before: 'publish', require: ['review'], reset: 'edit'}]})
history.add([{stream: 'doc', id: 1, step: 'review', seq: 0}, {stream: 'doc', id: 3, step: 'publish', seq: 2}])
const rev2 = history.add([{stream: 'doc', id: 2, step: 'edit', seq: 1}])
console.log(history.revision(1).report.checks[0].status, '->', rev2.report.checks[0].status) // observed -> gap
~~~

When a rule changes between triggered, untriggered and undetermined, `rev2.summary.pendingChanges` gives the previous state, new state and reason. `summary.changed` counts historical check corrections only.

`discover(events, options)` compares a linear path. `inspect(events, policy)` sorts one stream, deduplicates exact replays, and indexes rules by trigger. A forward scan tracks the most recent prerequisite and reset. Checks describe history. `untriggered` lists each rule with no checkpoint since its own latest reset. Unknown coverage cannot yield a passing CLI status.

### Exported functions

| Function | Purpose | Ticket |
| --- | --- | --- |
| `discover(events, options)` | Compare a linear path with an expected order. Unchanged. | FL-04 |
| `inspect(events, policy)` | Check every trigger against earlier evidence in its cycle. A rule's `reset` may be one step or a non-empty list of unique steps (order-independent; a single-element list equals that string). Unchanged output. | FL-01 to FL-04 |
| `inspectWindow(events, policy, {missing, maxChecks})` | `inspect` with closed ranges `[start, end]` of lost sequence numbers. A check that a lost event could change is `unknown` and names the range in `hidden`. Pending rules split into `untriggered` and `undetermined`. `maxChecks` is 1 to 100,000, as `--max-checks`. | FL-05 |
| `normalizeRanges(ranges)` | Validate, sort and merge adjacent or overlapping ranges. | FL-05 |
| `encodeReport(value, {maxOutputBytes, space})`, `encodedLength(value, {space})` | Exact UTF-8 size of `JSON.stringify(value, null, space)`, measured without building the text. Encode only when it fits. | FL-06 |
| `createSnapshot(policy, {maxIdentityEntries, maxRanges})`, `resumeInspect(snapshot, events, policy, options)`, `policyDigest(policy)` | Versioned JSON snapshot (`snapshotVersion: 2`, reads 1) and a pure resume function. Concatenated checks equal the batch result. | FL-07 |
| `resumeInspect(..., {identityIndex, maxIdentityEntries, maxRanges})` | A replayed id cannot resurrect an approval: it conflicts, or the check is `unknown` and says why. Old missing ranges are summarized with a stated loss of precision, so a snapshot stays bounded. | FL-08 |
| `openFlow({store, policy})`, `createMemoryStore()` | Durable use: a journal and checkpoints in a store you provide. After a crash, state and reports equal an uninterrupted run. `open-flow-discovery/file-store` has a single-writer store for local files (no lock or compare-and-set). | FL-09 |
| `openFlow({store, policy, asyncIdentityIndex, indexTimeoutMs, signal})`, `createMemoryAsyncIdentityIndex()` | Batched asynchronous exact identity index (`getMany` once, journal, `commit`, checkpoint) with deterministic conflict checks, timeout/abort handling and multi-writer CAS concurrency safety when paired with a compare-and-set store (`createMemoryStore` or a host CAS store; `createFileStore` is single-writer). | FL-13 |
| `analyzeFlow(events, options)` | Repeated handoffs, skipped steps, rework, active and waiting time, with counts and witnesses. Says when timestamps cannot answer. | FL-10 |
| `comparePolicies(events, before, after, options)`, `rollbackTo(policy, snapshots)` | What another version of the rules would have said about the same single-stream history (pass `scope: c.stream` per case for CSV/XES/OCEL logs), and the saved state to continue from after a return. | FL-12 |
| `PRESETS`, `presetRule(name, overrides?)` | Frozen rule templates (`release-review`, `shipment-scan`, `payment-approval`); pass `reset: null` to remove the reset. | logs |
| `parseCsv`, `parseXes`, `parseOcel`, `inspectLog`, `inspectCsv`, `inspectXes`, `inspectOcel` | Zero-dependency log parsers and multi-case inspection (`complete` defaults to `false`; `scope` forbidden; overlapping timestamps reported honestly in `order`). | logs |
| `explainCheck`, `explainReport`, `explainDiscover`, `explainLog` | Additive human- and machine-readable explanations (`sentence`, ordered `causes`, matching `resolve`, `recorded`, `exhaustive`). Reports may carry a JSON `historyFingerprint`. When a report and supplied events or fully retained snapshot disagree, raises `ERR_INVALID_REPORT`. Snapshot gaps always yield non-exhaustive explanations. | explain |
| `createFlowHistory(policy, {checkpointEvery?})`, `backfillInspect({events, missing}, late, policy, options?)` | Late-event backfill with checkpoint rewind, exact range splitting/resolution, atomic failure rollback and immutable queryable revisions matching `inspectWindow`. | backfill |
| `FlowError`, `LIMITS`, `SNAPSHOT_VERSION` | Errors with a fixed message, stable `code` and optional 1-based `line`. Resource limits. | all |

**Before you treat a history as complete**, look at more than the checks. `complete` in a report only repeats what the policy says. All checks can be `observed` while events are missing elsewhere. The history is covered when `complete` is true, `coverage.missing` is empty and `coverage.compacted` is absent, and nothing is pending in `untriggered` or `undetermined`. A resumed report lists the checks of its own call only: keep the reports of earlier batches and look at their checks too.

An event id is a non-blank string or an integer from 1. A sequence number is an integer from 0. An id of 0 fails with `invalid stream`.

Types are in [index.d.ts](index.d.ts). The snapshot JSON Schemas are exported as `open-flow-discovery/schema/snapshot-v2.schema.json` and `snapshot-v1.schema.json`. Outputs of the new functions are deeply frozen. The [architecture](docs/ARCHITECTURE.md) gives the exact semantics and the snapshot invariants. Upgrading: [migration](docs/MIGRATION.md).

### Where the time goes (`analyzeFlow`)

~~~ts
import {analyzeFlow} from 'open-flow-discovery'

const {time, rework, handoffs} = analyzeFlow([
  {id: 1, stream: 'doc', seq: 1, step: 'edit', actor: 'ana', startedAt: 0, endedAt: 60000},
  {id: 2, stream: 'doc', seq: 2, step: 'review', actor: 'ben', startedAt: 90000, endedAt: 120000},
], {scope: 'doc', complete: true})
// time.active 90000, time.waiting 30000
~~~

With one timestamp per event, `time.status` is `abstained` and the durations are null. When an event is missing or has no end, `time.waiting` is null. Waiting is never guessed.

`rework.total` counts certain returns to a step after another activity. Any earlier missing range can hide an unfinished start of that step, even before the first visible occurrence. Such a return counts toward `rework.possible` even without timestamps. A gap only after the return does not change its classification.

### In a browser

`import {inspectWindow} from 'open-flow-discovery/browser'` has the same functions. No module behind it uses Node.js.

### Durable streams, replay identity and crash recovery

**Ids across calls.** By default, a snapshot holds the latest 1,024 event ids and the highest forgotten id of each type, proving strictly increasing ids are new. For older retries or random ids on longer streams, pass a host `identityIndex` (or `asyncIdentityIndex` with `openFlow`); without one, checks relying on an id that could have been forgotten return `unknown` with `identity` naming the event:

~~~ts
const index = {
  get: (stream, id) => db.find(stream, id),              // {seq, step} or undefined
  set: (stream, id, record) => db.insert(stream, id, record),
}
resumeInspect(snapshot, events, policy, {identityIndex: index})
~~~

**Survive a crash (`openFlow`).** Await each `append`, repeat a batch until it returns, and store reports under their `batch` number. After `ERR_STORAGE` or `ERR_CONCURRENT_WRITE`, or if an outer database transaction rolls back after `append` resolved, discard the `DurableFlow` instance and call `openFlow` again:

~~~ts
import {openFlow} from 'open-flow-discovery'
import {createFileStore} from 'open-flow-discovery/file-store'

const flow = await openFlow({policy, store: createFileStore('./flows')})
if (flow.last) save(flow.last)                       // the last report, in case it was lost
const {batch, report} = await flow.append(events)    // returns once the batch is on disk
~~~

- **Compare-and-set stores & rolling upgrades:** `openFlow` verifies committed state digests and passes `{batch, expectedBatch, digest, expectedDigest}` to `store.append` and `store.checkpoint`. See [architecture (FL-09 & FL-13)](docs/ARCHITECTURE.md#fl-09-durable-recovery) and [migration (0.6.0 to 0.6.1)](docs/MIGRATION.md#from-060-to-061) for exact CAS rules, `NULL`-digest tips during rolling upgrades, and repairing a locked stream.
- **Opening per user action (small batches):** pass an identity index with `maxIdentityEntries: 0` and a low `checkpointEvery` (such as `1`) to keep open time flat ([benchmarks](docs/BENCHMARKS.md#open-per-action-with-small-batches-1-to-3-events)).
- **Late-arriving events after a gap:** `resumeInspect` and `openFlow` reject filling already-declared `missing` ranges (`ERR_EVENT_IN_MISSING_RANGE` / `ERR_STALE_EVENT`). Use `createFlowHistory` or `backfillInspect` when you need retroactive backfill, or append late events above `lastSeq` under a non-rule step name (never under a rule's `require` or `before` step after an explicit reset).

## Limits

Expected O(n log n + rules + evaluated requirements + r log r) time for n events and r missing ranges, with map lookups, plus output. Log inspection and explanation each allow 100,000 expanded references across all cases, counting each entry in tied `ids` and `with` arrays and, for explanations, stale witnesses and pending ties. The evaluation budget is 100,000 requirements per call (each reset step of a rule after the first counts as one additional evaluation). At most 10,000 missing ranges per declared list (counted before merging, so 10,001 copies of one range fail), and at most 10,000 exact ranges per batch result and per snapshot; a snapshot summarizes older ones. The CLI input ceiling is 1 MiB and its output budget defaults to 16 MiB. Hosts must validate identifiers. The CLI refuses a repeated key in JSON input and policy files; `flow-check-stream` refuses one among the top-level keys of a line, but does not look inside nested metadata. The JavaScript API receives parsed objects, so it cannot see a repeated key. Measured runtimes and memory are in [benchmarks](docs/BENCHMARKS.md); known limits that remain are the [residual risks](docs/ARCHITECTURE.md#residual-risks).

## Start contributing

Read [AGENTS.md](https://github.com/phil8-li/open-flow-discovery/blob/main/AGENTS.md), [about](docs/ABOUT.md), [handoff](https://github.com/phil8-li/open-flow-discovery/blob/main/docs/HANDOFF.md), [requirements](docs/REQUIREMENTS.md), [architecture](docs/ARCHITECTURE.md), [testing](docs/TESTING.md), [roadmap](docs/ROADMAP.md) and the [changelog](CHANGELOG.md). See the [API](index.d.ts). [MIT](LICENSE). No third-party code is packed: the core uses plain JavaScript, and the CLI and file store use Node.js built-in modules.
