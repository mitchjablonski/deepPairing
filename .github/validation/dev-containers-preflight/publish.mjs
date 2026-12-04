import fs from 'node:fs';
import path from 'node:path';
const [root, rc, shellStage] = process.argv.slice(2);
export const keys = ['packageOriginVerified', 'packageIdentityVerified', 'packagedSandboxVerified',
  'xorgReady', 'nativeLibrariesResolved', 'nonRootDesktop', 'extensionPinVerified',
  'electronWindowCreated', 'workbenchReady', 'uiRemoteNameIsContainer', 'uiWorkspaceMarkerVerified',
  'desktopUiExtension', 'workspaceRemoteNameIsContainer', 'workspaceMarkerVerified',
  'workspaceExtension', 'nonRootWorkspaceHost', 'desktopUi', 'workspaceVersionMatched', 'serverCommitMatched',
  'attachCommandClicked', 'containerTargetRowSeen', 'containerTargetClicked', 'containerRemoteWindowSeen'];
const stages = ['prerequisites', 'package-install', 'dependencies', 'container-bootstrap', 'desktop',
  'extension-install', 'electron-start', 'attach-command', 'container-list', 'container-choice',
  'container-attached', 'workspace-open', 'proof-validation'];
let proof = {};
try { proof = JSON.parse(fs.readFileSync(path.join(root, 'proof.json'), 'utf8')); } catch {}
let stage = shellStage;
try { stage = fs.readFileSync(path.join(root, 'failure-stage'), 'utf8'); } catch {}
const checks = Object.fromEntries(keys.map(k => [k, proof[k] === true]));
const passed = rc === '0' && keys.every(k => checks[k]);
console.log(JSON.stringify({...checks, devContainersAttachQualified: passed,
  deepPairingQualified: false, authQualified: false, vscodeVersion: '1.148.0',
  devContainersVersion: '0.486.0', failureStage: passed ? 'none' : stages.includes(stage) ? stage : 'desktop'}));
if (!passed) process.exitCode = 1;
