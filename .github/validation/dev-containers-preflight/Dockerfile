FROM ubuntu:24.04
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl tar bash libstdc++6 procps && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash smoke \
    && mkdir -p /home/smoke/workspace /home/smoke/.vscode-server/extensions/dp.container-workspace-probe-0.0.1 \
    && printf '%s' dp767-owned-container-workspace-v1 > /home/smoke/workspace/.dp767-marker
COPY workspace-probe/ /home/smoke/.vscode-server/extensions/dp.container-workspace-probe-0.0.1/
RUN chown -R smoke:smoke /home/smoke
USER smoke
WORKDIR /home/smoke/workspace
CMD ["sleep", "infinity"]
