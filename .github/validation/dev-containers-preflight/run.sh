#!/usr/bin/env bash
set -euo pipefail
umask 077
packet="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
shared="$packet/../remote-ssh-stage1"
test "$(id -u)" != 0
test "$(node --version)" = v22.13.0
source /etc/os-release
test "$ID:$VERSION_ID:$(uname -m)" = ubuntu:24.04:x86_64
root="$(mktemp -d "${RUNNER_TEMP:?}/dp767-container.XXXXXXXX")"
name="dp767-container-$(basename "$root" | tr '[:upper:]' '[:lower:]')"
image="$name"
container=""
imageBuilt=false
containerProduct=0
if [[ -n "${STAGE2_FILES:-}" ]]; then containerProduct=1; fi
stage=prerequisites
cleanup() {
  rc=$?
  trap - EXIT TERM INT
  # Exact-name fallback covers Docker creating successfully before its client
  # times out without returning an ID. Require this job's ownership label.
  owner="$(timeout 8 docker inspect --format '{{ index .Config.Labels "dp767.owner" }}' "$name" 2>/dev/null)" || owner=""
  if [[ "$owner" = "$name" ]]; then
    timeout 10 docker rm -f "$name" >/dev/null 2>&1 || rc=1
  elif [[ -n "$container" ]]; then
    rc=1
  fi
  imageOwner="$(timeout 8 docker image inspect --format '{{ index .Config.Labels "dp767.owner" }}' "$image" 2>/dev/null)" || imageOwner=""
  if [[ "$imageOwner" = "$name" ]]; then
    timeout 10 docker image rm "$image" >/dev/null 2>&1 || rc=1
  elif [[ "$imageBuilt" = true ]]; then
    rc=1
  fi
  # No volume prune, name-based generic volume deletion or unrelated cleanup.
  CONTAINER_PRODUCT="$containerProduct" node "$packet/publish.mjs" "$root" "$rc" "$stage" || rc=1
  case "$root" in "$RUNNER_TEMP"/dp767-container.*) timeout 5 rm -rf -- "$root";; esac
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
mkdir -p "$root"/{home,tmp,cache,config,deps,user-data,extensions}
export HOME="$root/home" TMPDIR="$root/tmp" XDG_CACHE_HOME="$root/cache" XDG_CONFIG_HOME="$root/config"
export npm_config_cache="$root/cache/npm" DOCKER_CONFIG="$root/config/docker"
timeout 10 docker version >"$root/docker-private.log" 2>&1
# Fail closed if another running container or a generic VS Code volume exists.
running="$(timeout 10 docker ps -q)"
vscodeVolumes="$(timeout 10 docker volume ls -q --filter name='^vscode$')"
test -z "$running"
test -z "$vscodeVolumes"
timeout 90 sudo apt-get update -qq >"$root/provision-private.log" 2>&1
timeout 150 sudo apt-get install --no-install-recommends -y xvfb xauth x11-utils libnss3 libnspr4 libatk-bridge2.0-0t64 libsecret-1-0 libxss1 libasound2t64 libgbm1 >>"$root/provision-private.log" 2>&1
stage=package-install
timeout --signal=TERM --kill-after=10s 240s bash "$shared/install-code.sh" "$root" >"$root/package-private.log" 2>&1
stage=dependencies
printf '%s\n' '{"private":true}' >"$root/deps/package.json"
timeout 120 npm --prefix "$root/deps" install --no-audit --no-fund --ignore-scripts --save-exact playwright-core@1.56.1 >"$root/dependencies-private.log" 2>&1
stage=ui-probe-package
timeout --signal=TERM --kill-after=10s 120s env STAGE1_PACKET="$packet" node "$packet/package-ui-probe.mjs" "$root" >"$root/ui-probe-package-private.log" 2>&1
stage=container-bootstrap
timeout 180 docker build --quiet --label "dp767.owner=$name" -t "$image" "$packet" >"$root/build-private.log" 2>&1
imageBuilt=true
container="$(timeout 15 docker create --name "$name" --label "dp767.owner=$name" --cpus 2 --memory 3g --pids-limit 512 "$image")"
[[ "$container" =~ ^[a-f0-9]{64}$ ]]
timeout 15 docker start "$container" >/dev/null
timeout 10 docker exec --user smoke "$container" test -f /home/smoke/workspace/.dp767-marker
if [[ "$containerProduct" = 1 ]]; then
  stage=product-stage
  test -d "$STAGE2_FILES"
  timeout 10 docker exec --user root "$container" mkdir -m 700 /home/smoke/stage2
  timeout 45 docker cp "$STAGE2_FILES/." "$container:/home/smoke/stage2/"
  timeout 10 docker exec --user root "$container" chown -R smoke:smoke /home/smoke/stage2
  timeout 15 docker exec --user smoke "$container" sh -c '
    cd /home/smoke/stage2 &&
    test "$(cat product-sha)" = b2a1709b0777911df8b5d54116ed31b9a5e34830 &&
    sha256sum --check --status checksums &&
    test "$(./node --version)" = v22.13.0
  '
fi
printf '%s' "$container" >"$root/container-id"
printf '%s' "$name" >"$root/container-name"
stage=desktop
# All inherited token/account environment is removed before desktop launch.
desktopTimeout=540s
if [[ "$containerProduct" = 1 ]]; then desktopTimeout=900s; fi
timeout --signal=TERM --kill-after=15s "$desktopTimeout" env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" XDG_CACHE_HOME="$XDG_CACHE_HOME" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" DOCKER_CONFIG="$DOCKER_CONFIG" STAGE1_ROOT="$root" STAGE1_PACKET="$packet" CONTAINER_PRODUCT="$containerProduct" xvfb-run -a -s '-screen 0 1280x800x24' bash "$shared/with-display.sh" >"$root/desktop-private.log" 2>&1
# Unexpected generic resources fail qualification, and are left to VM disposal.
vscodeVolumes="$(timeout 10 docker volume ls -q --filter name='^vscode$')"
test -z "$vscodeVolumes"
