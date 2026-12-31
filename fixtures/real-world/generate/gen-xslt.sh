#!/bin/sh
# Generates 23-xslt-doctype.xes using xsltproc with doctype-system="log.dtd".
# Usage: ./gen-xslt.sh <output-dir>
set -eu

OUT="${1:?usage: gen-xslt.sh <output-dir>}"
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
mkdir -p "$OUT"
xsltproc -o "$OUT/23-xslt-doctype.xes" "$HERE/to-xes-doctype.xsl" "$HERE/scenario-s.xml"
