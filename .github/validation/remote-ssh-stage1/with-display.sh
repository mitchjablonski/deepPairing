#!/usr/bin/env bash
set -euo pipefail
# Invoked only inside this invocation's xvfb-run. No X server is shared.
printf '%s' xorg-startup > "$STAGE1_ROOT/failure-stage"
timeout 10 xdpyinfo -display "${DISPLAY:?}" >"$STAGE1_ROOT/xorg-private.log" 2>&1
printf '%s' true > "$STAGE1_ROOT/xorg-ready"
exec node "$STAGE1_PACKET/qualify.mjs"
