# Harness deps, VS Code download, job-local shared libraries (no system install).
set -eo pipefail
cd "$JOB"
mkdir -p harness-deps && cd harness-deps
[ -f package.json ] || echo '{"name":"dp728-harness-deps","private":true}' > package.json
npm install --no-audit --no-fund --loglevel=error playwright-core@1.56.1 @vscode/test-electron@2.5.2 2>&1 | tail -3
cd "$JOB"
node -e '
const { downloadAndUnzipVSCode } = require(process.env.JOB + "/harness-deps/node_modules/@vscode/test-electron");
downloadAndUnzipVSCode({ version: "stable", cachePath: process.env.JOB + "/vscode-cache" }).then(p => console.log("CODE", p));
'
# Libraries Electron needs that box WSL lacks: fetched as .debs and EXTRACTED into
# the job dir (dpkg-deb -x), used via LD_LIBRARY_PATH. Nothing is installed.
mkdir -p debs sysroot && cd debs
for p in libnss3 libnspr4 libatk-bridge2.0-0t64 libsecret-1-0 libxss1; do
  ls ${p}_*.deb >/dev/null 2>&1 || apt-get download "$p" 2>&1 | grep -v "^W:" | tail -1 || echo "download failed: $p"
done
for d in *.deb; do dpkg-deb -x "$d" "$JOB/sysroot"; done
ls "$JOB/sysroot/usr/lib/x86_64-linux-gnu" | head -40
code=$(ls -d "$JOB"/vscode-cache/*/code 2>/dev/null | head -1)
echo "ldd missing (with job sysroot):"
LD_LIBRARY_PATH="$JOB/sysroot/usr/lib/x86_64-linux-gnu" ldd "$code" | grep "not found" || echo "none"
