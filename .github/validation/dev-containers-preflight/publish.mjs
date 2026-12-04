import fs from 'node:fs';
import path from 'node:path';
import {diagnosticKeys, failureCategories} from './picker-diagnostics.mjs';
import {sanitizeProductProof, sanitizeBannerDiagnostics, productStages, productFailureReasons} from '../remote-ssh-stage1/product-proof.mjs';
import {sanitizeObservationDiagnostics} from '../remote-ssh-stage1/product-exercise.mjs';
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
  'container-attached', 'workspace-open', 'proof-validation', 'product-stage', 'product-reload-request', 'product-reload-ack',
  'product-fresh-host', 'product-fresh-witnesses', 'product-target-workbench', ...productStages];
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
const productRequested = process.env.CONTAINER_PRODUCT === '1';
const connectionProof = keys.every(k => checks[k]) && uiRemoteAuthority !== 'unobserved' && uiRemoteAuthority === workspaceRemoteAuthority;
const connectionPassed = connectionProof && (rc === '0' || productRequested && proof.connectionChecksPassed === true);
const productStatus = Object.fromEntries(['productInstalled', 'productWindowReloaded', 'productActivated',
  'productReloadAcknowledged', 'productFreshHostRegistered', 'productFreshUiWitness',
  'productFreshWorkspaceWitness', 'productTargetWorkbenchSelected'].map(k => [k, proof[k] === true]));
const productProof = sanitizeProductProof(proof.productProof);
const bannerDiagnostics = sanitizeBannerDiagnostics(proof.bannerDiagnostics);
const observationDiagnostics = sanitizeObservationDiagnostics(proof.observationDiagnostics);
const productPassed = productRequested && proof.containerProductRequested === true && connectionPassed && rc === '0' &&
  Object.values(productStatus).every(Boolean) && Object.values(productProof).every(Boolean);
const passed = rc === '0' && connectionPassed && (!productRequested || productPassed);
const failureReason = passed ? 'none' : productFailureReasons.has(proof.productFailureReason) ? proof.productFailureReason : 'operation-failed';
console.log(JSON.stringify({...checks, uiRemoteAuthority, workspaceRemoteAuthority, pickerDiagnostics, devContainersAttachQualified: connectionPassed,
  containerProductRequested: productRequested, ...productStatus, productProof, bannerDiagnostics, observationDiagnostics, failureReason,
  deepPairingQualified: productPassed, authQualified: productPassed,
  ...(productRequested ? {productCommit: 'b2a1709b0777911df8b5d54116ed31b9a5e34830'} : {}), vscodeVersion: '1.148.0',
  devContainersVersion: '0.486.0', failureStage: passed ? 'none' : stages.includes(stage) ? stage : 'desktop'}));
if (!passed) process.exitCode = 1;
