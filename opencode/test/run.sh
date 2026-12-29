#!/bin/sh
# The bundle's tests, on whichever JS runtime is on PATH.
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
for js in node bun deno; do
    if command -v "$js" >/dev/null 2>&1; then
        case $js in deno) exec "$js" run --allow-all "$HERE/run.mjs" ;; *) exec "$js" "$HERE/run.mjs" ;; esac
    fi
done
echo "no JS runtime on PATH (bun, node or deno)" >&2
exit 2