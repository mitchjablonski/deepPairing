/**
 * A small in-memory fake of the `vscode` API surface the webview provider
 * uses (a fake, not a mock: real state, driven by the test). Tests reset it
 * with `resetFakeVscode()` and drive watchers with `fireWatchers()`.
 */
import * as path from "node:path";

type Listener<T = void> = (e: T) => void;

export class Uri {
  constructor(readonly fsPath: string) {}
  static file(p: string): Uri { return new Uri(p); }
  static joinPath(base: Uri, ...parts: string[]): Uri { return new Uri(path.join(base.fsPath, ...parts)); }
  toString(): string { return `vscode-resource://${this.fsPath}`; }
}

export class RelativePattern {
  constructor(readonly base: { uri: Uri }, readonly pattern: string) {}
}

export enum UIKind { Desktop = 1, Web = 2 }

export interface FakeWatcher {
  pattern: RelativePattern;
  create: Listener[];
  change: Listener[];
  del: Listener[];
  disposed: boolean;
}

const state = {
  folders: [] as Array<{ uri: Uri; name: string; index: number }>,
  trusted: true,
  remoteName: undefined as string | undefined,
  uiKind: UIKind.Desktop,
  watchers: [] as FakeWatcher[],
  trustListeners: [] as Listener[],
  folderListeners: [] as Listener[],
  notifications: [] as string[],
};

export function resetFakeVscode(): void {
  state.folders = [];
  state.trusted = true;
  state.remoteName = undefined;
  state.uiKind = UIKind.Desktop;
  state.watchers = [];
  state.trustListeners = [];
  state.folderListeners = [];
  state.notifications = [];
}

export function setFolders(paths: string[]): void {
  state.folders = paths.map((p, index) => ({ uri: Uri.file(p), name: path.basename(p), index }));
}
/** Replace the workspace folders and fire onDidChangeWorkspaceFolders, as
 *  adding or removing a folder in a multi-root window does. */
export function changeFolders(paths: string[]): void {
  setFolders(paths);
  for (const l of state.folderListeners) l();
}
export function setTrusted(v: boolean): void { state.trusted = v; }
export function setRemoteName(v: string | undefined): void { state.remoteName = v; }
export function setUiKind(v: UIKind): void { state.uiKind = v; }
export function grantTrust(): void {
  state.trusted = true;
  for (const l of state.trustListeners) l();
}
/** Fire every live watcher's change (or delete) listeners, as a heartbeat,
 *  restart or removal would. */
export function liveWatcherCount(): number {
  return state.watchers.filter((w) => !w.disposed).length;
}
export function fireWatchers(kind: "change" | "del" | "create" = "change"): void {
  for (const w of state.watchers) if (!w.disposed) for (const l of w[kind]) l();
}

const disposable = (fn: () => void = () => {}) => ({ dispose: fn });

export const workspace = {
  get workspaceFolders() { return state.folders.length ? state.folders : undefined; },
  get isTrusted() { return state.trusted; },
  onDidGrantWorkspaceTrust(l: Listener) {
    state.trustListeners.push(l);
    return disposable(() => { state.trustListeners = state.trustListeners.filter((x) => x !== l); });
  },
  onDidChangeWorkspaceFolders(l: Listener) {
    state.folderListeners.push(l);
    return disposable(() => { state.folderListeners = state.folderListeners.filter((x) => x !== l); });
  },
  createFileSystemWatcher(pattern: RelativePattern) {
    const w: FakeWatcher = { pattern, create: [], change: [], del: [], disposed: false };
    state.watchers.push(w);
    return {
      onDidCreate: (l: Listener) => { w.create.push(l); return disposable(); },
      onDidChange: (l: Listener) => { w.change.push(l); return disposable(); },
      onDidDelete: (l: Listener) => { w.del.push(l); return disposable(); },
      dispose: () => { w.disposed = true; },
    };
  },
};

export const env = {
  get remoteName() { return state.remoteName; },
  get uiKind() { return state.uiKind; },
};

export const window = {
  showInformationMessage(text: string) {
    state.notifications.push(text);
    return Promise.resolve(undefined);
  },
};

export const commands = {
  executeCommand() { return Promise.resolve(undefined); },
};

/** A fake webview + view the provider renders into. */
export function fakeWebviewView() {
  const messageListeners: Array<(m: unknown) => void> = [];
  const disposeListeners: Listener[] = [];
  const htmls: string[] = [];
  const webview = {
    options: {} as unknown,
    cspSource: "vscode-webview://fake",
    posted: [] as unknown[],
    get html() { return htmls.at(-1) ?? ""; },
    set html(v: string) { htmls.push(v); },
    asWebviewUri(u: Uri) { return { toString: () => `vscode-webview://fake${u.fsPath}` }; },
    onDidReceiveMessage(l: (m: unknown) => void) { messageListeners.push(l); return disposable(); },
    postMessage(m: unknown) { webview.posted.push(m); return Promise.resolve(true); },
  };
  const view = {
    webview,
    onDidDispose(l: Listener) { disposeListeners.push(l); return disposable(); },
  };
  return {
    view,
    webview,
    htmls,
    receive: (m: unknown) => { for (const l of messageListeners) l(m); },
    dispose: () => { for (const l of disposeListeners) l(); },
  };
}
