#!/usr/bin/env python3
"""Generates Python stdlib csv fixtures (04, 05, 14).

Usage: python3 gen-python-std.py <output-dir>
"""

import csv
import datetime as dt
import sys
from pathlib import Path

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)

# 04-excel-dialect-bom-multiline.csv: UTF-8 BOM + csv.excel dialect (CRLF) + multiline/quoted Notes
rows_04 = [
    ["case", "activity", "timestamp", "Notes"],
    ["rel-101", "review", "2026-03-02T09:00:00Z", 'Checked notes, "ok"\nSigned off'],
    ["rel-101", "publish", "2026-03-02T10:00:00Z", "Published, live"],
    ["rel-102", "review", "2026-03-02T09:00:00Z", 'Initial "draft" review'],
    ["rel-102", "edit", "2026-03-02T09:30:00Z", "Line 1\nLine 2, updated"],
    ["rel-102", "publish", "2026-03-02T10:00:00Z", "Shipped"],
    ["rel-103", "publish", "2026-03-02T10:00:00Z", 'Urgent, "hotfix"'],
    ["rel-104", "review", "2026-03-02T09:00:00Z", "First pass"],
    ["rel-104", "edit", "2026-03-02T09:30:00Z", "Fixed typo\nAdded note"],
    ["rel-104", "review", "2026-03-02T09:45:00Z", 'Second pass, "approved"'],
    ["rel-104", "publish", "2026-03-02T10:00:00Z", "Done"],
]
with open(
    out / "04-excel-dialect-bom-multiline.csv", "w", encoding="utf-8-sig", newline=""
) as f:
    csv.writer(f, dialect="excel").writerows(rows_04)

# 05-european-semicolon.csv: Later export of 01 where rel-101 gained an edit at 09:45,
# semicolon delimiter, UTF-8 BOM, CRLF, plus decimal-comma column.
rows_05 = [
    ["case", "activity", "timestamp", "duration_min"],
    ["rel-101", "review", "2026-03-02T09:00:00Z", "12,5"],
    ["rel-101", "edit", "2026-03-02T09:45:00Z", "3,2"],
    ["rel-101", "publish", "2026-03-02T10:00:00Z", "1,0"],
    ["rel-102", "review", "2026-03-02T09:00:00Z", "10,0"],
    ["rel-102", "edit", "2026-03-02T09:30:00Z", "4,5"],
    ["rel-102", "publish", "2026-03-02T10:00:00Z", "1,0"],
    ["rel-103", "publish", "2026-03-02T10:00:00Z", "0,5"],
    ["rel-104", "review", "2026-03-02T09:00:00Z", "8,0"],
    ["rel-104", "edit", "2026-03-02T09:30:00Z", "2,5"],
    ["rel-104", "review", "2026-03-02T09:45:00Z", "5,0"],
    ["rel-104", "publish", "2026-03-02T10:00:00Z", "1,0"],
]
with open(
    out / "05-european-semicolon.csv", "w", encoding="utf-8-sig", newline=""
) as f:
    csv.writer(f, delimiter=";", lineterminator="\r\n").writerows(rows_05)

# 14-python-mixed-precision.csv: Scenario S using datetime.isoformat() with mixed offsets
# (+00:00, +08:00, -05:00) and mixed microsecond precision, representing the same real instants.
tz_utc = dt.timezone.utc
tz_p8 = dt.timezone(dt.timedelta(hours=8))
tz_m5 = dt.timezone(dt.timedelta(hours=-5))


def ts(hour, minute, tz, micro=0):
    base = dt.datetime(2026, 3, 2, hour, minute, 0, micro, tzinfo=tz_utc)
    return base.astimezone(tz).isoformat()


rows_14 = [
    ["case", "activity", "timestamp"],
    ["rel-101", "review", ts(9, 0, tz_p8, 125000)],
    ["rel-101", "publish", ts(10, 0, tz_m5, 0)],
    ["rel-102", "review", ts(9, 0, tz_utc, 0)],
    ["rel-102", "edit", ts(9, 30, tz_p8, 500000)],
    ["rel-102", "publish", ts(10, 0, tz_utc, 250000)],
    ["rel-103", "publish", ts(10, 0, tz_m5, 750000)],
    ["rel-104", "review", ts(9, 0, tz_m5, 0)],
    ["rel-104", "edit", ts(9, 30, tz_utc, 100000)],
    ["rel-104", "review", ts(9, 45, tz_p8, 0)],
    ["rel-104", "publish", ts(10, 0, tz_utc, 0)],
]
with open(
    out / "14-python-mixed-precision.csv", "w", encoding="utf-8", newline=""
) as f:
    csv.writer(f, lineterminator="\n").writerows(rows_14)
