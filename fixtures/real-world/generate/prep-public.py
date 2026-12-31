#!/usr/bin/env python3
"""Prepares Route A (published) corpus fixtures (02, 20, 21, 24, 25) from verified upstream files.

Usage: python3 prep-public.py <upstream-dir> <output-dir>
"""

import hashlib
import shutil
import sys
from pathlib import Path

upstream = Path(sys.argv[1])
out = Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)

EXPECTED_HASHES = {
    "pizza-log.csv": "ca90056ec71330f6394b15209c28a243b85d822fb2be887ed74b7897f59331ec",
    "pizza-log.xes": "eab81c09db3101407aba500b27cec5f57d42c8d1b17122f324d83d081806b067",
    "Experiment1_Synthetic.xes": "aae4425751916d8e17cd3caa2af4f3078e790169cc8dd94e691460d6ca3ce7cb",
    "ocel20_example.jsonocel": "a52ea6f1914feed5003ab5f0801570ac3adb2602d41c4c9624174214b85bbe61",
    "example_log.jsonocel": "0cc54517f2c6ed5cec6d0f45caec322473d0f4247b07fab1fb1cb0710f3a670d",
}

for fname, want in EXPECTED_HASHES.items():
    got = hashlib.sha256((upstream / fname).read_bytes()).hexdigest()
    if got != want:
        raise SystemExit(f"SHA-256 mismatch for {fname}: got {got}, expected {want}")

# 02-public-pizza.csv: verbatim copy
shutil.copyfile(upstream / "pizza-log.csv", out / "02-public-pizza.csv")

# 20-public-pizza-excerpt.xes: first 150 traces byte-for-byte plus </log>
raw_xes = (upstream / "pizza-log.xes").read_bytes()
marker = b"</trace>"
pos = 0
for _ in range(150):
    idx = raw_xes.index(marker, pos)
    pos = idx + len(marker)
(out / "20-public-pizza-excerpt.xes").write_bytes(raw_xes[:pos] + b"</log>")

# 21-public-no-case-names.xes: verbatim copy
shutil.copyfile(
    upstream / "Experiment1_Synthetic.xes", out / "21-public-no-case-names.xes"
)

# 24-public-ocel20-example.json: replace invented first names with clerk-1..clerk-4
o20 = (upstream / "ocel20_example.jsonocel").read_text(encoding="utf-8")
for old, new in [
    ('"Mike"', '"clerk-1"'),
    ('"Tania"', '"clerk-2"'),
    ('"Luke"', '"clerk-3"'),
    ('"Mario"', '"clerk-4"'),
]:
    if old not in o20:
        raise SystemExit(f"Expected name {old} not found in ocel20_example.jsonocel")
    o20 = o20.replace(old, new)
(out / "24-public-ocel20-example.json").write_text(o20, encoding="utf-8")

# 25-public-ocel10-example.json: verbatim copy
shutil.copyfile(
    upstream / "example_log.jsonocel", out / "25-public-ocel10-example.json"
)
