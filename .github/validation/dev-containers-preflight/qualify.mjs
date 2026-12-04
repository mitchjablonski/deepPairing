import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {category, scanPrivateLogs} from './picker-diagnostics.mjs';
import {sanitizeProductProof, sanitizeBannerDiagnostics, productFailureReasons} from '../remote-ssh-stage1/product-proof.mjs';
import {installContainerProduct, requestProductReload, requestProductActivation, readProductHost} from './install-container-product.mjs';
import {sanitizeObservationDiagnostics, getProductObservation} from '../remote-ssh-stage1/product-exercise.mjs';
const root = process.env.STAGE1_ROOT;
const packet = process.env.STAGE1_PACKET;
if (!root || !packet) process.exit(1);
const require = createRequire(path.join(root, 'deps/package.json'));
const {_electron} = require('playwright-core');
const pin = JSON.parse(fs.readFileSync(path.join(packet, 'pin.json'), 'utf8'));
const executable = '/usr/share/code/code';
const extensions = path.join(root, 'extensions');
const userData = path.join(root, 'user-data');
const container = fs.readFileSync(path.join(root, 'container-id'), 'utf8');
const name = fs.readFileSync(path.join(root, 'container-name'), 'utf8');
if (!/^[a-f0-9]{64}$/.test(container) || !/^dp767-container-[a-z0-9.-]+$/.test(name)) process.exit(1);
const proof = {xorgReady: fs.existsSync(path.join(root, 'xorg-ready')),
  attachCommandClicked: false, containerTargetRowSeen: false,
  containerTargetClicked: false, containerRemoteWindowSeen: false};
const diagnostics = {failureCategory: 'unclassified'};
const allowedAuthorities = ['dev-container', 'attached-container'];
const authorityProof = {uiRemoteAuthority: 'unobserved', workspaceRemoteAuthority: 'unobserved'};
const productMode = process.env.CONTAINER_PRODUCT === '1';
let connectionChecksPassed = false;
const productStatus = {productInstalled: false, productWindowReloaded: false, productActivated: false,
  productReloadAcknowledged: false, productFreshHostRegistered: false,
  productFreshUiWitness: false, productFreshWorkspaceWitness: false, productTargetWorkbenchSelected: false};
let productProof = sanitizeProductProof(null);
let bannerDiagnostics = sanitizeBannerDiagnostics(null);
let productFailureReason = 'operation-failed';
let observationDiagnostics = sanitizeObservationDiagnostics(null);
const save = () => {
  fs.writeFileSync(path.join(root, 'proof.json'), JSON.stringify({...proof, ...authorityProof,
    containerProductRequested: productMode, connectionChecksPassed, ...productStatus,
    productProof, bannerDiagnostics, productFailureReason, observationDiagnostics}), {mode: 0o600});
  fs.writeFileSync(path.join(root, 'picker-diagnostics.json'), JSON.stringify(diagnostics), {mode: 0o600});
};
const stage = value => { save(); fs.writeFileSync(path.join(root, 'failure-stage'), value); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const docker = args => execFileSync('docker', ['exec', '--user', 'smoke', container, ...args],
  {timeout: 7000, encoding: 'utf8', maxBuffer: 8192, stdio: ['ignore', 'pipe', 'pipe']});
let app;
let productExercise;
let productController;
let stopping = false;
async function stop() {
  if (!stopping) {
    stopping = true;
    try { if (productController) await productExercise.stopProduct(productController); } catch {}
    try { await app?.close(); } catch {}
  }
}
process.once('SIGTERM', () => { void stop().finally(() => process.exit(143)); });
process.once('SIGINT', () => { void stop().finally(() => process.exit(130)); });
async function command(win, title) {
  await win.keyboard.press('F1');
  const input = win.locator('.quick-input-widget input').first();
  await input.waitFor({state: 'visible', timeout: 10000});
  await input.fill('>' + title);
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\.\\\.\\\.$/, '(?:\\.\\.\\.|…)');
  const label = win.getByText(new RegExp('^' + escaped + '$'));
  const row = win.locator('.quick-input-list .monaco-list-row:visible').filter({has: label});
  await row.first().waitFor({state: 'visible', timeout: 10000});
  if (await row.count() !== 1) throw new Error();
  // Click the witnessed command itself; Enter can execute a stale selection.
  await row.click({timeout: 10000});
}
function ui() { try { return JSON.parse(fs.readFileSync(path.join(root, 'ui-proof.json'), 'utf8')); } catch { return {}; } }
function sampleUiStartup() {
  try {
    const startup = JSON.parse(fs.readFileSync(path.join(root, 'ui-startup.json'), 'utf8'));
    diagnostics.uiProbeModuleLoaded ||= startup.moduleLoaded === true;
    diagnostics.uiProbeActivated ||= startup.activated === true;
    diagnostics.uiProbeDesktopKindVerified ||= startup.desktopUiExtension === true;
  } catch {}
}
function sampleOwnedServer(commit) {
  const bases = ['/home/smoke/.vscode-server/bin/' + commit,
    '/home/smoke/.vscode-server/cli/servers/Stable-' + commit + '/server'];
  for (const base of bases) {
    try {
      // Only fixed booleans leave the exact owned container. In particular,
      // process arguments (which can contain server credentials) never leave.
      const result = JSON.parse(docker([base + '/node', '-e', `
        const fs = require('node:fs');
        const [base, commit] = process.argv.slice(1);
        const installed = require(base + '/product.json').commit === commit &&
          fs.statSync(base + '/bin/code-server').isFile() && (fs.statSync(base + '/bin/code-server').mode & 0o111) !== 0;
        let processStarted = false;
        for (const pid of fs.readdirSync('/proc').filter(value => /^[0-9]+$/.test(value)).slice(0, 1024)) {
          try {
            const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0');
            if (args[0] === base + '/node' && [base + '/out/server-main.js', base + '/out/vs/server/node/server.main.js'].includes(args[1])) processStarted = true;
          } catch {}
        }
        console.log(JSON.stringify({installed, processStarted}));
      `, base, commit]));
      diagnostics.serverInstalledBeforeUiAttached ||= result.installed === true;
      diagnostics.serverProcessStartedBeforeUiAttached ||= result.installed === true && result.processStarted === true;
    } catch {}
  }
}
try {
  proof.nonRootDesktop = process.geteuid() !== 0;
  if (!proof.nonRootDesktop) throw new Error();
  const provenance = JSON.parse(fs.readFileSync(path.join(root, 'package-proof.json'), 'utf8'));
  for (const k of ['packageOriginVerified', 'packageIdentityVerified', 'packagedSandboxVerified']) {
    proof[k] = provenance[k] === true;
    if (!proof[k]) throw new Error();
  }
  const libraries = execFileSync('ldd', [executable], {timeout: 10000, encoding: 'utf8', stdio: 'pipe'});
  if (/not found/.test(libraries)) throw new Error();
  proof.nativeLibrariesResolved = true;
  const product = JSON.parse(fs.readFileSync('/usr/share/code/resources/app/product.json', 'utf8'));
  const manifest = JSON.parse(fs.readFileSync('/usr/share/code/resources/app/package.json', 'utf8'));
  if (manifest.version !== '1.148.0' || !/^[a-f0-9]{40}$/.test(product.commit)) throw new Error();
  stage('extension-install');
  if (pin.id !== 'ms-vscode-remote.remote-containers' || pin.version !== '0.486.0' ||
    pin.engine !== '^1.101.0' || !pin.stableVerified || !pin.engineVerified) throw new Error();
  execFileSync('/usr/share/code/bin/code', ['--user-data-dir', userData, '--extensions-dir', extensions,
    '--install-extension', pin.id + '@' + pin.version, '--force'], {timeout: 120000, stdio: 'pipe'});
  const installed = fs.readdirSync(extensions).flatMap(entry => {
    try { return [JSON.parse(fs.readFileSync(path.join(extensions, entry, 'package.json'), 'utf8'))]; } catch { return []; }
  }).filter(p => p.publisher === 'ms-vscode-remote' && p.name === 'remote-containers');
  if (installed.length !== 1 || installed[0].version !== pin.version ||
    installed[0].engines?.vscode !== pin.engine || installed[0].__metadata?.isPreReleaseVersion === true) throw new Error();
  proof.extensionPinVerified = true;
  // Use the official VSIX installer so every extension-created window discovers
  // this UI witness in the isolated profile's actual extension registry.
  stage('ui-probe-install');
  execFileSync('/usr/share/code/bin/code', ['--user-data-dir', userData, '--extensions-dir', extensions,
    '--install-extension', path.join(root, 'ui-probe.vsix'), '--force'], {timeout: 60000, stdio: 'pipe'});
  try {
    const registered = execFileSync('/usr/share/code/bin/code', ['--user-data-dir', userData, '--extensions-dir', extensions,
      '--list-extensions', '--show-versions'], {timeout: 30000, encoding: 'utf8', maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe']});
    diagnostics.uiProbeRegistrationChecked = true;
    diagnostics.uiProbeRegistered = registered.split(/\r?\n/).includes('dp.container-ui-probe@0.0.1');
  } catch { diagnostics.uiProbeRegistrationChecked = false; }
  if (!diagnostics.uiProbeRegistrationChecked || !diagnostics.uiProbeRegistered) throw new Error();
  fs.mkdirSync(path.join(userData, 'User'), {recursive: true});
  fs.writeFileSync(path.join(userData, 'User/settings.json'), JSON.stringify({
    'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false, 'workbench.enableExperiments': false,
    'workbench.startupEditor': 'none', 'workbench.tips.enabled': false,
    'window.restoreWindows': 'none', 'git.enabled': false,
    'security.workspace.trust.enabled': false, 'window.dialogStyle': 'custom',
    'files.simpleDialog.enable': true,
    'dev.containers.copyGitConfig': false, 'dev.containers.gitCredentialHelperConfigLocation': 'none'
  }));
  stage('electron-start');
  app = await _electron.launch({executablePath: executable, args: [
    '--user-data-dir=' + userData, '--extensions-dir=' + extensions,
    '--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--disable-updates', '--disable-gpu', '--new-window'
  ], env: {...process.env, VSCODE_SKIP_PRELAUNCH: '1'}, timeout: 60000});
  let win = await app.firstWindow({timeout: 60000});
  proof.electronWindowCreated = true;
  await win.waitForSelector('.monaco-workbench', {timeout: 60000});
  proof.workbenchReady = true;
  sampleUiStartup();
  stage('docker-electron-readiness');
  // Run Docker in the actual Electron main process, whose environment was
  // sanitized at launch. Return only fixed diagnostics and the private short ID.
  const readiness = await app.evaluate(async (_electron, expected) => {
    try {
      const {execFileSync} = process.getBuiltinModule?.('node:child_process') ?? require('node:child_process');
      const options = {timeout: 7000, maxBuffer: 65536, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']};
      const entries = JSON.parse(execFileSync('docker', ['inspect', expected.id], options));
      const owned = entries.length === 1 && entries[0].Id === expected.id && entries[0].Name === '/' + expected.name &&
        entries[0].State?.Running === true && entries[0].Config?.Labels?.['dp767.owner'] === expected.name;
      const ids = execFileSync('docker', ['container', 'ls', '-aq', '--no-trunc'], options).trim().split(/\s+/).filter(Boolean);
      const short = expected.id.slice(0, 12);
      const unique = ids.every(id => /^[a-f0-9]{64}$/.test(id)) && ids.filter(id => id.startsWith(short)).length === 1;
      return {ready: owned && unique, short: owned && unique ? short : '', failureCategory: 'owned-container-mismatch'};
    } catch (error) {
      const text = String(error?.message || '') + String(error?.stderr || '');
      const failureCategory = /ENOENT/.test(text) ? 'docker-cli-unavailable' : /permission denied/i.test(text)
        ? 'docker-permission-denied' : /cannot connect|is the docker daemon running|error during connect/i.test(text)
          ? 'docker-daemon-unavailable' : 'unclassified';
      return {ready: false, short: '', failureCategory};
    }
  }, {id: container, name});
  proof.dockerOwnedTargetReady = readiness.ready === true;
  if (!proof.dockerOwnedTargetReady || !/^[a-f0-9]{12}$/.test(readiness.short)) {
    diagnostics.failureCategory = readiness.failureCategory;
    throw new Error();
  }
  stage('attach-command');
  await command(win, 'Dev Containers: Attach to Running Container...');
  proof.attachCommandClicked = true;
  stage('container-list');
  // Do not fill the old command input while the asynchronous picker changes.
  // Require the complete generated name as a token, not a prefix/default row.
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundary = value => new RegExp('(?:^|[^a-zA-Z0-9_.-])(?:' + value + ')(?:$|[^a-zA-Z0-9_.-])');
  const nameTarget = boundary(escapedName);
  const idTarget = boundary(container + '|' + readiness.short);
  const target = boundary(escapedName + '|' + container + '|' + readiness.short);
  const initialWindow = win;
  let row;
  let trustWarningAttempted = false;
  const trustWarningTitle = 'Attaching to a container may execute arbitrary code.';
  const trustWarningDetail = 'Only attach to a container if you trust its origin.';
  const listDeadline = Date.now() + 45000;
  while (Date.now() < listDeadline) {
    const windows = app.windows().filter(window => !window.isClosed());
    if (windows.length > 8) throw new Error();
    diagnostics.multipleWindowsSeen ||= windows.length > 1;
    const candidates = [];
    let commandPaletteStillVisible = false;
    for (const window of windows.slice(0, 8)) {
      try {
        const dialogs = window.locator('.monaco-dialog-box:visible');
        const warning = dialogs
          .filter({has: window.getByText(trustWarningTitle, {exact: true})})
          .filter({has: window.getByText(trustWarningDetail, {exact: true})});
        if (await warning.count() === 1) {
          diagnostics.trustWarningSeen = true;
          save();
          // Acknowledge only this documented warning, once, after the actual
          // Electron environment proved the exact owned running fixture.
          if (!trustWarningAttempted && proof.dockerOwnedTargetReady === true && await dialogs.count() === 1) {
            const button = warning.getByRole('button', {name: 'Got It', exact: true});
            if (await button.count() === 1) {
              trustWarningAttempted = true;
              await button.click({timeout: 5000});
              await warning.waitFor({state: 'hidden', timeout: 5000});
              diagnostics.trustWarningAcknowledged = true;
              save();
              continue;
            }
          }
        }
        const picker = window.locator('.quick-input-widget:visible');
        const visible = await picker.count() > 0;
        diagnostics.pickerVisible ||= visible;
        if (visible) {
          const value = await picker.locator('input').first().inputValue({timeout: 1000});
          commandPaletteStillVisible ||= value.startsWith('>');
          diagnostics.pickerRowsSeen ||= await picker.locator('.monaco-list-row:visible').count() > 0;
          const rows = picker.locator('.monaco-list-row:visible');
          diagnostics.targetNameSeen ||= await rows.filter({hasText: nameTarget}).count() > 0;
          diagnostics.targetIdSeen ||= await rows.filter({hasText: idTarget}).count() > 0;
          const matching = rows.filter({hasText: target});
          for (let index = 0, count = await matching.count(); index < count; index++) candidates.push({window, row: matching.nth(index)});
        }
        diagnostics.dialogSeen ||= await window.locator('.monaco-dialog-box:visible').count() > 0;
        diagnostics.notificationSeen ||= await window.locator('.notifications-list-container:visible').count() > 0;
        const messages = await window.locator('.monaco-dialog-box:visible, .notifications-list-container:visible')
          .evaluateAll(elements => elements.slice(0, 8).map(element => (element.textContent || '').slice(0, 8192)).join('\n'));
        const found = category(messages);
        if (found !== 'unclassified') diagnostics.failureCategory = found;
      } catch { /* A closing/reloading window is observed again next poll. */ }
    }
    diagnostics.commandPaletteStillVisible = commandPaletteStillVisible;
    if (candidates.length > 1) { diagnostics.targetAmbiguous = true; throw new Error(); }
    if (candidates.length === 1) {
      row = candidates[0].row;
      win = candidates[0].window;
      diagnostics.changedWindowSeen ||= win !== initialWindow;
      break;
    }
    diagnostics.changedWindowSeen ||= windows.some(window => window !== initialWindow);
    save();
    await sleep(500);
  }
  if (!row) throw new Error();
  proof.containerTargetRowSeen = true;
  stage('container-choice');
  await row.click({timeout: 10000});
  proof.containerTargetClicked = true;
  stage('container-attached');
  const attachDeadline = Date.now() + 150000;
  let nextStartupSample = 0;
  while (Date.now() < attachDeadline) {
    sampleUiStartup();
    if (Date.now() >= nextStartupSample) {
      sampleOwnedServer(product.commit);
      try {
        const remote = JSON.parse(docker(['cat', '/home/smoke/container-proof.json']));
        diagnostics.workspaceProbeActivatedBeforeUiAttached ||= allowedAuthorities.includes(remote.remoteAuthority) &&
          remote.remoteNameIsContainer === true && remote.workspaceExtension === true && remote.nonRootWorkspaceHost === true;
      } catch {}
      nextStartupSample = Date.now() + 5000;
    }
    const attachedWindows = app.windows().filter(window => !window.isClosed());
    diagnostics.multipleWindowsSeen ||= attachedWindows.length > 1;
    diagnostics.changedWindowSeen ||= attachedWindows.some(window => window !== initialWindow);
    for (const window of attachedWindows.slice(0, 8)) {
      try {
        const matching = window.locator('.quick-input-widget:visible .monaco-list-row:visible').filter({hasText: target});
        if (await matching.count() > 0) {
          diagnostics.targetPickerStillVisibleAfterClick = true;
          diagnostics.targetPickerSelectedAfterClick ||= await matching.evaluateAll(rows => rows.some(row => row.getAttribute('aria-selected') === 'true'));
        }
        diagnostics.dialogSeen ||= await window.locator('.monaco-dialog-box:visible').count() > 0;
        diagnostics.notificationSeen ||= await window.locator('.notifications-list-container:visible').count() > 0;
      } catch {}
    }
    save();
    if (fs.existsSync(path.join(root, 'ui-attached'))) break;
    await sleep(500);
  }
  if (!fs.existsSync(path.join(root, 'ui-attached'))) throw new Error();
  proof.containerRemoteWindowSeen = true;
  stage('workspace-open');
  // Request the documented command from the already-proven real workspace
  // extension host; preserve its own URI scheme/authority instead of typing
  // a path into an asynchronous desktop folder picker.
  docker(['sh', '-c', 'umask 077 && test ! -e /home/smoke/open-workspace-ack.json && test ! -e /home/smoke/open-workspace-request && printf %s dp767-open-workspace-v1 > /home/smoke/open-workspace-request']);
  diagnostics.workspaceOpenRequested = true;
  const openDeadline = Date.now() + 20000;
  while (Date.now() < openDeadline) {
    try {
      const ack = JSON.parse(docker(['cat', '/home/smoke/open-workspace-ack.json']));
      if (ack.requestConsumed === true) { diagnostics.workspaceOpenAcknowledged = true; break; }
    } catch {}
    await sleep(500);
  }
  save();
  if (!diagnostics.workspaceOpenAcknowledged) throw new Error();
  stage('proof-validation');
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const local = ui();
    authorityProof.uiRemoteAuthority = allowedAuthorities.includes(local.remoteAuthority) ? local.remoteAuthority : 'unobserved';
    proof.uiRemoteNameIsContainer = local.remoteNameIsContainer === true;
    proof.uiWorkspaceMarkerVerified = local.remoteWorkspaceMarkerVerified === true;
    proof.desktopUiExtension = local.desktopUiExtension === true;
    try {
      const remote = JSON.parse(docker(['cat', '/home/smoke/container-proof.json']));
      authorityProof.workspaceRemoteAuthority = allowedAuthorities.includes(remote.remoteAuthority) ? remote.remoteAuthority : 'unobserved';
      proof.remoteAuthoritiesMatch = authorityProof.uiRemoteAuthority !== 'unobserved' &&
        authorityProof.uiRemoteAuthority === authorityProof.workspaceRemoteAuthority;
      proof.workspaceRemoteNameIsContainer = remote.remoteNameIsContainer === true;
      for (const k of ['workspaceMarkerVerified', 'workspaceExtension', 'nonRootWorkspaceHost', 'desktopUi']) proof[k] = remote[k] === true;
      proof.workspaceVersionMatched = remote.vscodeVersion === '1.148.0';
      const bases = ['/home/smoke/.vscode-server/bin/' + product.commit,
        '/home/smoke/.vscode-server/cli/servers/Stable-' + product.commit + '/server'];
      proof.serverCommitMatched = false;
      for (const base of bases) {
        try {
          const serverCommit = docker([base + '/node', '-p', `require('${base}/product.json').commit`]).trim();
          docker(['test', '-x', base + '/bin/code-server']);
          if (serverCommit === product.commit) { proof.serverCommitMatched = true; break; }
        } catch {}
      }
      save();
      if (Object.values(proof).every(value => value === true)) break;
    } catch {}
    await sleep(1000);
  }
  save();
  if (Object.keys(proof).length !== 25 || !Object.values(proof).every(value => value === true)) throw new Error();
  connectionChecksPassed = true;
  save();
  if (productMode) {
    stage('product-install');
    installContainerProduct(container, product.commit);
    productStatus.productInstalled = true;
    stage('product-reload-request');
    requestProductReload(container);
    stage('product-reload-ack');
    const reloadDeadline = Date.now() + 60000;
    let reactivated = false;
    while (Date.now() < reloadDeadline) {
      try {
        if (!productStatus.productReloadAcknowledged) {
          const ack = readProductHost(container, 'reload-product-ack.json');
          if (ack.requestConsumed === true) {
            productStatus.productReloadAcknowledged = true;
            stage('product-fresh-host');
          }
        }
        const host = readProductHost(container, 'product-host-ready.json');
        if (productStatus.productReloadAcknowledged && host.productRegistered === true && host.workspaceProbeReactivated === true) {
          productStatus.productFreshHostRegistered = true;
          reactivated = true;
          save();
          break;
        }
      } catch {}
      await sleep(500);
    }
    if (!reactivated) throw new Error('extension-activation');
    stage('product-fresh-witnesses');
    // Discard earlier witnesses only after the new workspace host activated;
    // require both current UI/filesystem witnesses following the actual reload.
    fs.rmSync(path.join(root, 'ui-proof.json'), {force: true});
    docker(['rm', '-f', '/home/smoke/container-proof.json']);
    const freshDeadline = Date.now() + 30000;
    let fresh = false;
    while (Date.now() < freshDeadline) {
      try {
        const local = ui();
        productStatus.productFreshUiWitness ||= local.remoteNameIsContainer === true && local.remoteWorkspaceMarkerVerified === true &&
          local.desktopUiExtension === true && allowedAuthorities.includes(local.remoteAuthority);
        save();
        const remote = JSON.parse(docker(['cat', '/home/smoke/container-proof.json']));
        productStatus.productFreshWorkspaceWitness ||= remote.remoteNameIsContainer === true && remote.workspaceMarkerVerified === true &&
          remote.workspaceExtension === true && remote.nonRootWorkspaceHost === true && allowedAuthorities.includes(remote.remoteAuthority);
        save();
        fresh = local.remoteNameIsContainer === true && local.remoteWorkspaceMarkerVerified === true && local.desktopUiExtension === true &&
          remote.remoteNameIsContainer === true && remote.workspaceMarkerVerified === true && remote.workspaceExtension === true &&
          remote.nonRootWorkspaceHost === true && allowedAuthorities.includes(local.remoteAuthority) && local.remoteAuthority === remote.remoteAuthority;
        if (fresh) break;
      } catch {}
      await sleep(500);
    }
    if (!fresh) throw new Error('extension-activation');
    const owned = JSON.parse(execFileSync('docker', ['inspect', container], {timeout: 7000, encoding: 'utf8', maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe']}));
    if (owned.length !== 1 || owned[0].Id !== container || owned[0].Name !== '/' + name ||
      owned[0].Config?.Labels?.['dp767.owner'] !== name || owned[0].State?.Running !== true) throw new Error('extension-activation');
    stage('product-target-workbench');
    let productWindow;
    const windowDeadline = Date.now() + 30000;
    while (Date.now() < windowDeadline) {
      const candidates = [];
      const windows = app.windows().filter(page => !page.isClosed());
      if (windows.length > 8) throw new Error('extension-activation');
      for (const window of windows) {
        try {
          // This fixture item is shown by the real Desktop UI extension only
          // after allowed remote context, exact remote URI and actual marker
          // validation. Product content never creates or receives this witness.
          const witness = window.locator('.part.statusbar').getByText('DP767 verified container product workspace', {exact: true});
          if (await witness.count() === 1 && await witness.isVisible() &&
            await window.locator('.monaco-workbench').isVisible()) candidates.push(window);
        } catch {}
      }
      if (candidates.length > 1) throw new Error('extension-activation');
      if (candidates.length === 1) { productWindow = candidates[0]; break; }
      await sleep(500);
    }
    if (!productWindow) throw new Error('extension-activation');
    productStatus.productTargetWorkbenchSelected = true;
    productStatus.productWindowReloaded = true;
    stage('product-activate');
    productExercise = await import('./product-exercise.mjs');
    productController = await productExercise.prepareProduct({win: productWindow, containerId: container, root});
    requestProductActivation(container);
    const activationDeadline = Date.now() + 60000;
    while (Date.now() < activationDeadline) {
      try {
        const activation = readProductHost(container, 'product-activated.json');
        if (activation.remoteExtension === true && activation.productActive === true && activation.productOpened === true &&
          activation.remoteAuthority === authorityProof.workspaceRemoteAuthority) { productStatus.productActivated = true; break; }
      } catch {}
      await sleep(500);
    }
    if (!productStatus.productActivated) throw new Error('extension-activation');
    stage('product-readonly');
    productProof = sanitizeProductProof(await productExercise.exerciseProduct({win: productWindow, containerId: container, root, controller: productController}));
    observationDiagnostics = getProductObservation(productController);
    bannerDiagnostics = sanitizeBannerDiagnostics({
      reason: productProof.productRemoteReason ? 'remote' : 'not-observed',
      visible: productProof.productReadOnlyBannerVisible,
      bootstrapObserved: productProof.productRemoteBootstrapReadOnly
    });
    if (!Object.values(productProof).every(value => value === true)) throw new Error('product-exercise-failed');
    save();
  }
} catch (error) {
  if (productFailureReasons.has(error?.message)) productFailureReason = error.message;
  if (error?.productProof) productProof = sanitizeProductProof(error.productProof);
  bannerDiagnostics = sanitizeBannerDiagnostics(error?.bannerDiagnostics);
  observationDiagnostics = sanitizeObservationDiagnostics(error?.observationDiagnostics);
  scanPrivateLogs(path.join(userData, 'logs'), diagnostics);
  process.exitCode = 1;
}
finally { save(); await stop(); }
