# Job-local toolchain + build. Needs: BRANCH (harness branch), guard.sh sourced first.
set -eo pipefail
cd "$JOB"
if [ ! -x node/bin/node ]; then
  base=https://nodejs.org/dist/latest-v22.x
  curl -fsSL "$base/SHASUMS256.txt" -o SHASUMS256.txt
  tgz=$(grep -o 'node-v22[0-9.]*-linux-x64.tar.xz' SHASUMS256.txt | head -1)
  curl -fsSL "$base/$tgz" -o "$tgz"
  grep " $tgz\$" SHASUMS256.txt | sha256sum -c -
  mkdir -p node && tar -xJf "$tgz" -C node --strip-components=1
fi
export PATH="$JOB/bin:$JOB/node/bin:$PATH"
mkdir -p bin && corepack enable --install-directory "$JOB/bin" pnpm
node -v
if [ ! -d repo/.git ]; then git clone -q https://github.com/mitchjablonski/deepPairing.git repo; fi
cd repo && git fetch -q origin && git checkout -q -B "$BRANCH" "origin/$BRANCH"
echo "repo HEAD $(git rev-parse HEAD); origin/main $(git rev-parse origin/main)"
pnpm -v
pnpm install --frozen-lockfile --reporter=append-only 2>&1 | tail -5
pnpm build 2>&1 | tail -15
pnpm --filter deeppairing-vscode build 2>&1 | tail -5
ls packages/vscode-extension/dist packages/vscode-extension/web-dist | head
