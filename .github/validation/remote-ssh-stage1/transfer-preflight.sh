#!/usr/bin/env bash
set -euo pipefail
umask 077
root="${1:?}"
localDir="$(mktemp -d "$root/transfer.XXXXXXXX")"
remoteDir="$(timeout 8 ssh -F "$root/ssh_config" dp-smoke 'mktemp -d /tmp/dp767-transfer.XXXXXXXX')"
[[ "$remoteDir" =~ ^/tmp/dp767-transfer\.[[:alnum:]]{8}$ ]]
printf 'dp767-sftp-synthetic-roundtrip-v1\n' > "$localDir/source"
cat > "$localDir/batch" <<EOF
put "$localDir/source" "$remoteDir/payload"
get "$remoteDir/payload" "$localDir/roundtrip"
rm "$remoteDir/payload"
rmdir "$remoteDir"
EOF
timeout 15 sftp -F "$root/ssh_config" -b "$localDir/batch" dp-smoke
cmp --silent "$localDir/source" "$localDir/roundtrip"
# All local files live in the invocation's cleanup-owned root. If SFTP fails,
# the invocation removes its own container, including this unique remote tmp.
