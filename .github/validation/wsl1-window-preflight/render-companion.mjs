import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// This is a narrow renderer/read-only witness, not WSL or auth qualification.
const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const SNAPSHOT = 'Stage 2 snapshot witness';
const LIVE = 'Stage 2 live witness';
const [executablePath, userData, extensionsDir, attachProbe, distro, workspace, root] = process.argv.slice(2);
let app;
let phase = 'arguments';
let documentFrame;
let documentPage;
let lifecycleFailed = false;
let closing = false;
const nonce = randomUUID();
const nonceKey = `__dp767Document_${randomUUID().replaceAll('-', '')}`;
const proof = {
  stage: 'wsl1-companion-read', passed: false,
  productSnapshotRendered: false, productLiveRendered: false,
  productReadOnlyBannerVisible: false, productRemoteReason: false,
  sameCompanionDocument: false, liveAbsentBeforeSeed: false,
  controllerControlsPassed: false, productHttpObserved: false,
  productWebSocketObserved: false, productAuthorizationAbsent: false,
  liveSeedAttributed: false, controllerMarkerNotSeenOnUnexpectedRoute: false,
  deepPairingQualified: false, authQualified: false,
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function reject() { throw new Error('witness-failed'); }
function publish() {
  const destination = path.join(root, 'companion-proof.json');
  const temporary = path.join(root, 'companion-proof.tmp');
  fs.writeFileSync(temporary, JSON.stringify(proof), { mode: 0o600 });
  fs.renameSync(temporary, destination);
}
async function wsl(args) {
  const { stdout } = await execute('wsl.exe', ['-d', distro, '--exec', ...args], {
    timeout: 20000, maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true,
  });
  return stdout;
}
async function controller(action) {
  if (!['seed-live', 'proof'].includes(action)) reject();
  return JSON.parse(await wsl([
    '/root/dp767-activation/node', '/root/dp767-activation/wsl-controller.mjs', action, workspace,
  ]));
}
const monitored = new WeakSet();
const frameChanges = new WeakMap();
const deadPages = new WeakSet();
function monitor(page) {
  if (monitored.has(page)) return;
  monitored.add(page);
  page.on('close', () => {
    deadPages.add(page);
    if (page === documentPage && !closing) lifecycleFailed = true;
  });
  page.on('crash', () => {
    deadPages.add(page);
    if (page === documentPage) lifecycleFailed = true;
  });
  page.on('framenavigated', frame => {
    frameChanges.set(frame, (frameChanges.get(frame) || 0) + 1);
    if (frame === documentFrame) lifecycleFailed = true;
  });
  page.on('framedetached', frame => {
    frameChanges.set(frame, (frameChanges.get(frame) || 0) + 1);
    if (frame === documentFrame) lifecycleFailed = true;
  });
}
async function sameDocument() {
  if (lifecycleFailed || !documentFrame || !documentPage || documentPage.isClosed() ||
      documentFrame.isDetached() || !documentPage.frames().includes(documentFrame)) reject();
  if (await documentFrame.evaluate(key => document[key], nonceKey) !== nonce) reject();
  if (lifecycleFailed) reject();
}
async function discover() {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    for (const page of app.context().pages()) {
      monitor(page);
      for (const frame of page.frames()) {
        const generation = frameChanges.get(frame) || 0;
        let visible = false;
        try {
          const banner = frame.locator('[data-testid="webview-writes-banner"][data-reason="remote"]');
          visible = await banner.count() === 1 && await banner.isVisible();
        } catch { continue; }
        if (!visible) continue;
        if (deadPages.has(page) || frame.isDetached() ||
            generation !== (frameChanges.get(frame) || 0)) reject();
        // Pin before reading any product content. Never recover by selecting a
        // replacement Page/Frame after this point. Events and a document-local
        // nonce cover navigation even when Playwright retains the Frame object.
        documentPage = page;
        documentFrame = frame;
        await frame.evaluate(({ key, value }) => {
          Object.defineProperty(document, key, { value, configurable: false, writable: false });
        }, { key: nonceKey, value: nonce });
        await sameDocument();
        const banner = frame.locator('[data-testid="webview-writes-banner"][data-reason="remote"]');
        if (!await banner.isVisible() || !(await banner.textContent() || '').includes(
          'Remote workspace: the VS Code view is read-only here.')) reject();
        await sameDocument();
        return;
      }
    }
    await wait(200);
  }
  reject();
}
async function render(title) {
  await sameDocument();
  const item = documentFrame.getByText(title, { exact: true });
  await item.first().waitFor({ state: 'visible', timeout: 30000 });
  await sameDocument();
  // Click the exact title, as in the existing Remote SSH product exercise.
  await item.first().click({ timeout: 10000 });
  await sameDocument();
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await sameDocument();
    for (const frame of documentPage.frames()) {
      if (frame.parentFrame() !== documentFrame) continue;
      let rendered = false;
      try {
        const element = await frame.frameElement();
        const titleAttribute = await element.getAttribute('title');
        const sandbox = await element.getAttribute('sandbox');
        rendered = titleAttribute?.startsWith('Sandboxed page') && sandbox !== null &&
          !sandbox.split(/\s+/).includes('allow-same-origin') &&
          await frame.getByRole('heading', { name: title, exact: true }).isVisible();
      } catch { /* A replaced artifact sandbox is allowed; the Companion is not. */ }
      if (rendered) { await sameDocument(); return; }
    }
    await wait(150);
  }
  reject();
}
async function close() {
  closing = true;
  if (app) await app.close();
}
process.once('SIGINT', () => { void close().finally(() => process.exit(130)); });
process.once('SIGTERM', () => { void close().finally(() => process.exit(143)); });

try {
  if (process.argv.length !== 9 || ![executablePath, userData, extensionsDir, attachProbe, root].every(path.isAbsolute) ||
      !/^[A-Za-z0-9_-]+$/.test(distro) || !workspace?.startsWith('/') ||
      process.env.WSL1_WINDOW_ROOT !== root) reject();
  phase = 'playwright-pin';
  if (require('playwright-core/package.json').version !== '1.56.1') reject();
  const { _electron } = require('playwright-core');
  phase = 'electron-launch';
  app = await _electron.launch({
    executablePath,
    args: ['--user-data-dir', userData, '--extensions-dir', extensionsDir, '--disable-telemetry',
      '--new-window', '--skip-welcome', '--skip-release-notes',
      `--extensionDevelopmentPath=${attachProbe}`, '--folder-uri', `vscode-remote://wsl+${distro}${workspace}`],
    env: { ...process.env, WSL1_WINDOW_ROOT: root }, timeout: 60000,
  });
  app.on('close', () => { if (!closing) lifecycleFailed = true; });
  // Install monitoring before the remote probe is allowed to open Companion.
  app.context().on('page', monitor);
  for (const page of app.context().pages()) monitor(page);
  await app.firstWindow({ timeout: 60000 });
  phase = 'open-companion';
  await wsl(['/usr/bin/touch', '/root/dp767-activation/open-companion']);
  phase = 'remote-banner';
  await discover();
  proof.productReadOnlyBannerVisible = true;
  proof.productRemoteReason = true;
  phase = 'snapshot-render';
  await render(SNAPSHOT);
  proof.productSnapshotRendered = true;
  await sameDocument();
  if (await documentFrame.getByText(LIVE, { exact: true }).count() !== 0) reject();
  for (const frame of documentPage.frames()) {
    if (frame.parentFrame() === documentFrame &&
        await frame.getByRole('heading', { name: LIVE, exact: true }).count() !== 0) reject();
  }
  await sameDocument();
  proof.liveAbsentBeforeSeed = true;
  phase = 'seed-live';
  if ((await controller('seed-live')).seeded !== true) reject();
  await sameDocument();
  phase = 'live-render';
  await render(LIVE);
  proof.productLiveRendered = true;
  phase = 'controller-proof';
  const server = await controller('proof');
  for (const key of ['controllerControlsPassed', 'productHttpObserved', 'productWebSocketObserved',
    'productAuthorizationAbsent', 'liveSeedAttributed', 'controllerMarkerNotSeenOnUnexpectedRoute']) {
    proof[key] = server[key] === true;
    if (!proof[key]) reject();
  }
  await sameDocument();
  proof.sameCompanionDocument = true;
  proof.passed = true;
  phase = 'complete';
} catch {
  proof.passed = false;
  proof.failurePhase = phase;
  process.exitCode = 1;
} finally {
  try { await close(); } catch {
    proof.passed = false;
    proof.failurePhase = 'electron-close';
    process.exitCode = 1;
  }
  try {
    if (root && path.isAbsolute(root) && process.env.WSL1_WINDOW_ROOT === root) publish();
    else process.exitCode = 1;
  } catch { process.exitCode = 1; }
}
