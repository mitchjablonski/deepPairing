import { webviewWriteState } from "../lib/webviewAuth";

/** #762 — why the VS Code view is read-only, and what to do about it. */
const MESSAGES: Record<string, string> = {
  remote: "Remote workspace: the VS Code view is read-only here. Use the browser companion to approve, comment or choose.",
  untrusted: "This workspace isn't trusted, so the VS Code view is read-only. Trust the workspace to enable approvals and comments.",
  dev: "Development build: the VS Code view is read-only.",
  "no-daemon": "No deepPairing daemon found for this workspace, so the VS Code view is read-only. Start a session, then reopen the view.",
  // Restarting doesn't help here: the token lives where this window can't
  // read it (e.g. a daemon in WSL for a /mnt/c folder opened from Windows).
  "no-credential": "This VS Code window can't read the daemon's credential (for example, the daemon runs in WSL and this window runs on Windows). Writes from this window aren't supported for this setup yet; use the browser companion to approve, comment or choose.",
  // #765 — the daemon answered and refused the token the extension found.
  "credential-rejected": "The deepPairing daemon rejected this workspace's credential, so the VS Code view is read-only. Restart the daemon to issue a fresh one, then reload the view.",
  unverified: "Couldn't verify the deepPairing daemon for this workspace, so the VS Code view is read-only. Reload the view, or restart the daemon if it persists.",
  unknown: "This version of the VS Code extension can't sign in to the daemon, so the view is read-only. Update the extension or use the browser companion.",
};

export function WebviewWritesBanner() {
  const state = webviewWriteState();
  if (state.kind !== "unavailable") return null;
  return (
    <div
      className="px-3 py-1.5 bg-surface-elevated border-b border-border-subtle text-center"
      role="status"
      data-testid="webview-writes-banner"
      data-reason={state.reason}
    >
      <span className="text-2xs text-text-secondary">{MESSAGES[state.reason] ?? MESSAGES.unverified}</span>
    </div>
  );
}
