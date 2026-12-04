import {execFileSync} from 'node:child_process';
const productSha = 'b2a1709b0777911df8b5d54116ed31b9a5e34830';
const identity = 'dp-validation.deeppairing-vscode@0.0.1';
function run(containerId, args, timeout = 10000) {
  if (!/^[a-f0-9]{64}$/.test(containerId)) throw new Error('product-copy-failed');
  return execFileSync('docker', ['exec', '--user', 'smoke', containerId, ...args],
    {timeout, encoding: 'utf8', maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
}
export function installContainerProduct(containerId, commit) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('vsix-install-failed');
  try {
    run(containerId, ['sh', '-c', `cd /home/smoke/stage2 && test "$(cat product-sha)" = ${productSha} && sha256sum --check --status checksums && test "$(./node --version)" = v22.13.0`], 30000);
  } catch { throw new Error('product-copy-failed'); }
  const bases = ['/home/smoke/.vscode-server/bin/' + commit,
    '/home/smoke/.vscode-server/cli/servers/Stable-' + commit + '/server'];
  let server;
  for (const base of bases) {
    try {
      if (run(containerId, [base + '/node', '-p', `require('${base}/product.json').commit`]).trim() !== commit) continue;
      run(containerId, ['test', '-x', base + '/bin/code-server']);
      server = base + '/bin/code-server';
      break;
    } catch {}
  }
  if (!server) throw new Error('vsix-install-failed');
  try { run(containerId, [server, '--install-extension', '/home/smoke/stage2/product.vsix', '--force', '--do-not-sync'], 90000); }
  catch { throw new Error('vsix-install-failed'); }
  try {
    const installed = run(containerId, [server, '--list-extensions', '--show-versions']);
    if (!installed.split(/\r?\n/).includes(identity)) throw new Error();
  } catch { throw new Error('extension-registration'); }
}
export function requestProductReload(containerId) {
  run(containerId, ['sh', '-c', 'umask 077 && test ! -e /home/smoke/stage2/reload-product && test ! -e /home/smoke/stage2/reload-product-ack.json && printf %s dp767-reload-product-v1 > /home/smoke/stage2/reload-product']);
}
export function requestProductActivation(containerId) {
  run(containerId, ['sh', '-c', 'umask 077 && test ! -e /home/smoke/stage2/activate-product && printf %s dp767-activate-product-v1 > /home/smoke/stage2/activate-product']);
}
export function readProductHost(containerId, member) {
  if (!['reload-product-ack.json', 'product-host-ready.json', 'product-activated.json'].includes(member)) throw new Error('extension-activation');
  return JSON.parse(run(containerId, ['cat', '/home/smoke/stage2/' + member], 5000));
}
