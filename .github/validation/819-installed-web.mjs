// Branch-only installed-tarball diagnostic. Never execute from a source checkout.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';

const [projectArg, driverArg] = process.argv.slice(2);
const moved = ['mermaid', '@shikijs/core', '@shikijs/engine-oniguruma', '@shikijs/langs', '@shikijs/themes'];
const proof = {installedOnly: false, movedDependenciesAbsent: false, ownedDaemon: false,
  mermaidSvgRendered: false, shikiTokensRendered: false, packagedAssetsLoaded: false,
  externalRendererNetworkAbsent: false, cleanupPassed: false, passed: false};
let stage = 'arguments';
let child, browser, context, identity, project, entry;
let externalAttempt = false, assetFailure = false;
const loadedAssets = new Set();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function bounded(work, milliseconds) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('fixture-timeout')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}
function check(ok) { if (!ok) throw new Error('fixture-failed'); }
function within(root, value) {
  const relative = path.relative(root, value);
  return relative !== '' && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
}
function regular(file) {
  const s = fs.lstatSync(file);
  check(s.isFile() && !s.isSymbolicLink() && fs.realpathSync(file) === file);
}
function processIdentity() {
  check(child && Number.isInteger(child.pid));
  const base = '/proc/' + child.pid;
  const args = fs.readFileSync(base + '/cmdline', 'utf8').split('\0').filter(Boolean);
  check(JSON.stringify(args) === JSON.stringify([process.execPath, entry]));
  check(fs.readlinkSync(base + '/cwd') === project);
  check(fs.readlinkSync(base + '/exe') === fs.realpathSync(process.execPath));
  return fs.readFileSync(base + '/stat', 'utf8').split(') ')[1].split(' ')[19];
}
async function stopDaemon() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  check(identity && processIdentity() === identity);
  child.kill('SIGTERM');
  for (let i = 0; i < 50; i++) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await sleep(100);
  }
  check(processIdentity() === identity);
  child.kill('SIGKILL');
  for (let i = 0; i < 30; i++) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await sleep(100);
  }
  check(false);
}
try {
  check(process.platform === 'linux' && process.argv.length === 4 &&
    path.isAbsolute(projectArg || '') && path.isAbsolute(driverArg || ''));
  process.umask(0o077);
  project = fs.realpathSync(projectArg);
  check(project === projectArg && fs.realpathSync(process.cwd()) === project);
  check(!fs.existsSync(path.join(project, '.git')) && !fs.existsSync(path.join(project, '.deeppairing')));
  for (let ancestor = path.dirname(project); ; ancestor = path.dirname(ancestor)) {
    check(!fs.existsSync(path.join(ancestor, '.git')));
    if (path.dirname(ancestor) === ancestor) break;
  }
  for (const name of ['HOME', 'TMPDIR', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR']) {
    const value = process.env[name];
    check(value && path.isAbsolute(value) && within(project, value));
    fs.mkdirSync(value, {recursive: true, mode: 0o700});
    check(fs.realpathSync(value) === value);
  }
  const packageRoot = path.join(project, 'node_modules/@deeppairing/mcp-server');
  check(fs.realpathSync(packageRoot) === packageRoot);
  const sharedRoot = path.join(project, 'node_modules/@deeppairing/shared');
  check(fs.realpathSync(sharedRoot) === sharedRoot);
  regular(path.join(packageRoot, 'package.json'));
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  check(manifest.name === '@deeppairing/mcp-server');
  const candidateRequire = createRequire(path.join(packageRoot, 'package.json'));
  stage = 'dependency-exclusion';
  for (const name of moved) {
    check(!Object.hasOwn(manifest.dependencies || {}, name));
    let absent = false;
    try { candidateRequire.resolve(name); } catch (error) { absent = error.code === 'MODULE_NOT_FOUND'; }
    check(absent); // This pinned candidate has no genuine runtime transitive requirement.
  }
  proof.movedDependenciesAbsent = true;
  entry = path.join(packageRoot, 'dist/daemon/index.js');
  regular(entry);
  const web = path.join(packageRoot, 'dist/web');
  regular(path.join(web, 'index.html'));
  const driver = fs.realpathSync(driverArg);
  check(!within(project, driver) && driver !== project);
  const driverRequire = createRequire(path.join(driver, 'package.json'));
  check(driverRequire('playwright-core/package.json').version === '1.56.1');
  const {chromium} = driverRequire('playwright-core');
  proof.installedOnly = true;
  stage = 'daemon-start';
  child = spawn(process.execPath, [entry], {cwd: project, stdio: 'ignore', env: {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    DEEPPAIRING_PROJECT_ROOT: project, DEEPPAIRING_NO_OPEN: '1', BROWSER: 'none',
    DEEPPAIRING_PORT_BASE: '27000', DEEPPAIRING_PORT_SPAN: '32',
  }});
  child.on('error', () => {});
  // The child may not yet have exec'd when spawn returns; no signal is sent
  // until the exact executable, args, cwd and start time have been verified.
  for (let i = 0; i < 30 && !identity; i++) {
    try { identity = processIdentity(); } catch {}
    if (!identity) await sleep(50);
  }
  check(identity);
  const hash = crypto.createHash('sha256').update(project).digest('hex').slice(0, 8);
  let base, token;
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    check(child.exitCode === null && child.signalCode === null);
    try {
      const metadata = JSON.parse(fs.readFileSync(path.join(project, '.deeppairing/daemon.json'), 'utf8'));
      if (metadata.pid === child.pid && Number.isInteger(metadata.port) && metadata.port >= 27000 &&
          metadata.port < 27032 && /^[A-Za-z0-9_-]{32,256}$/.test(metadata.authToken)) {
        const candidate = 'http://127.0.0.1:' + metadata.port;
        const response = await fetch(candidate + '/api/daemon-info', {signal: AbortSignal.timeout(2000)});
        const info = await response.json();
        if (response.ok && info.pid === child.pid && info.projectRoot === project && info.projectHash === hash) {
          base = candidate; token = metadata.authToken; break;
        }
      }
    } catch {}
    await sleep(150);
  }
  check(base && token && processIdentity() === identity);
  proof.ownedDaemon = true;
  stage = 'synthetic-artifacts';
  const session = 'installed_web_819';
  async function post(route, body) {
    const response = await fetch(base + '/api/internal/sessions/' + session + '/' + route, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7000),
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'X-Project-Hash': hash},
      body: JSON.stringify({expectedProjectRoot: project, ...body}),
    });
    check(response.ok); await response.arrayBuffer();
  }
  await post('register', {title: 'Installed browser fixture'});
  await post('artifacts', {id: 'art_installed_plan', type: 'plan', title: 'Installed diagram fixture', content: {
    steps: [{description: 'Check packaged browser assets', reasoning: 'Synthetic fixture'}], estimatedChanges: 1,
    visuals: [{id: 'installed_flow', kind: 'diagram', title: 'Installed flow', source: 'graph LR; InstalledStart[Installed start] --> InstalledDone[Installed done]'}],
  }});
  await post('artifacts', {id: 'art_installed_code', type: 'code_change', title: 'Installed TypeScript fixture', content: {
    filePath: 'fixture.ts', changeType: 'create', before: '',
    after: 'const label = "installed browser"; // synthetic fixture\nexport function installedCount(n: number) { return n ?? 42; }', reasoning: 'Exercise packaged syntax rendering',
  }});
  token = undefined;
  stage = 'browser-launch';
  browser = await chromium.launch({channel: 'chrome', headless: true, timeout: 30000});
  context = await browser.newContext({serviceWorkers: 'block'});
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) { externalAttempt = true; return route.abort(); }
    return route.continue();
  });
  await context.routeWebSocket('**/*', route => {
    if (new URL(route.url()).origin !== base.replace('http:', 'ws:')) {
      externalAttempt = true;
      route.close();
      return;
    }
    route.connectToServer();
  });
  const page = await context.newPage();
  page.on('websocket', socket => { if (new URL(socket.url()).origin !== base.replace('http:', 'ws:')) externalAttempt = true; });
  page.on('requestfailed', request => {
    const url = new URL(request.url());
    if (url.origin === base && url.pathname.startsWith('/assets/')) assetFailure = true;
  });
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === base && url.pathname.startsWith('/assets/')) {
      if (response.status() !== 200) assetFailure = true;
      else loadedAssets.add(url.pathname);
    }
  });
  stage = 'mermaid-render';
  await page.goto(base + '/?session=' + session, {waitUntil: 'domcontentloaded', timeout: 30000});
  await page.locator('button[data-artifact-item="art_installed_plan"]').click({timeout: 20000});
  const plan = page.locator('[data-dp-pane][data-artifact-id="art_installed_plan"]:not([inert])');
  await plan.locator('.dp-mermaid svg g.node').first().waitFor({state: 'visible', timeout: 30000});
  check((await plan.locator('.dp-mermaid svg').textContent()).includes('Installed start'));
  proof.mermaidSvgRendered = true;
  stage = 'shiki-render';
  await page.locator('button[data-artifact-item="art_installed_code"]').click({timeout: 10000});
  const code = page.locator('[data-dp-pane][data-artifact-id="art_installed_code"]:not([inert])');
  await code.locator('.bg-surface-code span[style*="color:"]').first().waitFor({state: 'visible', timeout: 30000});
  const colored = await code.locator('.bg-surface-code span[style*="color:"]').evaluateAll(spans => ({
    colors: [...new Set(spans.map(span => getComputedStyle(span).color))],
    text: spans.map(span => span.textContent).join(''),
  }));
  check(colored.colors.length >= 2 && colored.text.includes('const') && colored.text.includes('installed browser'));
  proof.shikiTokensRendered = true;
  check(!assetFailure && loadedAssets.size > 5);
  for (const asset of loadedAssets) {
    const file = path.join(web, decodeURIComponent(asset.slice(1)));
    check(within(web, file) && fs.realpathSync(file) === file); regular(file);
  }
  proof.packagedAssetsLoaded = true;
  check(!externalAttempt);
  proof.externalRendererNetworkAbsent = true;
  stage = 'cleanup';
} catch {
  proof.failureStage = stage;
  process.exitCode = 1;
} finally {
  try {
    try { if (context) await bounded(context.close(), 10000); }
    finally { if (browser) await bounded(browser.close(), 10000); }
  } catch { process.exitCode = 1; proof.failureStage ||= 'browser-cleanup'; }
  try { await stopDaemon(); proof.cleanupPassed = true; }
  catch { process.exitCode = 1; proof.failureStage ||= 'daemon-cleanup'; }
  proof.passed = Object.entries(proof).filter(([key]) => key !== 'passed').every(([, value]) => value === true);
  if (!proof.passed) process.exitCode = 1;
  console.log(JSON.stringify(proof));
}
