import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
const execute = promisify(execFile);
const PRIVATE = new WeakMap();
const NODE = "/home/smoke/stage2/node";
const SCRIPT = "/home/smoke/stage2/product-controller.mjs";
const SNAPSHOT = "Stage 2 snapshot witness";
const LIVE = "Stage 2 live witness";
export const PRODUCT_FAILURE_CODES = Object.freeze([
  "product-prepare-failed", "product-frame-missing", "snapshot-not-rendered", "live-not-rendered",
  "remote-banner-missing", "remote-bootstrap-missing", "remote-bootstrap-mismatch", "network-observer-incomplete", "authorization-present",
  "token-exposure", "exposure-control-failed", "controller-proof-failed", "product-exercise-failed"
]);
export const PRODUCT_PROOF_KEYS = Object.freeze([
  "productSnapshotRendered", "productLiveRendered", "productReadOnlyBannerVisible", "productRemoteReason",
  "productRemoteBootstrapReadOnly",
  "productWebSocketObserved", "httpAndWsObserverControlsPassed", "productAuthorizationAbsent",
  "liveControllerSeedAttributed", "browserAuthCaptureComplete", "browserAuthorizationAbsent",
  "exposureCanaryDetected", "tokenExposureCaptureComplete", "tokenAbsentFromDom", "tokenAbsentFromDirectGlobals",
  "tokenAbsentFromStorage", "tokenAbsentFromBridgeMessages", "tokenAbsentFromNetworkUrls"
]);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function fail(code) { throw new Error(code); }
const OBSERVATION_PHASES = ['not-started', 'frame-dom', 'browser-headers', 'exposure-scan', 'remote-controller', 'complete'];
const OBSERVATION_FAILURES = ['none', 'frame-oversize', 'frame-total-limit', 'frame-detached', 'frame-set-changed', 'frame-read-error',
  'frame-read-timeout', 'webview-document-changed', 'document-observer-incomplete', 'url-limit', 'request-limit',
  'header-timeout', 'header-read-error', 'header-value-invalid', 'header-byte-limit', 'header-metadata-missing', 'token-scan-incomplete'];
const OBSERVATION_FLAGS = ['frameSnapshotComplete', 'frameRetryAttempted', 'frameChurnObserved', 'browserQueueDrained',
  'headerTimeoutObserved', 'headerReadErrorObserved', 'headerMetadataMissing', 'urlCountLimitExceeded',
  'requestCountLimitExceeded', 'headerValueLimitExceeded', 'headerBytesLimitExceeded', 'remoteControllerProofObserved'];
export function sanitizeObservationDiagnostics(value) {
  return {phase: OBSERVATION_PHASES.includes(value?.phase) ? value.phase : 'not-started',
    failure: OBSERVATION_FAILURES.includes(value?.failure) ? value.failure : 'none',
    ...Object.fromEntries(OBSERVATION_FLAGS.map(key => [key, value?.[key] === true]))};
}
export function getProductObservation(controller) { return sanitizeObservationDiagnostics(PRIVATE.get(controller)?.observation); }
function observationFailure(kind) {
  const error = new Error('network-observer-incomplete');
  error.observationKind = kind;
  throw error;
}
async function bounded(promise, milliseconds, kind) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => { const error = new Error('network-observer-incomplete'); error.observationKind = kind; reject(error); }, Math.max(1, milliseconds));
    })]);
  } finally { clearTimeout(timer); }
}
async function remote({sshConfig, containerId}, action) {
  if (!["prepare", "seed-live", "proof", "exposure-digest", "stop"].includes(action)) fail("controller-proof-failed");
  const invocation = containerId === undefined
    ? {program: "ssh", args: ["-F", sshConfig, "dp-smoke"]}
    : {program: "docker", args: ["exec", "--user", "smoke", containerId]};
  const {stdout} = await execute(invocation.program, [...invocation.args, NODE, SCRIPT, action],
    {timeout: action === "prepare" ? 60000 : 15000, maxBuffer: 1024 * 1024, encoding: "utf8"});
  return JSON.parse(stdout);
}
// Runs in fresh renderer documents before product scripts. No credential is
// inserted or copied to a page; data is inspected only later in the controller.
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
    if (state.urls.length >= 2000) { state.captureComplete = false; state.observation.urlCountLimitExceeded = true; return; }
    state.urls.push(request.url()); // Private memory; includes blocked/non-loopback attempts.
    let productDaemon = false;
    try {
      const url = new URL(request.url());
      productDaemon = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
        Number(url.port) >= 26000 && Number(url.port) < 26032;
    } catch {}
    if (state.network.length >= 1000) { state.captureComplete = false; state.observation.requestCountLimitExceeded = true; return; }
    // All origins are captured. Unrelated Authorization values are not forbidden;
    // only the owned daemon forbids the header outright. Every origin's values
    // are separately scanned for this fixture's exact token, privately.
    const row = {authorizationPresent: null, productDaemon, headerValues: [], url: request.url()};
    state.network.push(row);
    const task = bounded(request.allHeaders(), 3000, 'header-timeout').then(headers => {
      if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
        state.captureComplete = false; state.observation.headerValueLimitExceeded = true; return;
      }
      row.authorizationPresent = Object.keys(headers).some(key => key.toLowerCase() === "authorization");
      const values = Object.values(headers);
      if (values.some(value => typeof value !== "string" || value.length > 256 * 1024)) {
        state.captureComplete = false;
        state.observation.headerValueLimitExceeded = true;
        return;
      }
      state.headerChars += values.reduce((total, value) => total + value.length, 0);
      if (state.headerChars > 4 * 1024 * 1024) { state.captureComplete = false; state.observation.headerBytesLimitExceeded = true; return; }
      row.headerValues = values;
    }).catch(error => {
      state.captureComplete = false;
      if (error?.observationKind === 'header-timeout') state.observation.headerTimeoutObserved = true;
      else state.observation.headerReadErrorObserved = true;
    });
    state.tasks.add(task);
    void task.finally(() => state.tasks.delete(task));
  };
  win.on("request", handler);
  state.detach = () => win.off("request", handler);
}
export async function prepareProduct({win, sshConfig, containerId, root}) {
  const validTransport = containerId === undefined
    ? typeof sshConfig === "string" && path.isAbsolute(sshConfig)
    : sshConfig === undefined && typeof containerId === "string" && /^[a-f0-9]{64}$/.test(containerId);
  if (!win || typeof root !== "string" || !path.isAbsolute(root) || !validTransport) fail("product-prepare-failed");
  const handle = Object.freeze({kind: "stage2-product-controller"});
  const state = {win, sshConfig, containerId, root, handle, observation: {phase: 'not-started', failure: 'none'}};
  try {
    // Require the caller to prepare before openCompanion/activation request.
    for (const frame of win.frames()) {
      if (await frame.locator('[data-testid="webview-writes-banner"]').count().catch(() => 0)) fail("product-prepare-failed");
    }
    await win.context().addInitScript(observeDocument);
    installRequests(win, state);
    PRIVATE.set(handle, state);
    const prepared = await remote(state, "prepare");
    if (prepared.prepared !== true || prepared.controlsPassed !== true) fail("product-prepare-failed");
    return handle;
  } catch {
    state.detach?.();
    try { await remote(state, "stop"); } catch {}
    fail("product-prepare-failed");
  }
}
const BANNER_REASONS = new Set(["not-observed", "remote", "untrusted", "dev", "no-daemon",
  "no-credential", "credential-rejected", "unverified", "unknown"]);
async function productFrame(win, diagnostics) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    for (const frame of win.frames()) {
      try {
        const banner = frame.locator('[data-testid="webview-writes-banner"]');
        if (!(await banner.count())) continue;
        const reason = await banner.getAttribute("data-reason");
        diagnostics.reason = BANNER_REASONS.has(reason) ? reason : "other";
        diagnostics.visible = await banner.isVisible();
        if (diagnostics.visible && reason === "remote" &&
          (await banner.textContent() || "").includes("Remote workspace: the VS Code view is read-only here."))
          return frame;
      } catch {}
    }
    await wait(200);
  }
  fail("remote-banner-missing");
}
async function selectAndRender(win, doc, title, code) {
  try {
    await doc.getByText(title, {exact: true}).first().waitFor({state: "visible", timeout: 30000});
    await doc.getByText(title, {exact: true}).first().click({timeout: 10000});
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      for (const frame of win.frames()) {
        if (frame.parentFrame() !== doc) continue;
        try {
          const element = await frame.frameElement();
          if (!(await element.getAttribute("title") || "").startsWith("Sandboxed page")) continue;
          if (await frame.getByRole("heading", {name: title, exact: true}).isVisible()) return true;
        } catch {}
      }
      await wait(150);
    }
  } catch {}
  fail(code);
}
async function dumpDocument(documentHandle) {
  // DOM, direct string globals and storage are point-in-time observations.
  // Bootstrap/messages retain bounded history from the init observer; these
  // checks do not claim nested-object or continuous global/DOM inspection.
  return await documentHandle.evaluate(original => {
    if (original !== document) return {complete: false, sameDocument: false, groups: {}};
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
    if (size > 4 * 1024 * 1024) return {complete: false, sameDocument: true, groups: {}};
    return {complete, sameDocument: true, groups: all};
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
async function stableFrameSnapshot(win, doc, document, observation) {
  const deadline = Date.now() + 10000;
  const retainedDom = new Set();
  const retainedUrls = new Set();
  const contentLimit = win.frames().length * 4 * 1024 * 1024;
  let retainedChars = 0;
  let urlReadFailed = false;
  const retainUrl = frame => {
    try {
      const url = frame.url();
      if (!retainedUrls.has(url) && retainedUrls.size >= 2000) observation.urlCountLimitExceeded = true;
      else retainedUrls.add(url);
    } catch { urlReadFailed = true; }
  };
  let generation = 0;
  const changed = frame => { generation++; retainUrl(frame); };
  const events = ['frameattached', 'framedetached', 'framenavigated'];
  for (const event of events) win.on(event, changed);
  const sameSet = (before, after) => before.length === after.length && before.every(frame => after.includes(frame));
  async function verifyDocument() {
    let current;
    try {
      current = await bounded(document.evaluate(original => {
        const banner = globalThis.document.querySelector('[data-testid="webview-writes-banner"]');
        return {same: original === globalThis.document,
          realWebview: banner?.getAttribute('data-reason') === 'remote' && banner.getClientRects().length > 0 &&
            banner.textContent.includes('Remote workspace: the VS Code view is read-only here.'),
          observerComplete: window.__dpStage2Observation?.installed === true && window.__dpStage2Observation.complete === true};
      }), Math.min(3000, deadline - Date.now()), 'webview-document-changed');
    } catch { observationFailure('webview-document-changed'); }
    if (!current.same || !current.realWebview) observationFailure('webview-document-changed');
    if (!current.observerComplete) observationFailure('document-observer-incomplete');
  }
  try {
    let stable;
    for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt++) {
      if (attempt) observation.frameRetryAttempted = true;
      await verifyDocument();
      const frames = win.frames();
      const urls = frames.map(frame => frame.url());
      frames.forEach(retainUrl);
      const initialGeneration = generation;
      if (!frames.includes(doc)) observationFailure('webview-document-changed');
      try {
        // Every bounded read settles before any decision or subsequent attempt.
        // A timed-out underlying read is never followed by another attempt.
        const results = await Promise.allSettled(frames.map(async frame => {
          let content;
          try { content = await bounded(frame.content(), Math.min(3000, deadline - Date.now()), 'frame-read-timeout'); }
          catch (error) {
            if (error?.observationKind === 'frame-read-timeout') throw error;
            observationFailure(frame.isDetached() ? 'frame-detached' : 'frame-read-error');
          }
          if (content.length > 4 * 1024 * 1024) observationFailure('frame-oversize');
          retainUrl(frame);
          return content;
        }));
        const failures = [];
        let totalExceeded = false;
        for (const result of results) {
          if (result.status === 'rejected') { failures.push(result.reason?.observationKind || 'frame-read-error'); continue; }
          if (!retainedDom.has(result.value)) {
            retainedChars += result.value.length;
            if (retainedChars > contentLimit) totalExceeded = true;
            else retainedDom.add(result.value);
          }
        }
        // Inspect all settled results. Any fatal read wins over simultaneous
        // detach churn; successful DOM remains retained across later attempts.
        const fatal = failures.find(kind => kind !== 'frame-detached');
        if (fatal) observationFailure(fatal);
        if (totalExceeded) observationFailure('frame-total-limit');
        if (urlReadFailed) observationFailure('frame-read-error');
        if (observation.urlCountLimitExceeded) observationFailure('url-limit');
        if (failures.length) observationFailure('frame-detached');
        if (generation !== initialGeneration || !sameSet(frames, win.frames()) || frames.some((frame, index) => frame.isDetached() || frame.url() !== urls[index]))
          observationFailure('frame-set-changed');
        await verifyDocument();
        if (generation !== initialGeneration || !sameSet(frames, win.frames()) || frames.some((frame, index) => frame.url() !== urls[index]))
          observationFailure('frame-set-changed');
        stable = {frames, urls, generation: initialGeneration};
        break;
      } catch (error) {
        // Read errors alone are not evidence of churn. Retry only a detached
        // frame or a positively changed complete set, never oversize/timeouts.
        let kind = error?.observationKind || 'frame-read-error';
        const churn = kind === 'frame-detached' || kind === 'frame-set-changed';
        if (churn) observation.frameChurnObserved = true;
        if (!churn || attempt === 2 || Date.now() >= deadline || doc.isDetached()) observationFailure(kind);
        await wait(100);
      }
    }
    if (!stable) observationFailure('frame-read-timeout');
    // Capture accumulated messages/bootstrap/globals/storage using the same
    // original document. Both the earlier dump and this final dump are scanned.
    let finalDump;
    try { finalDump = await bounded(dumpDocument(document), Math.min(3000, deadline - Date.now()), 'webview-document-changed'); }
    catch { observationFailure('webview-document-changed'); }
    if (!finalDump.sameDocument) observationFailure('webview-document-changed');
    if (!finalDump.complete) observationFailure('document-observer-incomplete');
    await verifyDocument();
    if (generation !== stable.generation || !sameSet(stable.frames, win.frames()) ||
      stable.frames.some((frame, index) => frame.isDetached() || frame.url() !== stable.urls[index])) observationFailure('frame-set-changed');
    if (observation.urlCountLimitExceeded) observationFailure('url-limit');
    if (urlReadFailed) observationFailure('frame-read-error');
    observation.frameSnapshotComplete = true;
    return {frameDom: [...retainedDom], frameUrls: [...retainedUrls], finalDump};
  } finally {
    for (const event of events) win.off(event, changed);
  }
}
async function drainBrowser(state) {
  state.detach?.(); state.detach = null;
  await Promise.all([...state.tasks]);
  state.observation.browserQueueDrained = true;
  state.observation.headerMetadataMissing = state.network.some(row => row.authorizationPresent === null);
}
function browserFailure(state) {
  const value = state.observation;
  return value.urlCountLimitExceeded ? 'url-limit' : value.requestCountLimitExceeded ? 'request-limit' :
    value.headerTimeoutObserved ? 'header-timeout' : value.headerReadErrorObserved ? 'header-read-error' :
      value.headerValueLimitExceeded ? 'header-value-invalid' : value.headerBytesLimitExceeded ? 'header-byte-limit' : 'header-metadata-missing';
}
async function observeController(state, progress) {
  const target = await remote(state, 'proof');
  state.observation.remoteControllerProofObserved = true;
  progress.httpAndWsObserverControlsPassed = target.controllerControlsPassed === true;
  progress.productWebSocketObserved = target.productWebSocketObserved === true;
  progress.liveControllerSeedAttributed = target.liveSeedAttributed === true;
  progress.productAuthorizationAbsent = target.productAuthorizationAbsent === true;
  return target;
}
export async function exerciseProduct({win, sshConfig, containerId, root, controller}) {
  const state = PRIVATE.get(controller);
  const progress = Object.fromEntries(PRODUCT_PROOF_KEYS.map(key => [key, false]));
  const bannerDiagnostics = {reason: "not-observed", visible: false, bootstrapObserved: false};
  let document;
  try {
    if (!state || state.win !== win || state.sshConfig !== sshConfig || state.containerId !== containerId || state.root !== root) fail("product-exercise-failed");
    const doc = await productFrame(win, bannerDiagnostics);
    document = await bounded(doc.evaluateHandle(() => globalThis.document), 3000, 'webview-document-changed');
    progress.productReadOnlyBannerVisible = true;
    progress.productRemoteReason = true;
    await selectAndRender(win, doc, SNAPSHOT, "snapshot-not-rendered");
    progress.productSnapshotRendered = true;
    const seeded = await remote(state, "seed-live");
    if (seeded.seeded !== true) fail("controller-proof-failed");
    await selectAndRender(win, doc, LIVE, "live-not-rendered");
    progress.productLiveRendered = true;
    const secret = await remote(state, "exposure-digest");
    if (!/^[a-f0-9]{64}$/.test(secret.digest) || !Number.isInteger(secret.length) ||
      secret.length < 32 || secret.length > 256) fail("controller-proof-failed");
    // A distinct synthetic marker validates detection. Never insert the real token.
    const canary = crypto.randomBytes(32).toString("hex");
    const canaryDigest = crypto.createHash("sha256").update(canary).digest("hex");
    await doc.evaluate(value => { window.__dpStage2ExposureCanary = value; }, canary);
    const positive = await dumpDocument(document);
    bannerDiagnostics.bootstrapObserved = (positive.groups.bootstrap || []).length > 0;
    const canaryResult = tokenScan(positive.groups.globals || [], canaryDigest, canary.length);
    await doc.evaluate(() => { delete window.__dpStage2ExposureCanary; });
    if (!positive.complete || !canaryResult.complete || !canaryResult.found) fail("exposure-control-failed");
    progress.exposureCanaryDetected = true;
    const dump = await dumpDocument(document);
    if (!dump.sameDocument) observationFailure('webview-document-changed');
    if (!dump.complete) observationFailure('document-observer-incomplete');
    bannerDiagnostics.bootstrapObserved = (dump.groups.bootstrap || []).length > 0;
    const remoteBootstrap = (dump.groups.bootstrap || []).some(text => {
      try {
        const value = JSON.parse(text);
        return value?.writes === "unavailable" && value.reason === "remote" &&
          !Object.prototype.hasOwnProperty.call(value, "token");
      } catch { return false; }
    });
    if (!bannerDiagnostics.bootstrapObserved) fail("remote-bootstrap-missing");
    if (!remoteBootstrap) fail("remote-bootstrap-mismatch");
    progress.productRemoteBootstrapReadOnly = true;
    state.observation.phase = 'frame-dom';
    const {frameDom, frameUrls, finalDump} = await stableFrameSnapshot(win, doc, document, state.observation);
    // Freeze the browser request-initiation boundary, then drain every captured
    // header task. The later target proof still covers extension-host traffic.
    state.observation.phase = 'browser-headers';
    await drainBrowser(state);
    if (!state.captureComplete || state.network.some(row => row.authorizationPresent === null))
      observationFailure(browserFailure(state));
    progress.browserAuthCaptureComplete = true;
    if (state.network.some(row => row.productDaemon && row.authorizationPresent)) fail("authorization-present");
    progress.browserAuthorizationAbsent = true;
    state.observation.phase = 'exposure-scan';
    const scans = {
      dom: tokenScan([...(dump.groups.dom || []), ...(dump.groups.bootstrap || []),
        ...(finalDump.groups.dom || []), ...(finalDump.groups.bootstrap || []), ...frameDom], secret.digest, secret.length),
      globals: tokenScan([...(dump.groups.globals || []), ...(finalDump.groups.globals || [])], secret.digest, secret.length),
      storage: tokenScan([...(dump.groups.storage || []), ...(finalDump.groups.storage || [])], secret.digest, secret.length),
      messages: tokenScan([...(dump.groups.messages || []), ...(finalDump.groups.messages || [])], secret.digest, secret.length),
      urls: tokenScan([...state.urls, ...frameUrls], secret.digest, secret.length),
      headers: tokenScan(state.network.flatMap(row => row.headerValues), secret.digest, secret.length)
    };
    if (!dump.complete) observationFailure('document-observer-incomplete');
    if (Object.values(scans).some(scan => !scan.complete)) observationFailure('token-scan-incomplete');
    progress.tokenExposureCaptureComplete = true;
    progress.tokenAbsentFromDom = !scans.dom.found;
    progress.tokenAbsentFromDirectGlobals = !scans.globals.found;
    progress.tokenAbsentFromStorage = !scans.storage.found;
    progress.tokenAbsentFromBridgeMessages = !scans.messages.found;
    progress.tokenAbsentFromNetworkUrls = !scans.urls.found;
    if (Object.values(scans).some(scan => scan.found)) fail("token-exposure");
    // Read last, after browser/header/exposure checks: capture late remote
    // extension-host HTTP/WS traffic rather than reporting an earlier snapshot.
    state.observation.phase = 'remote-controller';
    const target = await observeController(state, progress);
    if (!target.controllerControlsPassed || !target.productWebSocketObserved ||
      !target.liveSeedAttributed || !target.controllerMarkerNotSeenOnUnexpectedRoute) fail("controller-proof-failed");
    if (!target.productAuthorizationAbsent) fail("authorization-present");
    state.observation.phase = 'complete';
    return Object.fromEntries(PRODUCT_PROOF_KEYS.map(key => [key, true]));
  } catch (error) {
    if (state?.observation) {
      if (OBSERVATION_FAILURES.includes(error?.observationKind)) state.observation.failure = error.observationKind;
      // Finish every attempted browser header observation, retaining its full
      // history, then publish the independent remote result even on failure.
      try { await drainBrowser(state); } catch {}
      try { await observeController(state, progress); } catch {}
    }
    const failure = new Error(PRODUCT_FAILURE_CODES.includes(error.message) ? error.message : "product-exercise-failed");
    failure.productProof = progress;
    failure.bannerDiagnostics = bannerDiagnostics;
    failure.observationDiagnostics = sanitizeObservationDiagnostics(state?.observation);
    throw failure;
  } finally { try { await document?.dispose(); } catch {} }
}
export async function stopProduct(controller) {
  const state = PRIVATE.get(controller);
  if (!state) return;
  state.detach?.();
  try { await remote(state, "stop"); } catch { fail("controller-proof-failed"); }
  finally { PRIVATE.delete(controller); }
}
