# Sourced first by every box script (cat guard.sh <script> | ssh ... "wsl -e bash -l -s").
# Box rules: C:\RLF\handoff (LOCK / ACTIVE markers). Hard-exits; never just warns.
set -u
JOB=${JOB:-/root/dp-opus-728}
RLF=/mnt/c/RLF
if [ -e "$RLF/LOCK" ]; then echo "GUARD: $RLF/LOCK exists -> exit"; cat "$RLF/LOCK" 2>/dev/null | head -3; exit 90; fi
now=$(date -u +%s)
for m in "$RLF"/ACTIVE/*; do
  [ -f "$m" ] || continue
  case "$(basename "$m")" in dp-opus-728-*) continue;; esac
  if ! content=$(cat "$m" 2>/dev/null); then echo "GUARD: unreadable marker $m -> exit"; exit 91; fi
  exp=$(printf '%s\n' "$content" | sed -n 's/^expires_epoch=//p' | head -1)
  live=0; if [ -n "$exp" ] && [ "$exp" -gt "$now" ] 2>/dev/null; then live=1; fi
  if [ "$live" = 1 ] && printf '%s' "$content" | grep -qi exclusive; then echo "GUARD: live exclusive marker $(basename "$m") -> exit"; exit 92; fi
done
# Presence marker (ordinary job): every required key, self-checked, removed on exit.
MAXRT=${MAXRT:-1200}; MARGIN=${MARGIN:-600}
RUN_ID="dp-opus-728-$(date -u +%Y%m%dT%H%M%SZ)"
MARKER="$RLF/ACTIVE/$RUN_ID"
start=$(date -u +%Y-%m-%dT%H:%M:%SZ); expe=$((now + MAXRT + MARGIN))
printf 'owner=opus (deepPairing)\nlabel=%s\nsha=%s\nrun_id=%s\nstart_utc=%s\nmax_runtime_sec=%s\nmargin_sec=%s\nexpires_utc=%s\nexpires_epoch=%s\n' \
  "${LABEL:-vscode728}" "${SHA:-unknown}" "$RUN_ID" "$start" "$MAXRT" "$MARGIN" "$(date -u -d @$expe +%Y-%m-%dT%H:%M:%SZ)" "$expe" > "$MARKER" || { echo "GUARD: cannot write marker"; exit 93; }
for k in owner label sha run_id start_utc max_runtime_sec margin_sec expires_utc expires_epoch; do
  grep -q "^$k=." "$MARKER" || { echo "GUARD: marker missing $k"; rm -f "$MARKER"; exit 94; }
done
trap 'rm -f "$MARKER"; echo "marker $RUN_ID removed"' EXIT
echo "GUARD ok; marker $RUN_ID (expires $(date -u -d @$expe +%H:%M:%SZ))"
mkdir -p "$JOB"
export HOME="$JOB/home" XDG_CACHE_HOME="$JOB/cache" XDG_CONFIG_HOME="$JOB/config" XDG_DATA_HOME="$JOB/data"
export COREPACK_HOME="$JOB/corepack" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 npm_config_cache="$JOB/npm-cache" npm_config_store_dir="$JOB/pnpm-store"
export PLAYWRIGHT_BROWSERS_PATH="$JOB/pw-browsers" NO_COLOR=1 FORCE_COLOR=0 DEEPPAIRING_NO_OPEN=1 BROWSER=none
mkdir -p "$HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME"
[ -d "$JOB/node/bin" ] && export PATH="$JOB/bin:$JOB/node/bin:$PATH"
