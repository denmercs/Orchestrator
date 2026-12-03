#!/bin/sh
# Portable Paseo nudger (macOS / Linux). Prefer --once so a 2-minute LaunchAgent cannot overlap.
set -e
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$DIR/paseo-nudger.mjs" "$@"
