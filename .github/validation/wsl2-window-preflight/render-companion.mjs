import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import crypto, { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// This checks only the owned synthetic daemon credential on representative
// renderer surfaces. It is not WSL or universal auth qualification.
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
const exposure = {};
const nonce = randomUUID();
const nonceKey = `__dp767Document_${randomUUID().replaceAll('-', '')}`;
const proof = {
  stage: 'wsl2-companion-read', passed: false,
  productSnapshotRendered: false, productLiveRendered: false,
  productReadOnlyBannerVisible: false, productRemoteReason: false,
  sameCompanionDocument: false, liveAbsentBeforeSeed: false,
  controllerControlsPassed: false, productHttpObserved: false,
  productWebSocketObserved: false, productAuthorizationAbsent: false,
  liveSeedAttributed: false, controllerMarkerNotSeenOnUnexpectedRoute: false,
  productRemoteBootstrapReadOnly: false, browserAuthCaptureComplete: false, browserAuthorizationAbsent: false,
  exposureCanaryDetected: false, tokenExposureCaptureComplete: false, tokenAbsentFromDom: false,
  tokenAbsentFromDirectGlobals: false, tokenAbsentFromStorage: false, tokenAbsentFromBridgeMessages: false,
  tokenAbsentFromNetworkUrls: false, tokenAbsentFromNetworkHeaders: false,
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
  if (!['seed-live', 'proof', 'exposure-digest'].includes(action)) reject();
  return JSON.parse(await wsl([
    '/root/dp767-activation/node', '/root/dp767-activation/wsl-controller.mjs', action, workspace,
  ]));
}
function observeDocument() {
  const data = {installed: true, complete: true, messages: [], bootstrap: []};
  Object.defineProperty(window, "__dpStage2Observation", {value: data, configurable: true});
  const retain = (list, text) => {
    if (list.length >= 200 || text.length > 256 * 1024) { data.complete = false; return; }
    list.push(text);
  };
  window.addEventListener("message", event => {
    try { retain(data.messages, JSON.stringify(event.data) || ""); } catch { data.complete = false; }
  });
  const originalRemove = Element.prototype.remove;
  Element.prototype.remove = function(...args) {
    // Observe only the exact auth element immediately before the unchanged
    // native removal, including parser/same-turn detach timing.
    try {
      if (this.localName === "script" && this.id === "deeppairing-webview-auth" &&
        this.parentElement?.localName === "head" && this.getAttribute("type") === "application/json")
        retain(data.bootstrap, this.textContent || "");
    } catch { data.complete = false; }
    return Reflect.apply(originalRemove, this, args);
  };
  new MutationObserver(records => {
    for (const record of records) for (const node of [...record.addedNodes, ...record.removedNodes]) {
      if (!(node instanceof Element)) continue;
      const entries = node.matches('script#deeppairing-webview-auth') ? [node] :
        [...node.querySelectorAll('script#deeppairing-webview-auth')];
      for (const entry of entries) retain(data.bootstrap, entry.textContent || "");
    }
  }).observe(document, {childList: true, subtree: true});
}
function installRequests(win, state) {
  state.network = []; state.urls = []; state.tasks = new Set(); state.captureComplete = true;
  state.headerChars = 0;
  const handler = request => {
    if (state.urls.length >= 2000) { state.captureComplete = false; return; }
    state.urls.push(request.url()); // Private memory; includes blocked/non-loopback attempts.
    let productDaemon = false;
    try {
      const url = new URL(request.url());
      productDaemon = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
        Number(url.port) >= 26000 && Number(url.port) < 26032;
    } catch {}
    if (state.network.length >= 1000) { state.captureComplete = false; return; }
    // All origins are captured. Unrelated Authorization values are not forbidden;
    // only the owned daemon forbids the header outright. Every origin's values
    // are separately scanned for this fixture's exact token, privately.
    const row = {authorizationPresent: null, productDaemon, headerValues: [], url: request.url()};
    state.network.push(row);
    const task = Promise.race([
      request.allHeaders(),
      new Promise((_, reject) => setTimeout(() => reject(new Error()), 3000))
    ]).then(headers => {
      row.authorizationPresent = Object.keys(headers).some(key => key.toLowerCase() === "authorization");
      const values = Object.values(headers);
      if (values.some(value => typeof value !== "string" || value.length > 256 * 1024)) {
        state.captureComplete = false;
        return;
      }
      state.headerChars += values.reduce((total, value) => total + value.length, 0);
      if (state.headerChars > 4 * 1024 * 1024) { state.captureComplete = false; return; }
      row.headerValues = values;
    }).catch(() => { state.captureComplete = false; });
    state.tasks.add(task);
    void task.finally(() => state.tasks.delete(task));
  };
  win.on("request", handler);
  state.detach = () => win.off("request", handler);
}

async function dumpDocument(doc) {
  // DOM, direct string globals and storage are point-in-time observations.
  // Bootstrap/messages retain bounded history from the init observer; these
  // checks do not claim nested-object or continuous global/DOM inspection.
  return await doc.evaluate(() => {
    const observation = window.__dpStage2Observation;
    let complete = observation?.installed === true && observation.complete === true;
    const globals = [];
    for (const key of Object.getOwnPropertyNames(window)) {
      try { const value = window[key]; if (typeof value === "string") globals.push(value); } catch {}
    }
    const storage = [];
    try {
      for (const store of [localStorage, sessionStorage]) for (let i = 0; i < store.length; i++) {
        const key = store.key(i); storage.push(key || "", store.getItem(key) || "");
      }
    } catch { complete = false; }
    const all = {
      dom: [document.documentElement.outerHTML], bootstrap: observation?.bootstrap || [],
      globals, storage, messages: observation?.messages || []
    };
    let size = 0;
    for (const group of Object.values(all)) for (const text of group) size += text.length;
    if (size > 4 * 1024 * 1024) return {complete: false, groups: {}};
    return {complete, groups: all};
  });
}
function tokenScan(texts, digest, length) {
  let candidates = 0;
  for (const text of texts) {
    if (typeof text !== "string") return {complete: false, found: false};
    for (const match of text.matchAll(/[A-Za-z0-9_-]{32,}/g)) {
      const run = match[0];
      for (let i = 0; i + length <= run.length; i++) {
        if (++candidates > 100000) return {complete: false, found: false};
        if (crypto.createHash("sha256").update(run.slice(i, i + length)).digest("hex") === digest)
          return {complete: true, found: true};
      }
    }
  }
  return {complete: true, found: false};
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
      process.env.WSL2_WINDOW_ROOT !== root) reject();
  phase = 'playwright-pin';
  if (require('playwright-core/package.json').version !== '1.56.1') reject();
  const { _electron } = require('playwright-core');
  phase = 'electron-launch';
  app = await _electron.launch({
    executablePath,
    args: ['--user-data-dir', userData, '--extensions-dir', extensionsDir, '--disable-telemetry',
      '--new-window', '--skip-welcome', '--skip-release-notes',
      `--extensionDevelopmentPath=${attachProbe}`, '--folder-uri', `vscode-remote://wsl+${distro}${workspace}`],
    env: { ...process.env, WSL2_WINDOW_ROOT: root }, timeout: 60000,
  });
  app.on('close', () => { if (!closing) lifecycleFailed = true; });
  // Install monitoring before the remote probe is allowed to open Companion.
  await app.context().addInitScript(observeDocument);
  installRequests(app.context(), exposure);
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
  phase = 'credential-fingerprint';
  await sameDocument();
  const secret = await controller("exposure-digest");
  if (!/^[a-f0-9]{64}$/.test(secret.digest) || !Number.isInteger(secret.length) ||
    secret.length < 32 || secret.length > 256) reject();
  phase = 'credential-canary';
  // A distinct synthetic marker validates detection. Never insert the real token.
  const canary = crypto.randomBytes(32).toString("hex");
  const canaryDigest = crypto.createHash("sha256").update(canary).digest("hex");
  await documentFrame.evaluate(value => { window.__dpStage2ExposureCanary = value; }, canary);
  const positive = await dumpDocument(documentFrame);
  const canaryResult = tokenScan(positive.groups.globals || [], canaryDigest, canary.length);
  await documentFrame.evaluate(() => { delete window.__dpStage2ExposureCanary; });
  if (!positive.complete || !canaryResult.complete || !canaryResult.found) reject();
  proof.exposureCanaryDetected = true;
  phase = 'remote-bootstrap';
  const dump = await dumpDocument(documentFrame);
  const remoteBootstrap = (dump.groups.bootstrap || []).some(text => {
    try {
      const value = JSON.parse(text);
      return value?.writes === "unavailable" && value.reason === "remote" &&
        !Object.prototype.hasOwnProperty.call(value, "token");
    } catch { return false; }
  });
  if (!remoteBootstrap) reject();
  proof.productRemoteBootstrapReadOnly = true;
  phase = 'sandbox-dom-capture';
  const frameDom = [];
  for (const frame of documentPage.frames().filter(frame => frame === documentFrame || frame.parentFrame() === documentFrame)) {
    const html = await frame.content();
    if (html.length > 4 * 1024 * 1024) reject();
    frameDom.push(html);
  }
  // Freeze the browser request-initiation boundary, then drain every captured
  // header task. The later target proof still covers extension-host traffic.
  phase = 'browser-request-capture';
  exposure.detach?.();
  exposure.detach = null;
  await Promise.all([...exposure.tasks]);
  if (!exposure.captureComplete || exposure.network.length === 0 ||
      exposure.network.some(row => row.authorizationPresent === null)) reject();
  proof.browserAuthCaptureComplete = true;
  phase = 'browser-authorization';
  if (exposure.network.some(row => row.productDaemon && row.authorizationPresent)) reject();
  proof.browserAuthorizationAbsent = true;
  phase = 'credential-scan';
  const scans = {
    dom: tokenScan([...(dump.groups.dom || []), ...(dump.groups.bootstrap || []), ...frameDom], secret.digest, secret.length),
    globals: tokenScan(dump.groups.globals || [], secret.digest, secret.length),
    storage: tokenScan(dump.groups.storage || [], secret.digest, secret.length),
    messages: tokenScan(dump.groups.messages || [], secret.digest, secret.length),
    urls: tokenScan([...exposure.urls, ...documentPage.frames().filter(frame => frame === documentFrame || frame.parentFrame() === documentFrame).map(frame => frame.url())], secret.digest, secret.length),
    headers: tokenScan(exposure.network.flatMap(row => row.headerValues), secret.digest, secret.length)
  };
  if (!dump.complete || Object.values(scans).some(scan => !scan.complete)) reject();
  proof.tokenExposureCaptureComplete = true;
  proof.tokenAbsentFromDom = !scans.dom.found;
  proof.tokenAbsentFromDirectGlobals = !scans.globals.found;
  proof.tokenAbsentFromStorage = !scans.storage.found;
  proof.tokenAbsentFromBridgeMessages = !scans.messages.found;
  proof.tokenAbsentFromNetworkUrls = !scans.urls.found;
  proof.tokenAbsentFromNetworkHeaders = !scans.headers.found;
  phase = 'credential-exposure';
  if (Object.values(scans).some(scan => scan.found)) reject();
  await sameDocument();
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
  exposure.detach?.();
  try { await close(); } catch {
    proof.passed = false;
    proof.failurePhase = 'electron-close';
    process.exitCode = 1;
  }
  try {
    if (root && path.isAbsolute(root) && process.env.WSL2_WINDOW_ROOT === root) publish();
    else process.exitCode = 1;
  } catch { process.exitCode = 1; }
}
