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
  "remote-banner-missing", "network-observer-incomplete", "authorization-present",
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
async function remote(sshConfig, action) {
  if (!["prepare", "seed-live", "proof", "exposure-digest", "stop"].includes(action)) fail("controller-proof-failed");
  const {stdout} = await execute("ssh", ["-F", sshConfig, "dp-smoke", NODE, SCRIPT, action],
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
  new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) {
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
export async function prepareProduct({win, sshConfig, root}) {
  const handle = Object.freeze({kind: "stage2-product-controller"});
  const state = {win, sshConfig, root, handle};
  try {
    if (!win || !path.isAbsolute(root) || !path.isAbsolute(sshConfig)) fail("product-prepare-failed");
    // Require the caller to prepare before openCompanion/activation request.
    for (const frame of win.frames()) {
      if (await frame.locator('[data-testid="webview-writes-banner"]').count().catch(() => 0)) fail("product-prepare-failed");
    }
    await win.context().addInitScript(observeDocument);
    installRequests(win, state);
    PRIVATE.set(handle, state);
    const prepared = await remote(sshConfig, "prepare");
    if (prepared.prepared !== true || prepared.controlsPassed !== true) fail("product-prepare-failed");
    return handle;
  } catch {
    state.detach?.();
    try { await remote(sshConfig, "stop"); } catch {}
    fail("product-prepare-failed");
  }
}
async function productFrame(win) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    for (const frame of win.frames()) {
      try {
        const banner = frame.locator('[data-testid="webview-writes-banner"]');
        if (await banner.count()) return frame;
      } catch {}
    }
    await wait(200);
  }
  fail("product-frame-missing");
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
export async function exerciseProduct({win, sshConfig, root, controller}) {
  const state = PRIVATE.get(controller);
  try {
    if (!state || state.win !== win || state.sshConfig !== sshConfig || state.root !== root) fail("product-exercise-failed");
    const doc = await productFrame(win);
    const banner = doc.locator('[data-testid="webview-writes-banner"]');
    if (!(await banner.isVisible()) || await banner.getAttribute("data-reason") !== "remote" ||
      !(await banner.textContent()).includes("Remote workspace: the VS Code view is read-only here."))
      fail("remote-banner-missing");
    await selectAndRender(win, doc, SNAPSHOT, "snapshot-not-rendered");
    const seeded = await remote(sshConfig, "seed-live");
    if (seeded.seeded !== true) fail("controller-proof-failed");
    await selectAndRender(win, doc, LIVE, "live-not-rendered");
    const secret = await remote(sshConfig, "exposure-digest");
    if (!/^[a-f0-9]{64}$/.test(secret.digest) || !Number.isInteger(secret.length) ||
      secret.length < 32 || secret.length > 256) fail("controller-proof-failed");
    // A distinct synthetic marker validates detection. Never insert the real token.
    const canary = crypto.randomBytes(32).toString("hex");
    const canaryDigest = crypto.createHash("sha256").update(canary).digest("hex");
    await doc.evaluate(value => { window.__dpStage2ExposureCanary = value; }, canary);
    const positive = await dumpDocument(doc);
    const canaryResult = tokenScan(positive.groups.globals || [], canaryDigest, canary.length);
    await doc.evaluate(() => { delete window.__dpStage2ExposureCanary; });
    if (!positive.complete || !canaryResult.complete || !canaryResult.found) fail("exposure-control-failed");
    const dump = await dumpDocument(doc);
    const remoteBootstrap = (dump.groups.bootstrap || []).some(text => {
      try {
        const value = JSON.parse(text);
        return value?.writes === "unavailable" && value.reason === "remote" &&
          !Object.prototype.hasOwnProperty.call(value, "token");
      } catch { return false; }
    });
    if (!remoteBootstrap) fail("remote-banner-missing");
    const frameDom = [];
    for (const frame of win.frames()) {
      try {
        const html = await frame.content();
        if (html.length > 4 * 1024 * 1024) fail("network-observer-incomplete");
        frameDom.push(html);
      } catch (error) {
        if (error.message === "network-observer-incomplete") throw error;
        fail("network-observer-incomplete");
      }
    }
    // Freeze the browser request-initiation boundary, then drain every captured
    // header task. The later target proof still covers extension-host traffic.
    state.detach?.();
    state.detach = null;
    await Promise.all([...state.tasks]);
    if (!state.captureComplete || state.network.some(row => row.authorizationPresent === null))
      fail("network-observer-incomplete");
    if (state.network.some(row => row.productDaemon && row.authorizationPresent)) fail("authorization-present");
    const scans = {
      dom: tokenScan([...(dump.groups.dom || []), ...(dump.groups.bootstrap || []), ...frameDom], secret.digest, secret.length),
      globals: tokenScan(dump.groups.globals || [], secret.digest, secret.length),
      storage: tokenScan(dump.groups.storage || [], secret.digest, secret.length),
      messages: tokenScan(dump.groups.messages || [], secret.digest, secret.length),
      urls: tokenScan([...state.urls, ...win.frames().map(frame => frame.url())], secret.digest, secret.length),
      headers: tokenScan(state.network.flatMap(row => row.headerValues), secret.digest, secret.length)
    };
    if (!dump.complete || Object.values(scans).some(scan => !scan.complete)) fail("network-observer-incomplete");
    if (Object.values(scans).some(scan => scan.found)) fail("token-exposure");
    // Read last, after browser/header/exposure checks: capture late remote
    // extension-host HTTP/WS traffic rather than reporting an earlier snapshot.
    const target = await remote(sshConfig, "proof");
    if (!target.controllerControlsPassed || !target.productWebSocketObserved ||
      !target.liveSeedAttributed || !target.controllerMarkerNotSeenOnUnexpectedRoute) fail("controller-proof-failed");
    if (!target.productAuthorizationAbsent) fail("authorization-present");
    return Object.fromEntries(PRODUCT_PROOF_KEYS.map(key => [key, true]));
  } catch (error) {
    if (PRODUCT_FAILURE_CODES.includes(error.message)) throw error;
    fail("product-exercise-failed");
  }
}
export async function stopProduct(controller) {
  const state = PRIVATE.get(controller);
  if (!state) return;
  state.detach?.();
  try { await remote(state.sshConfig, "stop"); } catch { fail("controller-proof-failed"); }
  finally { PRIVATE.delete(controller); }
}
