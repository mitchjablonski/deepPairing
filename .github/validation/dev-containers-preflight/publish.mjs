import fs from 'node:fs';
import path from 'node:path';
import {diagnosticKeys, failureCategories} from './picker-diagnostics.mjs';
const [root, rc, shellStage] = process.argv.slice(2);
export const keys = ['packageOriginVerified', 'packageIdentityVerified', 'packagedSandboxVerified',
  'xorgReady', 'nativeLibrariesResolved', 'nonRootDesktop', 'extensionPinVerified',
  'electronWindowCreated', 'workbenchReady', 'uiRemoteNameIsContainer', 'uiWorkspaceMarkerVerified',
  'desktopUiExtension', 'workspaceRemoteNameIsContainer', 'workspaceMarkerVerified',
  'workspaceExtension', 'nonRootWorkspaceHost', 'desktopUi', 'workspaceVersionMatched', 'serverCommitMatched',
  'attachCommandClicked', 'containerTargetRowSeen', 'containerTargetClicked', 'containerRemoteWindowSeen', 'dockerOwnedTargetReady',
  'remoteAuthoritiesMatch'];
const stages = ['prerequisites', 'package-install', 'dependencies', 'ui-probe-package', 'container-bootstrap', 'desktop',
  'extension-install', 'ui-probe-install', 'electron-start', 'docker-electron-readiness', 'attach-command', 'container-list', 'container-choice',
  'container-attached', 'workspace-open', 'proof-validation'];
let proof = {};
try { proof = JSON.parse(fs.readFileSync(path.join(root, 'proof.json'), 'utf8')); } catch {}
let stage = shellStage;
try { stage = fs.readFileSync(path.join(root, 'failure-stage'), 'utf8'); } catch {}
const checks = Object.fromEntries(keys.map(k => [k, proof[k] === true]));
let diagnostics = {};
try { diagnostics = JSON.parse(fs.readFileSync(path.join(root, 'picker-diagnostics.json'), 'utf8')); } catch {}
const pickerDiagnostics = {...Object.fromEntries(diagnosticKeys.map(k => [k, diagnostics[k] === true])),
  failureCategory: failureCategories.includes(diagnostics.failureCategory) ? diagnostics.failureCategory : 'unclassified'};
const allowedAuthorities = ['dev-container', 'attached-container'];
const uiRemoteAuthority = allowedAuthorities.includes(proof.uiRemoteAuthority) ? proof.uiRemoteAuthority : 'unobserved';
const workspaceRemoteAuthority = allowedAuthorities.includes(proof.workspaceRemoteAuthority) ? proof.workspaceRemoteAuthority : 'unobserved';
const passed = rc === '0' && keys.every(k => checks[k]) && uiRemoteAuthority !== 'unobserved' && uiRemoteAuthority === workspaceRemoteAuthority;
console.log(JSON.stringify({...checks, uiRemoteAuthority, workspaceRemoteAuthority, pickerDiagnostics, devContainersAttachQualified: passed,
  deepPairingQualified: false, authQualified: false, vscodeVersion: '1.148.0',
  devContainersVersion: '0.486.0', failureStage: passed ? 'none' : stages.includes(stage) ? stage : 'desktop'}));
if (!passed) process.exitCode = 1;
