#!/bin/sh
# Generates Git log CSV fixtures (03 and 18) from temporary invented repositories.
# Usage: ./gen-git.sh <output-dir> <scratch-dir>
set -eu

OUT="${1:?usage: gen-git.sh <output-dir> <scratch-dir>}"
SCRATCH="${2:?usage: gen-git.sh <output-dir> <scratch-dir>}"
mkdir -p "$OUT" "$SCRATCH"

GIT_BIN="${GIT_BIN:-/usr/bin/git}"
REPO_03="$SCRATCH/repo-03"
REPO_18="$SCRATCH/repo-18"
rm -rf "$REPO_03" "$REPO_18"

commit_step() {
  repo="$1"; rel="$2"; step="$3"; ts="$4"; subj="$5"
  GIT_AUTHOR_NAME="Release Bot" \
  GIT_AUTHOR_EMAIL="release-bot@example.com" \
  GIT_COMMITTER_NAME="Release Bot" \
  GIT_COMMITTER_EMAIL="release-bot@example.com" \
  GIT_AUTHOR_DATE="$ts" \
  GIT_COMMITTER_DATE="$ts" \
  "$GIT_BIN" -C "$repo" commit --quiet --allow-empty \
    -m "$subj" \
    -m "Release: $rel
Step: $step"
}

# 03-git-log-newest-first.csv: Scenario S commits exported newest-first with trailers and %cI
"$GIT_BIN" init --quiet -b main "$REPO_03"
commit_step "$REPO_03" "rel-101" "review"  "2026-03-02T09:00:00Z" "Review rel-101"
commit_step "$REPO_03" "rel-101" "publish" "2026-03-02T10:00:00Z" "Publish rel-101"
commit_step "$REPO_03" "rel-102" "review"  "2026-03-02T09:00:00Z" "Review rel-102"
commit_step "$REPO_03" "rel-102" "edit"    "2026-03-02T09:30:00Z" "Edit rel-102"
commit_step "$REPO_03" "rel-102" "publish" "2026-03-02T10:00:00Z" "Publish rel-102"
commit_step "$REPO_03" "rel-103" "publish" "2026-03-02T10:00:00Z" "Publish rel-103"
commit_step "$REPO_03" "rel-104" "review"  "2026-03-02T09:00:00Z" "Review rel-104"
commit_step "$REPO_03" "rel-104" "edit"    "2026-03-02T09:30:00Z" "Edit rel-104"
commit_step "$REPO_03" "rel-104" "review"  "2026-03-02T09:45:00Z" "Second review rel-104"
commit_step "$REPO_03" "rel-104" "publish" "2026-03-02T10:00:00Z" "Publish rel-104"

{
  printf 'case,activity,timestamp\n'
  "$GIT_BIN" -C "$REPO_03" log \
    --format='%(trailers:key=Release,valueonly=true,separator=),%(trailers:key=Step,valueonly=true,separator=),%cI'
} > "$OUT/03-git-log-newest-first.csv"

# 18-git-log-stray-quote.csv: git log with unquoted subject containing "draft" and later a comma
"$GIT_BIN" init --quiet -b main "$REPO_18"
commit_step "$REPO_18" "rel-101" "review"  "2026-03-02T09:00:00Z" "Review rel-101"
commit_step "$REPO_18" "rel-101" "publish" "2026-03-02T10:00:00Z" "Publish rel-101"
commit_step "$REPO_18" "rel-102" "review"  "2026-03-02T09:00:00Z" "Review rel-102"
commit_step "$REPO_18" "rel-102" "edit"    "2026-03-02T09:30:00Z" "Update notes, fix typo"
commit_step "$REPO_18" "rel-102" "publish" "2026-03-02T10:00:00Z" "Publish rel-102"
commit_step "$REPO_18" "rel-103" "publish" "2026-03-02T10:00:00Z" "Publish rel-103"
commit_step "$REPO_18" "rel-104" "review"  "2026-03-02T09:00:00Z" "Review rel-104"
commit_step "$REPO_18" "rel-104" "edit"    "2026-03-02T09:30:00Z" "Edit rel-104"
commit_step "$REPO_18" "rel-104" "review"  "2026-03-02T09:45:00Z" 'Mark "draft" ready'
commit_step "$REPO_18" "rel-104" "publish" "2026-03-02T10:00:00Z" "Publish rel-104"

{
  printf 'case,activity,timestamp,subject\n'
  "$GIT_BIN" -C "$REPO_18" log \
    --format='%(trailers:key=Release,valueonly=true,separator=),%(trailers:key=Step,valueonly=true,separator=),%cI,%s'
} > "$OUT/18-git-log-stray-quote.csv"

rm -rf "$REPO_03" "$REPO_18"
