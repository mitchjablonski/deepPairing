# Build an exact PR head in the job clone. Needs: PR, PR_SHA. guard.sh sourced first.
set -eo pipefail
cd "$JOB/repo"
git fetch -q origin "${PR_REF:-pull/$PR/head}"
git checkout -q -f --detach "$PR_SHA"
test "$(git rev-parse HEAD)" = "$PR_SHA"
echo "repo at $(git rev-parse HEAD) (FETCH_HEAD $(git rev-parse FETCH_HEAD))"
rm -rf packages/vscode-extension/web-dist packages/vscode-extension/dist
pnpm install --frozen-lockfile --reporter=append-only 2>&1 | tail -3
pnpm build 2>&1 | grep -E "Tasks:|Cached:|error|ERR" | head -10
pnpm --filter deeppairing-vscode build 2>&1 | tail -2
# The extension must carry this head's web build.
diff -q packages/mcp-server/dist/web/index.html packages/vscode-extension/web-dist/index.html && echo "web-dist index matches mcp-server dist/web"
grep -o 'assets/index-[A-Za-z0-9_-]*\.js' packages/vscode-extension/web-dist/index.html
grep -l "sessionId" packages/vscode-extension/dist/daemon-bridge.js >/dev/null && echo "bridge has sessionId support"
git status --short | head -5
