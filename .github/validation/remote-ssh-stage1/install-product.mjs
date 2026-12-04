import { execFileSync } from "node:child_process";

const extension = "dp-validation.deeppairing-vscode@0.0.1";
const productSha = "b2a1709b0777911df8b5d54116ed31b9a5e34830";

function ssh(config, command, timeout = 10000) {
  return execFileSync("ssh", ["-F", config, "dp-smoke", command], {
    timeout, encoding: "utf8", maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}

export function copyProduct(config) {
  ssh(config, [
    "umask 077",
    "mkdir /home/smoke/stage2",
    "cp -R /run/stage2/. /home/smoke/stage2/",
    "cd /home/smoke/stage2",
    `test "$(cat product-sha)" = ${productSha}`,
    "sha256sum --check --status checksums",
    'test "$(./node --version)" = v22.13.0',
  ].join(" && "), 45000);
}

export function installProduct(config, commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("server-commit");
  const roots = [
    `/home/smoke/.vscode-server/bin/${commit}`,
    `/home/smoke/.vscode-server/cli/servers/Stable-${commit}/server`,
  ];
  const select = `for base in ${roots.join(" ")}; do test -x "$base/bin/code-server" && server="$base/bin/code-server" && break; done`;
  const install = '"$server" --install-extension /home/smoke/stage2/product.vsix --force --do-not-sync';
  const list = '"$server" --list-extensions --show-versions';
  try { ssh(config, `${select}; test -n "$server" && ${install}`, 90000); }
  catch { throw new Error("vsix-install-failed"); }
  let installed;
  try { installed = ssh(config, `${select}; test -n "$server" && ${list}`); }
  catch { throw new Error("extension-registration"); }
  if (!installed.split(/\r?\n/).includes(extension)) throw new Error("extension-registration");
}

export function requestActivation(config) {
  ssh(config, "umask 077 && : > /home/smoke/stage2/activate-product");
}

export async function waitForProduct(config) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      const proof = JSON.parse(ssh(config, "cat /home/smoke/stage2/product-activated.json", 5000));
      if (proof.remoteExtension === true && proof.productActive === true && proof.productOpened === true) return;
    } catch { /* remote extension host may still be starting */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error("extension-activation");
}
