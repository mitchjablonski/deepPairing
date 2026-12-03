FROM ubuntu:24.04
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server ca-certificates curl tar bash libstdc++6 && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash smoke && passwd -d smoke \
    && mkdir -p /run/sshd /home/smoke/workspace /home/smoke/.ssh /home/smoke/.vscode-server/extensions/dp.remote-ssh-probe-0.0.1 \
    && chown -R smoke:smoke /home/smoke
COPY probe/ /home/smoke/.vscode-server/extensions/dp.remote-ssh-probe-0.0.1/
COPY sshd_config /etc/ssh/sshd_config
CMD ["/bin/bash", "-c", "install -o smoke -g smoke -m 600 /run/keys/client.pub /home/smoke/.ssh/authorized_keys && chmod 700 /home/smoke/.ssh && exec /usr/sbin/sshd -D -e"]
