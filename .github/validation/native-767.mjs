// CI-only additions to the pinned 18d819ad native VS Code harness.
// Usage: node native-767.mjs <original-harness.mjs> <patched-harness.mjs>
import fs from "node:fs/promises";

const [input, output] = process.argv.slice(2);
if (!input || !output || input === output) throw new Error("Specify separate input and output harness paths");
let source = await fs.readFile(input, "utf8");
source = source.replace(/\r\n/g, "\n");
function add(anchor, replacement) {
  if (source.split(anchor).length !== 2) throw new Error("Pinned harness anchor missing or ambiguous");
  source = source.replace(anchor, () => replacement);
}

// Serialized into each new document before its scripts. Keep this function
// self-contained; it records only sanitized asset paths and classifications.
function installAssetObserver() {
  const state = { installed: true, links: [], fontCspViolations: 0 };
  window.__dp767assets = state;
  const safe = (href) => {
    try {
      const u = new URL(href, location.href);
      const name = u.pathname.split("/").at(-1);
      if (!/^[A-Za-z0-9_.-]+\.(?:js|css|woff2?|ttf|otf)$/.test(name ?? "")) return null;
      return { protocol: u.protocol, path: `/assets/${name}`,
        resource: /(?:^|\.)vscode-cdn\.net$/.test(u.hostname) || /^(?:vscode-resource|vscode-webview-resource):$/.test(u.protocol),
        wrongRoot: u.protocol === "vscode-webview:" && u.pathname.startsWith("/assets/") };
    } catch { return null; }
  };
  document.addEventListener("securitypolicyviolation", (e) => {
    if (e.effectiveDirective === "font-src") state.fontCspViolations++;
  });
  const seen = new WeakSet();
  const inspect = (node) => {
    if (!(node instanceof Element)) return;
    const links = node.matches('link[rel="modulepreload"]') ? [node] : node.querySelectorAll('link[rel="modulepreload"]');
    for (const link of links) {
      if (seen.has(link)) continue;
      seen.add(link);
      const asset = safe(link.href);
      if (asset) state.links.push({ ...asset, dynamic: document.readyState !== "loading" });
    }
  };
  new MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) inspect(node);
  }).observe(document, { childList: true, subtree: true });
}

const helpers = String.raw`
// #767 — separate from the original recorder: no headers, URL query, host
// identifiers or credential material are accessed or retained here.
const assetWindows767 = new WeakMap();
function safeAsset767(href) {
  try {
    const u = new URL(href);
    const name = u.pathname.split("/").at(-1);
    if (!/^[A-Za-z0-9_.-]+\.(?:js|css|woff2?|ttf|otf)$/.test(name ?? "")) return null;
    return { protocol: u.protocol, path: "/assets/" + name,
      resource: /(?:^|\.)vscode-cdn\.net$/.test(u.hostname) || /^(?:vscode-resource|vscode-webview-resource):$/.test(u.protocol),
      wrongRoot: u.protocol === "vscode-webview:" && u.pathname.startsWith("/assets/") };
  } catch { return null; }
}
function trackAssets767(win) {
  const state = { requests: [], pending: new Set(), fontCspConsole: 0 };
  assetWindows767.set(win, state);
  win.on("console", (message) => {
    // Count only; console messages can contain arbitrary URLs.
    if (/font-src/i.test(message.text()) && /Content Security Policy|violat|refus/i.test(message.text())) state.fontCspConsole++;
  });
  win.on("requestfinished", (request) => {
    const asset = safeAsset767(request.url());
    if (!asset) return;
    const task = request.response().then((response) => {
      state.requests.push({ ...asset, status: response?.status() ?? null });
    }).catch(() => { state.requests.push({ ...asset, status: "unknown" }); });
    state.pending.add(task);
    void task.finally(() => state.pending.delete(task));
  });
  win.on("requestfailed", (request) => {
    const asset = safeAsset767(request.url());
    if (asset) state.requests.push({ ...asset, status: "failed" });
  });
}
async function checkAssets767(win, renderOk, font) {
  const tracked = assetWindows767.get(win);
  const doc = await findDocFrame(win, 5000);
  // Natural lazy imports can need no new preload links: their shared
  // dependencies already have static index.html modulepreloads. Exercise the
  // untouched generated helper with an unused real emitted lazy module too.
  const assets = await fs.readdir(path.join(REPO, "packages/vscode-extension/web-dist/assets"));
  const helperFiles = assets.filter((name) => /^preload-helper-[A-Za-z0-9_-]+\.js$/.test(name));
  const targetFiles = assets.filter((name) => /^ResearchArtifact-[A-Za-z0-9_-]+\.js$/.test(name));
  let helperProbe = { attempted: false, imported: false };
  const requestCheckpoint = tracked?.requests.length ?? 0;
  const natural = doc ? await doc.evaluate(() => {
    const s = window.__dp767assets;
    return s ? { links: s.links.length, dynamic: s.links.filter((link) => link.dynamic).length } : null;
  }) : null;
  if (doc && helperFiles.length === 1 && targetFiles.length === 1) {
    helperProbe = await doc.evaluate(async ({ helperFile, targetFile }) => {
      const entry = [...document.querySelectorAll('script[type="module"][src]')]
        .find((script) => /\/assets\/index-[A-Za-z0-9_-]+\.js$/.test(new URL(script.src).pathname));
      if (!entry) return { attempted: false, imported: false, missingEntry: true };
      const importer = entry.src;
      const target = new URL("./" + targetFile, importer).href;
      const absentBefore = ![...document.querySelectorAll('link[rel="modulepreload"]')].some((link) => link.href === target);
      const resourceAbsentBefore = performance.getEntriesByName(target, "resource").length === 0;
      if (!absentBefore || !resourceAbsentBefore) return { attempted: false, imported: false, absentBefore, resourceAbsentBefore };
      try {
        const helper = await import(new URL("./" + helperFile, importer).href);
        if (typeof helper.t !== "function") return { attempted: true, imported: false, helperExport: false, absentBefore };
        const module = await helper.t(() => import(target), ["./" + targetFile], importer);
        const matchingLinkCount = [...document.querySelectorAll('link[rel="modulepreload"]')].filter((link) => link.href === target).length;
        const targetUrl = new URL(target);
        const targetNativeResource = /(?:^|\.)vscode-cdn\.net$/.test(targetUrl.hostname) ||
          /^(?:vscode-resource|vscode-webview-resource):$/.test(targetUrl.protocol);
        const wrongRootLinkCount = [...document.querySelectorAll('link[rel="modulepreload"]')].filter((link) => {
          const u = new URL(link.href);
          return u.protocol === "vscode-webview:" && u.pathname.startsWith("/assets/");
        }).length;
        return { attempted: true, imported: typeof module.ResearchArtifact === "function", helperExport: true,
          absentBefore, resourceAbsentBefore, matchingLinkCount, targetNativeResource, wrongRootLinkCount };
      } catch (error) {
        return { attempted: true, imported: false, absentBefore, errorName: error instanceof Error ? error.name : "unknown" };
      }
    }, { helperFile: helperFiles[0], targetFile: targetFiles[0] });
    // Await the actual target resource's network completion, not only the
    // module promise (Playwright requestfinished can arrive just afterward).
    await waitFor(async () => {
      if (tracked) await Promise.all([...tracked.pending]);
      return (tracked?.requests ?? []).slice(requestCheckpoint).some((request) => request.resource && request.path === "/assets/" + targetFiles[0] &&
        typeof request.status === "number" && request.status >= 200 && request.status < 300);
    }, (ok) => ok, 10_000, 100);
  }
  const observed = doc ? await doc.evaluate(() => {
    const s = window.__dp767assets;
    return s ? { installed: s.installed, links: s.links, fontCspViolations: s.fontCspViolations } : null;
  }) : null;
  if (tracked) await Promise.all([...tracked.pending]);
  const requests = tracked?.requests ?? [];
  const links = observed?.links ?? [];
  const positive = links.filter((link) => link.dynamic && link.resource && requests.some((request) =>
    request.resource && request.protocol === link.protocol && request.path === link.path &&
    typeof request.status === "number" && request.status >= 200 && request.status < 300));
  const failures = requests.filter((request) => request.wrongRoot ||
    (request.resource && (typeof request.status !== "number" || request.status >= 300)));
  const freshTargetRequests = requests.slice(requestCheckpoint).filter((request) =>
    request.resource && request.path === "/assets/" + targetFiles[0]);
  const freshTargetSuccess = freshTargetRequests.some((request) =>
    typeof request.status === "number" && request.status >= 200 && request.status < 300);
  // Direct post-call DOM evidence survives VS Code's document rewrite even
  // when a startup MutationObserver no longer receives DOM mutations.
  const probePositive = helperProbe.absentBefore === true && helperProbe.resourceAbsentBefore === true &&
    helperProbe.matchingLinkCount === 1 && helperProbe.targetNativeResource === true && freshTargetSuccess;
  record("native-modulepreload", !!tracked && observed?.installed === true && renderOk && helperProbe.imported && probePositive &&
    helperProbe.wrongRootLinkCount === 0 && !links.some((link) => link.wrongRoot) && failures.length === 0,
    { observerInstalled: observed?.installed === true, renderedMermaid: renderOk,
      naturalAppPreloads: natural, emittedHelperProbe: helperProbe,
      directTargetLinkCount: helperProbe.matchingLinkCount ?? null,
      targetResourceAbsentBefore: helperProbe.resourceAbsentBefore === true,
      freshTargetRequestCount: freshTargetRequests.length, freshTargetRequestSuccess: freshTargetSuccess,
      freshTargetRequestStatuses: freshTargetRequests.map((request) => request.status),
      observedPreloadCount: links.length, observedDynamicCount: links.filter((link) => link.dynamic).length,
      observedResourceCount: links.filter((link) => link.resource).length,
      emittedHelperCandidates: helperFiles.length, emittedTargetCandidates: targetFiles.length,
      successfulDynamicPreloads: positive, assetFailures: failures, assetRequests: requests });
  const fontCspViolations = (observed?.fontCspViolations ?? 0) + (tracked?.fontCspConsole ?? 0);
  record("native-fonts-csp", !!tracked && observed?.installed === true && renderOk &&
    typeof font?.loadedFaces === "number" && font.loadedFaces > 0 && font.check === true &&
    (font.faceStatuses ?? []).includes("loaded") && fontCspViolations === 0 &&
    requests.some((request) => request.resource && /\.woff2?$/.test(request.path) &&
      typeof request.status === "number" && request.status >= 200 && request.status < 300),
    { observerInstalled: observed?.installed === true, loadedFaces: font?.loadedFaces ?? null,
      fontCheck: font?.check === true, fontCspViolations,
      fontRequests: requests.filter((request) => /\.woff2?$/.test(request.path)) });
}
`;

add('const consoleStats = { cspApiRefusals: [], http401: [] };',
  helpers + '\nconst consoleStats = { cspApiRefusals: [], http401: [] };');
const windowAnchor = '  const win = await app.firstWindow({ timeout: 90_000 });';
add(windowAnchor, windowAnchor + '\n  trackAssets767(win);\n  await win.context().addInitScript(' + installAssetObserver.toString() + ');');
const fontAnchor = '      results.font = font;';
add(fontAnchor, fontAnchor + '\n      await checkAssets767(win, r1.ok && r2.ok, font);');
const networkStart = source.indexOf('function recordNetwork(win) {');
const networkEnd = source.indexOf('/** Network rows safe to write out:', networkStart);
if (networkStart < 0 || networkEnd < 0) throw new Error("Pinned recorder boundaries missing");
add(source.slice(networkStart, networkEnd), String.raw`
function recordNetwork(win) {
  const rows = [];
  const keep = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(u);
  const requests = new Map();
  let sequence = 0;
  function begin(request) {
    if (!keep(request.url())) return null;
    if (requests.has(request)) return requests.get(request);
    const u = new URL(request.url());
    const row = { requestSequence: ++sequence, t: Date.now(), method: request.method(),
      origin: u.origin, path: u.pathname, url: request.url(), status: "pending", hasAuth: null, authHash: null };
    const state = { row, tasks: [] };
    requests.set(request, state);
    // Start while the request is live: failed requests must not lose their
    // credential classification merely because their terminal event is late.
    state.tasks.push((async () => {
      let timer;
      try {
        const headers = await Promise.race([request.allHeaders(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("header capture timeout")), 3000);
        })]);
        const authorization = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization");
        row.hasAuth = !!authorization;
        row.authHash = authorization ? sha(authorization[1]) : null;
      } catch { row.authCaptureFailed = true; }
      finally { clearTimeout(timer); }
    })());
    return state;
  }
  win.on("request", begin);
  win.on("requestfinished", (request) => {
    const state = begin(request);
    if (!state) return;
    state.tasks.push((async () => {
      await state.tasks[0];
      try { state.row.status = (await request.response())?.status() ?? "unknown"; }
      catch { state.row.status = "unknown"; }
      rows.push(state.row);
    })());
  });
  win.on("requestfailed", (request) => {
    const state = begin(request);
    if (!state) return;
    state.row.status = "failed";
    state.tasks.push(state.tasks[0].then(() => { rows.push(state.row); }));
  });
  rows.requestBoundary = () => sequence;
  rows.captureSince = async (boundary) => {
    // Freeze the observed request set by initiation order; await its async
    // header/response captures. Still-running requests stay in the snapshot.
    const observed = [...requests.values()].filter(({ row }) => row.requestSequence > boundary);
    await Promise.all(observed.flatMap(({ tasks }) => tasks));
    return observed.map(({ row }) => ({ ...row }));
  };
  return rows;
}
`);
add('      const restartIdx = net.length; // the new daemon.json is written before start() returns',
  '      const restartBoundary = net.requestBoundary(); // request initiation, not completion order');
add('      const postRestart = net.slice(restartIdx).filter((r) => r.hasAuth);', String.raw`
      const restartObserved = await net.captureSince(restartBoundary);
      const postRestart = restartObserved.filter((request) => request.hasAuth === true);
      const unclassifiableRequestsAfterRestart = restartObserved.filter((request) =>
        request.hasAuth === null || (request.hasAuth === true && !request.authHash)).length;
`);
add('        && oldTokenRequestsAfterRestart === 0 && otherTokenRequestsAfterRestart === 0, {',
  '        && oldTokenRequestsAfterRestart === 0 && otherTokenRequestsAfterRestart === 0 && unclassifiableRequestsAfterRestart === 0, {');
const restartAnchor = '      record("auth-same-port-restart",';
add(restartAnchor, String.raw`
      const restartClassCounts = new Map();
      for (const request of restartObserved) {
        const credential = request.hasAuth === null || (request.hasAuth && !request.authHash) ? "unclassifiable" :
          !request.hasAuth ? "none" : request.authHash === bearerHash(old.token) ? "old" :
            request.authHash === bearerHash(C.token) ? "new" : "other";
        const status = typeof request.status === "number" ? request.status :
          request.status === "pending" ? "pending" : "failed";
        const key = credential + ":" + status;
        const previous = restartClassCounts.get(key);
        restartClassCounts.set(key, { credential, status, count: (previous?.count ?? 0) + 1 });
      }
      results.nativeRestartDiagnostics = {
        samePort, newPid: C.proc?.pid !== old.pid, newToken,
        documentRebuilt: rebuilt.ok, artifactShown: shown2.ok, clickedApprove: approved2,
        storedApproved: status2 === "approved",
        authenticatedWrites: writes2.filter((request) => request.hasAuth).length,
        authenticatedWriteStatuses: writes2.filter((request) => request.hasAuth).map((request) =>
          typeof request.status === "number" ? request.status : "failed"),
        successfulNewTokenWrite: writes2.some((request) => request.hasAuth && request.status >= 200 &&
          request.status < 300 && request.authHash === bearerHash(C.token)),
        oldTokenRequestsAfterRestart, newTokenRequestsAfterRestart, otherTokenRequestsAfterRestart,
        unclassifiableRequestsAfterRestart,
        requestClasses: [...restartClassCounts.values()],
        boundary: "request-initiation-after-daemon-start-returned",
      };
` + restartAnchor);
await fs.writeFile(output, source);
