# One harness run under Xvfb. Env: CHECKS (optional), OBSERVE_MS (optional), RUNTAG.
set -eo pipefail
cd "$JOB"
if [ -n "${BRANCH:-}" ] && [ -z "${HARNESS_REF:-}" ]; then git -C repo fetch -q origin && git -C repo checkout -q -B "$BRANCH" "origin/$BRANCH" && echo "harness at $(git -C repo rev-parse --short HEAD)"; fi
code=$(ls -d "$JOB"/vscode-cache/*/code | head -1)
OUT="$JOB/out/${RUNTAG:-run}-$(date -u +%Y%m%dT%H%M%SZ)"; mkdir -p "$OUT"
echo "OUT=$OUT"
HARNESS="$JOB/repo/packages/vscode-extension/e2e-vscode/harness.mjs"
if [ -n "${HARNESS_REF:-}" ]; then git -C repo fetch -q origin "$HARNESS_REF" && git -C repo show FETCH_HEAD:packages/vscode-extension/e2e-vscode/harness.mjs > "$OUT/harness.mjs" && HARNESS="$OUT/harness.mjs"; echo "harness from $HARNESS_REF $(git -C repo rev-parse --short FETCH_HEAD); repo at $(git -C repo rev-parse HEAD)"; fi
export DP_REPO="$JOB/repo" HARNESS_DEPS="$JOB/harness-deps" VSCODE_CACHE="$JOB/vscode-cache" OUT
export LD_LIBRARY_PATH="$JOB/sysroot/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export PORT_BASE=${PORT_BASE:-24000}
set +e
timeout ${HARNESS_TIMEOUT:-1080} xvfb-run -a -s "-screen 0 1600x1000x24" node "$HARNESS" > "$OUT/console.log" 2>&1
rc=$?
set -e
echo "harness rc=$rc"
grep -E "CHECK|ERROR|VS Code|follows" "$OUT/console.log" | head -40
# Own-process cleanup only (this job's VS Code / daemons, matched by job path).
pkill -f "$JOB/vscode-cache" 2>/dev/null || true
pkill -f "$JOB/repo/packages/mcp-server/dist/daemon" 2>/dev/null || true
ls "$OUT"
