# Real-World Log Corpus (`fixtures/real-world/`)

These are 30 event log files in the formats of real programs, not records of real work: 25 hold invented data that a real program wrote, and 5 are published teaching or synthetic files. None comes from Excel, Google Sheets, Numbers or LibreOffice. Together they have 668,324 bytes and cover CSV, TSV, pipe-delimited text, Windows-1252, UTF-16LE, OOXML `.xlsx`, IEEE 1849 XES, OCEL 2.0, OCEL 1.0, `flow-check` JSON, and JSON Lines.

All ground truth in `MANIFEST.json` was hand-computed from the scenarios (and via an independent SQLite query for `02-public-pizza.csv` and `20-public-pizza-excerpt.xes`) **before** running `open-flow-discovery`.

## Provenance & Spreadsheet Gap Note

- **Route A (5 files: `02`, `20`, `21`, `24`, `25`):** Published synthetic datasets with verified permissive upstream licenses (`CC-BY-4.0`, `BSD-3-Clause`) and full attribution in `LICENSES.md`.
- **Route B (25 files):** Generated locally by real programs (`sqlite3`, `git`, Python `csv`/`datetime`, `xsltproc`, `iconv`, SheetJS `xlsx`, PGlite PostgreSQL 17.4, `openpyxl`, `pm4py`) using generic invented release-review scenarios, released under the repository's **MIT** license.
- **Spreadsheet gap:** Microsoft Excel, Google Sheets, Apple Numbers, and LibreOffice are **not installed** in the generation environment. Spreadsheet-shaped files (`04`, `05`, `09`, `10`, `11`, `17`, `19`) accurately name the real program that produced them (Python `csv`, `iconv`, SheetJS `xlsx`, `openpyxl`). Adding one genuine export from each office suite would further strengthen this corpus.

## Corpus Summary (30 Files)

| ID | File | Format | Route | License | Program | Bytes | Expected |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 01 | `01-sqlite-releases.csv` | `csv` | B | MIT | sqlite3 (3.54.0) | 395 | answer |
| 02 | `02-public-pizza.csv` | `csv` | A | CC-BY-4.0 | Not stated by the publisher | 374,258 | answer |
| 03 | `03-git-log-newest-first.csv` | `csv` | B | MIT | git (2.54.0 (Apple Git-157)) | 384 | answer |
| 04 | `04-excel-dialect-bom-multiline.csv` | `csv` | B | MIT | Python csv (Excel CSV dialect) (3.15.2) | 606 | answer |
| 05 | `05-european-semicolon.csv` | `csv` | B | MIT | Python csv (semicolon delimiter) (3.15.2) | 492 | answer |
| 06 | `06-sqlite-tabs.tsv` | `csv` | B | MIT | sqlite3 (3.54.0) | 384 | answer |
| 07 | `07-sqlite-pipe.txt` | `csv` | B | MIT | sqlite3 (3.54.0) | 389 | answer |
| 08 | `08-windows-1252.csv` | `csv` | B | MIT | sqlite3 + iconv (3.54.0) | 558 | error |
| 09 | `09-utf16le-tabs.txt` | `csv` | B | MIT | sqlite3 + iconv (3.54.0) | 770 | error |
| 10 | `10-sheet-blank-rows.csv` | `csv` | B | MIT | SheetJS (xlsx) (0.16.6) | 441 | answer |
| 11 | `11-sheet-us-dates.csv` | `csv` | B | MIT | SheetJS (xlsx) (0.16.6) | 344 | error |
| 12 | `12-postgres-copy.csv` | `csv` | B | MIT | PGlite (PostgreSQL 17.4) (0.3.4) | 404 | answer |
| 13 | `13-same-day-dates.csv` | `csv` | B | MIT | sqlite3 (3.54.0) | 135 | answer |
| 14 | `14-python-mixed-precision.csv` | `csv` | B | MIT | Python datetime.isoformat() + csv (3.15.2) | 469 | answer |
| 15 | `15-redelivered-events.csv` | `csv` | B | MIT | sqlite3 (3.54.0) | 193 | answer |
| 16 | `16-two-teams-spelling.csv` | `csv` | B | MIT | sqlite3 (3.54.0) | 213 | answer |
| 17 | `17-sheet-rounded-ids.csv` | `csv` | B | MIT | SheetJS (xlsx) (0.16.6) | 146 | answer |
| 18 | `18-git-log-stray-quote.csv` | `csv` | B | MIT | git (2.54.0 (Apple Git-157)) | 556 | error |
| 19 | `19-workbook.xlsx` | `csv` | B | MIT | openpyxl (3.1.5) | 5,073 | error |
| 20 | `20-public-pizza-excerpt.xes` | `xes` | A | CC-BY-4.0 | Not stated by the publisher (shortened by `prep-public.py`) | 254,882 | answer |
| 21 | `21-public-no-case-names.xes` | `xes` | A | CC-BY-4.0 | Not stated by the publisher | 2,231 | error |
| 22 | `22-pm4py-lifecycle.xes` | `xes` | B | MIT | pm4py (write_xes) (2.7.23.18) | 1,867 | answer |
| 23 | `23-xslt-doctype.xes` | `xes` | B | MIT | xsltproc (libxslt 10135) | 1,778 | error |
| 24 | `24-public-ocel20-example.json` | `ocel` | A | BSD-3-Clause | Not stated by the publisher (four names replaced by `prep-public.py`) | 10,533 | answer |
| 25 | `25-public-ocel10-example.json` | `ocel` | A | BSD-3-Clause | Not stated by the publisher | 5,896 | error |
| 26 | `26-ocel-unlinked-edit.json` | `ocel` | B | MIT | sqlite3 (JSON functions) (3.54.0) | 2,144 | answer |
| 27 | `27-ocel-duplicate-key.json` | `ocel` | B | MIT | sqlite3 (json_group_object) (3.54.0) | 1,130 | error |
| 28 | `28-json-lost-range.json` | `json` | B | MIT | sqlite3 (JSON functions) (3.54.0) | 807 | answer |
| 29 | `29-streams-crlf.jsonl` | `jsonl` | B | MIT | sqlite3 (3.54.0) | 433 | answer |
| 30 | `30-stream-cut-off.jsonl` | `jsonl` | B | MIT | sqlite3 + head (3.54.0) | 413 | error |

## License Attribution

See [`LICENSES.md`](./LICENSES.md) for complete upstream license texts, DOIs, commit hashes, SHA-256 digests, and modification records.

## Reproducible Generators

Plain generator scripts and XML/XSLT inputs live in [`generate/`](./generate/) with zero local paths and zero package-install commands. `.gitattributes` marks all files in this directory `-text` so Git never rewrites CRLF, Windows-1252, UTF-16LE, or `.xlsx` bytes on checkout.
