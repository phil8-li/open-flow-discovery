#!/usr/bin/env python3
"""Generates openpyxl (19) and pm4py (22) real-world corpus fixtures.

Usage: <venv-python> gen-py-packages.py <output-dir>
"""

import datetime as dt
import re
import sys
import zipfile
from pathlib import Path

import openpyxl
import pm4py
from pm4py.objects.log.obj import Event, EventLog, Trace

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)

# 19-workbook.xlsx: Scenario S written by openpyxl with generic metadata
wb = openpyxl.Workbook()
wb.properties.creator = "example"
wb.properties.lastModifiedBy = "example"
wb.properties.created = dt.datetime(2026, 3, 2, 10, 0, 0)
wb.properties.modified = dt.datetime(2026, 3, 2, 10, 0, 0)
ws = wb.active
ws.title = "releases"
ws.append(["case", "activity", "timestamp"])
for row in [
    ["rel-101", "review", "2026-03-02T09:00:00Z"],
    ["rel-101", "publish", "2026-03-02T10:00:00Z"],
    ["rel-102", "review", "2026-03-02T09:00:00Z"],
    ["rel-102", "edit", "2026-03-02T09:30:00Z"],
    ["rel-102", "publish", "2026-03-02T10:00:00Z"],
    ["rel-103", "publish", "2026-03-02T10:00:00Z"],
    ["rel-104", "review", "2026-03-02T09:00:00Z"],
    ["rel-104", "edit", "2026-03-02T09:30:00Z"],
    ["rel-104", "review", "2026-03-02T09:45:00Z"],
    ["rel-104", "publish", "2026-03-02T10:00:00Z"],
]:
    ws.append(row)
workbook = out / "19-workbook.xlsx"
wb.save(workbook)

# openpyxl writes the current time in docProps/core.xml and in each ZIP entry. Together they show the
# time zone of the computer, so both are set to one fixed time.
with zipfile.ZipFile(workbook) as archive:
    parts = [(entry.filename, archive.read(entry)) for entry in archive.infolist()]
with zipfile.ZipFile(workbook, "w", zipfile.ZIP_DEFLATED) as archive:
    for name, data in parts:
        if name == "docProps/core.xml":
            data = re.sub(
                rb"(<dcterms:modified[^>]*>)[^<]*",
                lambda match: match.group(1) + b"2026-03-02T10:00:00Z",
                data,
            )
        entry = zipfile.ZipInfo(name, (2026, 3, 2, 10, 0, 0))
        archive.writestr(entry, data, zipfile.ZIP_DEFLATED)

# 22-pm4py-lifecycle.xes: False-clear trap (W6 & W7) written by pm4py.write_xes
utc = dt.timezone.utc


def ev(name, transition, hour, minute, extra=None):
    data = {
        "concept:name": name,
        "lifecycle:transition": transition,
        "time:timestamp": dt.datetime(2026, 3, 2, hour, minute, 0, tzinfo=utc),
    }
    if extra:
        data.update(extra)
    return Event(data)


log = EventLog(
    [
        Trace(
            [
                ev(
                    "review",
                    "schedule",
                    8,
                    50,
                    {
                        "meta:context": {
                            "value": "release-gate",
                            "children": {"channel": "stable"},
                        }
                    },
                ),
                ev("review", "start", 8, 55),
                ev("review", "complete", 9, 0),
                ev("edit", "start", 9, 30),
                ev("publish", "complete", 10, 0),
            ],
            attributes={"concept:name": "rel-221"},
        ),
        Trace(
            [
                ev("review", "schedule", 9, 0),
                ev("publish", "complete", 10, 0),
            ],
            attributes={"concept:name": "rel-222"},
        ),
        Trace([], attributes={"concept:name": "rel-223"}),
    ],
    attributes={"concept:name": "release-lifecycle-log"},
)

pm4py.write_xes(log, str(out / "22-pm4py-lifecycle.xes"))
