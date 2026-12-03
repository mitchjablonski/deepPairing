#!/usr/bin/env bash
set -euo pipefail
umask 077
root="${1:?}"
packet="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
version=1.148.0-1795526052
checksum=da33c10565e17b83f93508a365222f31bba116ab5c9e7bef7f562783943fd513
url=https://packages.microsoft.com/repos/code/pool/main/c/code/code_1.148.0-1795526052_amd64.deb
mark() { node "$packet/package-status.mjs" "$root" mark "$1" "$2"; }
milestone() { node "$packet/package-status.mjs" "$root" milestone "$1"; }
mark pre-admission package-root-user
test "$(id -u)" != 0
mark pre-admission package-architecture
test "$(dpkg --print-architecture)" = amd64
# Refuse to replace an existing installation or add/update a VS Code source.
mark pre-admission package-existing-code
test ! -e /usr/share/code/code
mark pre-admission package-existing-repository
test ! -e /etc/apt/sources.list.d/vscode.list
test ! -e /etc/apt/sources.list.d/vscode.sources
milestone packageAdmissionPassed
mark download package-download-failed
mkdir -p "$root/package"
deb="$root/package/code_1.148.0-1795526052_amd64.deb"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --max-redirs 3 --max-time 120 --output "$deb" "$url"
milestone packageDownloadCompleted
mark checksum-manifest package-checksum-mismatch
printf '%s  %s\n' "$checksum" "$deb" | sha256sum --check --status
milestone packageChecksumVerified
milestone packageOriginVerified
mark checksum-manifest package-manifest-mismatch
test "$(dpkg-deb --field "$deb" Package)" = code
test "$(dpkg-deb --field "$deb" Version)" = "$version"
test "$(dpkg-deb --field "$deb" Architecture)" = amd64
milestone packageManifestVerified
# Retain the verified payload for installed binary/helper comparison.
mark payload package-payload-extraction-failed
dpkg-deb --extract "$deb" "$root/package/payload"
milestone packagePayloadExtracted
mark payload package-source-snapshot-failed
node "$packet/verify-package.mjs" "$root" before
# Standard installer options. No apt source/signing key or unrelated CLI enrollment.
mark apt package-apt-options-failed
printf '%s\n' 'code code/add-microsoft-repo boolean false' 'code code/add-copilot-command boolean false' | sudo debconf-set-selections
mark apt package-apt-failed
sudo env DEBIAN_FRONTEND=noninteractive apt-get install --no-install-recommends -y "$deb"
milestone packageAptCompleted
mark post-install-verify package-operation-failed
node "$packet/verify-package.mjs" "$root" after
mark complete none
