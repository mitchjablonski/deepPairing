import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
const root = process.argv[2];
const packet = process.env.STAGE1_PACKET;
if (!root || !packet || !path.isAbsolute(root) || !path.isAbsolute(packet)) process.exit(1);
try {
  const source = path.join(packet, 'ui-probe');
  const original = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  if (original.publisher !== 'dp' || original.name !== 'container-ui-probe' || original.version !== '0.0.1' ||
    original.engines?.vscode !== '^1.148.0' || original.main !== './extension.cjs' ||
    JSON.stringify(original.extensionKind) !== '["ui"]' ||
    JSON.stringify(original.activationEvents) !== '["onStartupFinished"]' ||
    original.scripts || original.dependencies || original.devDependencies) throw new Error();
  const staging = path.join(root, 'ui-probe-package');
  fs.mkdirSync(staging, {mode: 0o700});
  fs.copyFileSync(path.join(source, 'extension.cjs'), path.join(staging, 'extension.cjs'));
  fs.copyFileSync(path.resolve(packet, '../../..', 'LICENSE'), path.join(staging, 'LICENSE.txt'));
  fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify({...original,
    license: 'MIT', displayName: 'Container UI fixture probe',
    description: 'Disposable hosted container attachment UI witness.', files: ['extension.cjs', 'LICENSE.txt']
  }, null, 2));
  const archive = path.join(root, 'ui-probe.vsix');
  execFileSync('npm', ['exec', '--yes', '--package=@vscode/vsce@4.1.0', '--', 'vsce', 'package',
    '--allow-missing-repository', '--no-yarn', '--out', archive],
  {cwd: staging, timeout: 90000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  if (!fs.lstatSync(archive).isFile() || fs.statSync(archive).size > 1024 * 1024) throw new Error();
  const entries = execFileSync('unzip', ['-Z1', archive], {timeout: 5000, maxBuffer: 65536, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']})
    .trim().split(/\r?\n/);
  const expected = ['[Content_Types].xml', 'extension.vsixmanifest', 'extension/package.json', 'extension/extension.cjs', 'extension/LICENSE.txt'];
  if (entries.length !== expected.length || new Set(entries).size !== entries.length ||
    entries.some(entry => !expected.includes(entry))) throw new Error();
  // Read only fixed approved members to memory: no archive path is extracted.
  for (const member of ['package.json', 'extension.cjs', 'LICENSE.txt']) {
    const wanted = fs.readFileSync(path.join(staging, member));
    const actual = execFileSync('unzip', ['-p', archive, 'extension/' + member],
      {timeout: 5000, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe']});
    if (!wanted.equals(actual)) throw new Error();
  }
} catch { process.exitCode = 1; }
