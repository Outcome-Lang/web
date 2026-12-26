#!/usr/bin/env bash
# Puts the pinned outcome-lang (outcome-lang.pin) at ./outcome-lang, where the
# root dune file takes its libraries from.
#
#   tools/outcome-lang.sh                     fetches the commit from the pin's repository
#   OUTCOME_LANG=DIR tools/outcome-lang.sh    takes it from a clone in DIR (only read)
#
# It is a copy without outcome-lang's own dune-project, so that its libraries
# are this project's to use; it is not a checkout to work in.
set -euo pipefail
cd "$(dirname "$0")/.."
pin() { sed -n "s/^$1=//p" outcome-lang.pin; }
commit=$(pin commit)
repository=$(pin repository)
dir=outcome-lang
[[ $commit =~ ^[0-9a-f]{40}$ ]] || { echo "outcome-lang.pin: the commit is a full hash" >&2; exit 1; }
if [ "$(cat "$dir/.pinned" 2>/dev/null || true)" != "$commit" ]; then
  if [ -e "$dir" ] && [ ! -f "$dir/.pinned" ]; then
    echo "$dir is there and is not this script's copy of the pin: move it away" >&2
    exit 1
  fi
  rm -rf "$dir.new"
  mkdir "$dir.new"
  if [ -n "${OUTCOME_LANG:-}" ]; then from=$OUTCOME_LANG; at=$commit
  else
    from=$dir.new/.fetched; at=FETCH_HEAD
    git init -q "$from"
    git -C "$from" fetch -q --depth 1 "$repository" "$commit"
  fi
  git -C "$from" archive "$at" runtime std examples LICENSE | tar -x -C "$dir.new"
  rm -rf "$dir.new/.fetched" "$dir.new/runtime/dune-project"
  echo "$commit" > "$dir.new/.pinned"
  rm -rf "$dir"
  mv "$dir.new" "$dir"
fi
echo "outcome-lang $commit is at $dir"
