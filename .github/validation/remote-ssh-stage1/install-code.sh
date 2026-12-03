#!/usr/bin/env bash
set -euo pipefail
umask 077
root="${1:?}"
packet="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
version=1.148.0-1795526052
checksum=da33c10565e17b83f93508a365222f31bba116ab5c9e7bef7f562783943fd513
url=https://packages.microsoft.com/repos/code/pool/main/c/code/code_1.148.0-1795526052_amd64.deb
test "$(id -u)" != 0
test "$(dpkg --print-architecture)" = amd64
# Refuse to replace an existing installation or add/update a VS Code source.
test ! -e /usr/share/code/code
test ! -e /etc/apt/sources.list.d/vscode.list
test ! -e /etc/apt/sources.list.d/vscode.sources
mkdir -p "$root/package"
deb="$root/package/code_1.148.0-1795526052_amd64.deb"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --max-redirs 3 --max-time 120 --output "$deb" "$url"
printf '%s  %s\n' "$checksum" "$deb" | sha256sum --check --status
test "$(dpkg-deb --field "$deb" Package)" = code
test "$(dpkg-deb --field "$deb" Version)" = "$version"
test "$(dpkg-deb --field "$deb" Architecture)" = amd64
# Retain the verified payload for installed binary/helper comparison.
dpkg-deb --extract "$deb" "$root/package/payload"
node "$packet/verify-package.mjs" "$root" before
# Standard installer options. No apt source/signing key or unrelated CLI enrollment.
printf '%s\n' 'code code/add-microsoft-repo boolean false' 'code code/add-copilot-command boolean false' | sudo debconf-set-selections
sudo env DEBIAN_FRONTEND=noninteractive apt-get install --no-install-recommends -y "$deb"
node "$packet/verify-package.mjs" "$root" after
