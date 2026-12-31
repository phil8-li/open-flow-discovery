#!/bin/sh
# Generates SQLite-based real-world corpus fixtures (01, 06-09, 13, 15, 16, 26-30).
# Usage: ./gen-sqlite.sh <output-dir>
set -eu

OUT="${1:?usage: gen-sqlite.sh <output-dir>}"
mkdir -p "$OUT"

# 01-sqlite-releases.csv: Scenario S via sqlite3 -csv -header (CRLF rows)
sqlite3 -csv -header :memory: "
CREATE TABLE releases(\"case\" TEXT, activity TEXT, timestamp TEXT);
INSERT INTO releases VALUES
  ('rel-101','review','2026-03-02T09:00:00Z'),
  ('rel-101','publish','2026-03-02T10:00:00Z'),
  ('rel-102','review','2026-03-02T09:00:00Z'),
  ('rel-102','edit','2026-03-02T09:30:00Z'),
  ('rel-102','publish','2026-03-02T10:00:00Z'),
  ('rel-103','publish','2026-03-02T10:00:00Z'),
  ('rel-104','review','2026-03-02T09:00:00Z'),
  ('rel-104','edit','2026-03-02T09:30:00Z'),
  ('rel-104','review','2026-03-02T09:45:00Z'),
  ('rel-104','publish','2026-03-02T10:00:00Z');
SELECT \"case\", activity, timestamp FROM releases ORDER BY rowid;
" > "$OUT/01-sqlite-releases.csv"

# 06-sqlite-tabs.tsv: Scenario S via sqlite3 -tabs -header (LF rows)
sqlite3 -tabs -header :memory: "
CREATE TABLE releases(\"case\" TEXT, activity TEXT, timestamp TEXT);
INSERT INTO releases VALUES
  ('rel-101','review','2026-03-02T09:00:00Z'),
  ('rel-101','publish','2026-03-02T10:00:00Z'),
  ('rel-102','review','2026-03-02T09:00:00Z'),
  ('rel-102','edit','2026-03-02T09:30:00Z'),
  ('rel-102','publish','2026-03-02T10:00:00Z'),
  ('rel-103','publish','2026-03-02T10:00:00Z'),
  ('rel-104','review','2026-03-02T09:00:00Z'),
  ('rel-104','edit','2026-03-02T09:30:00Z'),
  ('rel-104','review','2026-03-02T09:45:00Z'),
  ('rel-104','publish','2026-03-02T10:00:00Z');
SELECT \"case\", activity, timestamp FROM releases ORDER BY rowid;
" > "$OUT/06-sqlite-tabs.tsv"

# 07-sqlite-pipe.txt: Scenario S via sqlite3 -list -header (pipe-separated, custom headers)
sqlite3 -list -header :memory: "
CREATE TABLE releases(release_id TEXT, step_name TEXT, done_at TEXT);
INSERT INTO releases VALUES
  ('rel-101','review','2026-03-02T09:00:00Z'),
  ('rel-101','publish','2026-03-02T10:00:00Z'),
  ('rel-102','review','2026-03-02T09:00:00Z'),
  ('rel-102','edit','2026-03-02T09:30:00Z'),
  ('rel-102','publish','2026-03-02T10:00:00Z'),
  ('rel-103','publish','2026-03-02T10:00:00Z'),
  ('rel-104','review','2026-03-02T09:00:00Z'),
  ('rel-104','edit','2026-03-02T09:30:00Z'),
  ('rel-104','review','2026-03-02T09:45:00Z'),
  ('rel-104','publish','2026-03-02T10:00:00Z');
SELECT release_id, step_name, done_at FROM releases ORDER BY rowid;
" > "$OUT/07-sqlite-pipe.txt"

# 08-windows-1252.csv: Scenario S with accented notes, encoded to Windows-1252
sqlite3 -csv -header :memory: "
CREATE TABLE releases(\"case\" TEXT, activity TEXT, timestamp TEXT, notes TEXT);
INSERT INTO releases VALUES
  ('rel-101','review','2026-03-02T09:00:00Z','Résumé vérifié'),
  ('rel-101','publish','2026-03-02T10:00:00Z','Publié'),
  ('rel-102','review','2026-03-02T09:00:00Z','Première révision'),
  ('rel-102','edit','2026-03-02T09:30:00Z','Modifié après revue'),
  ('rel-102','publish','2026-03-02T10:00:00Z','Publié'),
  ('rel-103','publish','2026-03-02T10:00:00Z','Déployé sans revue'),
  ('rel-104','review','2026-03-02T09:00:00Z','Première révision'),
  ('rel-104','edit','2026-03-02T09:30:00Z','Corrigé'),
  ('rel-104','review','2026-03-02T09:45:00Z','Deuxième révision'),
  ('rel-104','publish','2026-03-02T10:00:00Z','Publié');
SELECT \"case\", activity, timestamp, notes FROM releases ORDER BY rowid;
" | iconv -f UTF-8 -t WINDOWS-1252 > "$OUT/08-windows-1252.csv"

# 09-utf16le-tabs.txt: Scenario S tabs with BOM, encoded to UTF-16LE (Unicode text export shape)
{ printf '\357\273\277'; cat "$OUT/06-sqlite-tabs.tsv"; } | iconv -f UTF-8 -t UTF-16LE > "$OUT/09-utf16le-tabs.txt"

# 13-same-day-dates.csv: sqlite3 date() outputs date-only values
sqlite3 -csv -header :memory: "
CREATE TABLE releases(\"case\" TEXT, activity TEXT, raw_time TEXT);
INSERT INTO releases VALUES
  ('rel-131','review','2026-03-02T09:00:00Z'),
  ('rel-131','publish','2026-03-02T10:00:00Z'),
  ('rel-132','review','2026-03-01T16:00:00Z'),
  ('rel-132','publish','2026-03-02T10:00:00Z');
SELECT \"case\", activity, date(raw_time) AS timestamp FROM releases ORDER BY rowid;
" > "$OUT/13-same-day-dates.csv"

# 15-redelivered-events.csv: False-clear trap (W8) — repeated event_id exported at later timestamp
sqlite3 -csv -header :memory: "
CREATE TABLE exports(\"case\" TEXT, activity TEXT, timestamp TEXT, event_id TEXT);
INSERT INTO exports VALUES
  ('rel-151','review','2026-03-02T09:00:00Z','e1'),
  ('rel-151','edit','2026-03-02T09:30:00Z','e2'),
  ('rel-151','review','2026-03-02T09:45:00Z','e1'),
  ('rel-151','publish','2026-03-02T10:00:00Z','e3');
SELECT \"case\", activity, timestamp, event_id FROM exports ORDER BY rowid;
" > "$OUT/15-redelivered-events.csv"

# 16-two-teams-spelling.csv: False-clear trap (W1) — UNION ALL of two tables with "Edit " spelling
sqlite3 -csv -header :memory: "
CREATE TABLE team_a(\"case\" TEXT, activity TEXT, timestamp TEXT);
CREATE TABLE team_b(\"case\" TEXT, activity TEXT, timestamp TEXT);
INSERT INTO team_a VALUES
  ('rel-161','review','2026-03-02T09:00:00Z'),
  ('rel-161','publish','2026-03-02T10:00:00Z'),
  ('rel-162','review','2026-03-02T09:00:00Z'),
  ('rel-162','publish','2026-03-02T10:00:00Z');
INSERT INTO team_b VALUES
  ('rel-161','Edit ','2026-03-02T09:30:00Z');
SELECT \"case\", activity, timestamp FROM (
  SELECT \"case\", activity, timestamp FROM team_a
  UNION ALL
  SELECT \"case\", activity, timestamp FROM team_b
) ORDER BY \"case\", timestamp;
" > "$OUT/16-two-teams-spelling.csv"

# 26-ocel-unlinked-edit.json: False-clear trap (W4) — OCEL 2.0 edit event with empty relationships
sqlite3 :memory: "
SELECT json_pretty(json_object(
  'objectTypes', json_array(
    json_object('name', 'release', 'attributes', json_array(json_object('name', 'meta', 'type', 'object'))),
    json_object('name', 'document', 'attributes', json_array())
  ),
  'eventTypes', json_array(
    json_object('name', 'review', 'attributes', json_array()),
    json_object('name', 'edit', 'attributes', json_array()),
    json_object('name', 'publish', 'attributes', json_array())
  ),
  'objects', json_array(
    json_object(
      'id', 'rel-261',
      'type', 'release',
      'attributes', json_array(
        json_object(
          'name', 'meta',
          'time', '2026-03-02T08:00:00Z',
          'value', json_object('channel', 'stable', 'tags', json_array('v1', 'rc'))
        )
      )
    ),
    json_object('id', 'doc-261', 'type', 'document', 'attributes', json_array())
  ),
  'events', json_array(
    json_object(
      'id', 'e1',
      'type', 'review',
      'time', '2026-03-02T09:00:00Z',
      'attributes', json_array(),
      'relationships', json_array(
        json_object('objectId', 'rel-261', 'qualifier', 'reviewed'),
        json_object('objectId', 'doc-261', 'qualifier', 'notes')
      )
    ),
    json_object(
      'id', 'e2',
      'type', 'edit',
      'time', '2026-03-02T09:30:00Z',
      'attributes', json_array(),
      'relationships', json_array()
    ),
    json_object(
      'id', 'e3',
      'type', 'publish',
      'time', '2026-03-02T10:00:00Z',
      'attributes', json_array(),
      'relationships', json_array(
        json_object('objectId', 'rel-261', 'qualifier', 'published')
      )
    )
  )
));
" > "$OUT/26-ocel-unlinked-edit.json"

# 27-ocel-duplicate-key.json: OCEL 2.0 with duplicate key via sqlite3 json_group_object
sqlite3 :memory: "
CREATE TABLE dup_ev(k TEXT, v TEXT, is_json INT);
INSERT INTO dup_ev VALUES
  ('id', 'e1', 0),
  ('type', 'edit', 0),
  ('type', 'review', 0),
  ('time', '2026-03-02T09:00:00Z', 0),
  ('relationships', json_array(json_object('objectId', 'rel-271', 'qualifier', 'target')), 1);
SELECT json_pretty(json_object(
  'objectTypes', json_array(json_object('name', 'release', 'attributes', json_array())),
  'eventTypes', json_array(
    json_object('name', 'review', 'attributes', json_array()),
    json_object('name', 'edit', 'attributes', json_array()),
    json_object('name', 'publish', 'attributes', json_array())
  ),
  'objects', json_array(
    json_object('id', 'rel-271', 'type', 'release', 'attributes', json_array())
  ),
  'events', json_array(
    json((SELECT json_group_object(k, CASE WHEN is_json=1 THEN json(v) ELSE v END) FROM dup_ev)),
    json_object(
      'id', 'e2',
      'type', 'publish',
      'time', '2026-03-02T10:00:00Z',
      'relationships', json_array(json_object('objectId', 'rel-271', 'qualifier', 'target'))
    )
  )
));
" > "$OUT/27-ocel-duplicate-key.json"

# 28-json-lost-range.json: flow-check JSON with lost sequence range [[2, 3]]
sqlite3 :memory: "
SELECT json_pretty(json_object(
  'events', json_array(
    json_object('id', 'e0', 'stream', 'rel-281', 'step', 'review', 'seq', 0),
    json_object('id', 'e1', 'stream', 'rel-281', 'step', 'publish', 'seq', 1),
    json_object('id', 'e4', 'stream', 'rel-281', 'step', 'publish', 'seq', 4)
  ),
  'missing', json_array(json_array(2, 3)),
  'policy', json_object(
    'scope', 'rel-281',
    'complete', json('true'),
    'rules', json_array(
      json_object(
        'id', 'release-review',
        'before', 'publish',
        'require', json_array('review'),
        'reset', 'edit'
      )
    )
  )
));
" > "$OUT/28-json-lost-range.json"

# 29-streams-crlf.jsonl: Three interleaved streams with CRLF line endings
sqlite3 :memory: <<'SQL' > "$OUT/29-streams-crlf.jsonl"
.separator "|" "\r\n"
CREATE TABLE lines(line TEXT);
INSERT INTO lines VALUES
  (json_object('id','e1','stream','rel-291','step','review','seq',0)),
  (json_object('id','e3','stream','rel-292','step','review','seq',0)),
  (json_object('id','e5','stream','rel-293','step','review','seq',0)),
  (json_object('stream','rel-292','missing',json_array(json_array(1,2)))),
  (json_object('id','e6','stream','rel-293','step','edit','seq',1)),
  (json_object('id','e2','stream','rel-291','step','publish','seq',1)),
  (json_object('id','e4','stream','rel-292','step','publish','seq',3)),
  (json_object('id','e7','stream','rel-293','step','publish','seq',2));
SELECT line FROM lines ORDER BY rowid;
SQL

# 30-stream-cut-off.jsonl: 29 cut off in the middle of line 8 using head -c
SIZE=$(wc -c < "$OUT/29-streams-crlf.jsonl" | tr -d ' ')
CUT=$((SIZE - 20))
head -c "$CUT" "$OUT/29-streams-crlf.jsonl" > "$OUT/30-stream-cut-off.jsonl"
