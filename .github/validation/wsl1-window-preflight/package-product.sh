#!/usr/bin/env bash
set -euo pipefail
umask 022
product="${1:?}"
files="${2:?}"
expected="${3:?}"
probe="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/workspace-probe" && pwd)"
phase() { printf '%s' "$1" > "$TMPDIR/package-phase"; }
cd "$product"
phase checkout
test "$(git rev-parse HEAD)" = "$expected"
test "$(node --version)" = v22.13.0
test "$(pnpm --version)" = 10.33.0
test "$(node -p 'require("./package.json").packageManager')" = pnpm@10.33.0
phase dependencies
pnpm install --frozen-lockfile
phase build
pnpm exec turbo build --filter=deeppairing-vscode
phase bundle
git -c core.filemode=false diff --exit-code HEAD -- claude-plugin/server
test -z "$(git -c core.filemode=false status --porcelain -- claude-plugin/server)"

phase vsix
ext="$product/packages/vscode-extension"
staging="$(mktemp -d "$TMPDIR/dp-vsix.XXXXXXXX")"
mkdir -p "$staging/node_modules/ws" "$files"
cp -R "$ext"/{dist,web-dist,resources} "$staging/"
cp -R "$ext/node_modules/ws/." "$staging/node_modules/ws/"
cp "$product/LICENSE" "$staging/LICENSE"
node --input-type=module - "$ext" "$staging" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const [source, staging] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
const ws = JSON.parse(fs.readFileSync(path.join(staging, 'node_modules/ws/package.json'), 'utf8'));
const {private: _private, scripts: _scripts, devDependencies: _devDependencies, ...ext} = manifest;
if (ext.name !== 'deeppairing-vscode' || ext.version !== '0.0.1' ||
    Object.keys(ext.dependencies).join() !== 'ws' || ws.name !== 'ws') throw new Error('fixture identity');
fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify({
  ...ext, publisher: 'dp-validation', license: 'MIT', dependencies: {ws: ws.version},
}, null, 2));
NODE
(cd "$staging" && npm exec --yes --package=@vscode/vsce@4.1.0 -- \
  vsce package --allow-missing-repository --no-yarn --out "$files/product.vsix")
phase contents
unpack="$(mktemp -d "$TMPDIR/dp-vsix-check.XXXXXXXX")"
unzip -q "$files/product.vsix" -d "$unpack"
for directory in dist web-dist resources; do
  diff -qr "$ext/$directory" "$unpack/extension/$directory"
done
cmp "$staging/package.json" "$unpack/extension/package.json"
diff -qr "$staging/node_modules/ws" "$unpack/extension/node_modules/ws"
phase stage
probe_staging="$(mktemp -d "$TMPDIR/dp-probe.XXXXXXXX")"
cp "$probe"/{package.json,extension.cjs} "$probe_staging/"
cp "$product/LICENSE" "$probe_staging/LICENSE"
(cd "$probe_staging" && npm exec --yes --package=@vscode/vsce@4.1.0 -- \
  vsce package --allow-missing-repository --no-dependencies --out "$files/probe.vsix")
printf '%s\n' "$expected" > "$files/product-sha"
(cd "$files" && sha256sum product.vsix probe.vsix product-sha > checksums)
