import { useState } from "react";
import { apiGet, apiBase, sessionHeaders } from "../lib/api";
import { useArtifactStore } from "../stores/artifact";
import { useOfflineReason } from "../hooks/useOfflineReason";
import { buildExportBody, collectExportDiagrams, renderExportSnapshots } from "../lib/exportDiagramSnapshots";
import { sharedMermaidFrameRenderer } from "../lib/mermaidFrameRenderer";
import type { MermaidRenderer } from "../lib/pageMermaid";
import { repairMermaidSource } from "./MermaidDiagram";

/** #836 — test seam: the renderer used for export snapshots. Production
 *  leaves it null and uses the shared isolated frame renderer. */
let exportRendererForTests: MermaidRenderer | null = null;
export function setExportRendererForTests(renderer: MermaidRenderer | null): void {
  exportRendererForTests = renderer;
}

/** #836 — render the session's diagrams for the page. Best-effort: any
 *  failure just means fewer pictures (those diagrams keep the source note). */
async function exportSnapshots(sessionId: string | undefined): Promise<Record<string, string>> {
  try {
    const diagrams = collectExportDiagrams(useArtifactStore.getState().artifacts, sessionId);
    if (diagrams.length === 0) return {};
    const renderer = exportRendererForTests ?? sharedMermaidFrameRenderer().render;
    return await renderExportSnapshots(diagrams, { renderer, repair: repairMermaidSource });
  } catch {
    return {};
  }
}


/**
 * R3 — the filename the SERVER chose, out of the Content-Disposition it already
 * sends. Falls back to the old constant only when the header is missing or
 * unparseable (a proxy stripped it, a test fake omitted it) — never to a name
 * that silently collides with the last export.
 */
export function filenameFromDisposition(disposition: string | null | undefined): string {
  const raw = String(disposition ?? "");
  const star = raw.match(/filename\*=(?:UTF-8'')?"?([^";]+)"?/i);
  const plain = raw.match(/filename="?([^";]+)"?/i);
  const found = (star?.[1] ?? plain?.[1] ?? "").trim();
  let name = found;
  if (star?.[1]) {
    try {
      name = decodeURIComponent(found);
    } catch {
      name = found;
    }
  }
  // Never let a server-supplied name escape the download directory.
  name = name.replace(/[\\/]/g, "_").replace(/^\.+/, "");
  return name && /\.html?$/i.test(name) ? name : "deeppairing-session.html";
}

const formats = [
  { id: "learnings", label: "Learnings", description: "Concepts named, approaches rejected" },
  { id: "pr-description", label: "PR Description", description: "Concise summary for pull requests" },
  { id: "pr-comments", label: "PR Comments (from pairing)", description: "Pairing findings as file:line anchored PR comments" },
  { id: "adr", label: "ADR", description: "Architecture Decision Record" },
  { id: "replay", label: "Replay Narrative", description: "Chronological walkthrough with annotations" },
  { id: "full", label: "Full Report", description: "Complete session with code" },
] as const;

export function ExportMenu() {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  // F7 — an honest failure line. The old catch opened the same URL in a new
  // tab, which CANNOT work: II2 fail-closes every /api/* request without
  // X-Project-Hash, and a plain tab navigation sends none — so the "fallback"
  // reliably produced a 403 JSON page and looked like the export was broken in
  // a new and mysterious way. Better to say the export failed.
  const [error, setError] = useState<string | null>(null);
  // R3 — the export-time secret warning, relayed from the response header. The
  // MCP tool and the CLI have warned since F6; this menu — the surface with an
  // actual person behind it — was the one that didn't.
  const [warning, setWarning] = useState<string | null>(null);
  // Q5 — code is INCLUDED by default (the diffs are the point of a shared
  // page); the checkbox is the opt-out for a repo whose code shouldn't leave.
  const [includeCode, setIncludeCode] = useState(true);
  // #836 — true while the diagrams are being drawn for the page.
  const [preparing, setPreparing] = useState(false);
  // #836 — "Share as page" POSTs to the daemon, so it is an act: disabled
  // while this tab is offline, with the shared reason as its tooltip (#467).
  const offline = useOfflineReason();

  const handleExport = async (format: string) => {
    setError(null);
    try {
      const res = await apiGet(`${apiBase()}/api/export?format=${format}`);
      if (!res.ok) throw new Error(String(res.status));
      const markdown = await res.text();

      await navigator.clipboard.writeText(markdown);
      setCopied(format);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setError("Export failed — is the daemon still running?");
      setTimeout(() => setError(null), 4000);
    }
    setOpen(false);
  };

  // Q5 — the shareable page. Unlike the markdown formats (copied to the
  // clipboard) this one DOWNLOADS a self-contained .html file: it's a document
  // you send to someone, not text you paste.
  const handleShareAsPage = async () => {
    if (offline) return;
    setError(null);
    setWarning(null);
    // #836 review — PIN the export to the project + session bound at the
    // click. Drawing the diagrams can take seconds; if the tab switches
    // session or project meanwhile (even away and back), the request must
    // still go to the daemon and session this click meant, with the headers
    // captured now — apiGet would rebuild them from the binding at dispatch.
    const url = `${apiBase()}/api/export.html?includeCode=${includeCode ? "1" : "0"}`;
    const headers = sessionHeaders();
    const sessionId = headers["X-Session-Id"];
    try {
      // #836 — send the pictures this browser can draw. Not when code is
      // redacted: a diagram's labels are its source, and the server would drop
      // them anyway.
      setPreparing(true);
      const rendered = includeCode ? await exportSnapshots(sessionId) : {};
      // The body is measured in real UTF-8 bytes against the route's cap; past
      // it, the largest snapshots are dropped (a source-only page at worst).
      const { body, kept } = buildExportBody(includeCode, rendered);
      let res = await fetch(url, { method: "POST", headers, body });
      if (res.status === 413 && kept > 0) {
        // Still refused for size: never lose the download over pictures.
        res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ includeCode, renderedDiagrams: {} }) });
      }
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      // R3 — the SERVER's filename. This hardcoded "deeppairing-session.html",
      // so every page a human ever downloaded had the same name: exporting two
      // sessions overwrote the first, and the deterministic session-stamped
      // name the server had ALREADY computed (session-<id>-<date>.html — the
      // same name the MCP tool and the CLI write to disk) was discarded on the
      // one surface a human actually clicks.
      a.download = filenameFromDisposition(res.headers?.get?.("Content-Disposition"));
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objectUrl);
      // R3 — relay the export-time secret scan. Warn-only: the file has already
      // downloaded, exactly as before.
      const secretWarning = res.headers?.get?.("X-DeepPairing-Secret-Warning");
      if (secretWarning) setWarning(secretWarning);
      setCopied("html");
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setError("Couldn't build the page — is the daemon still running?");
      setTimeout(() => setError(null), 4000);
    }
    setPreparing(false);
    setOpen(false);
  };

  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 px-2.5 py-1 rounded text-2xs font-medium
                   text-text-muted hover:text-text-secondary hover:bg-surface-hover transition-colors"
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
          <path d="M6 1v7M3 5l3 3 3-3M2 10h8" />
        </svg>
        {preparing ? "Preparing…" : copied ? (copied === "html" ? "Downloaded!" : "Copied!") : "Export"}
      </button>

      {error && (
        <div
          role="status"
          className="absolute right-0 top-full mt-1 z-50 w-64 px-3 py-2 rounded-lg
                     bg-surface-elevated border border-border-default shadow-xl text-2xs text-text-secondary"
        >
          {error}
        </div>
      )}

      {warning && (
        <div
          role="alert"
          className="absolute right-0 top-full mt-1 z-50 w-80 px-3 py-2 rounded-lg
                     bg-surface-elevated border border-amber-500/60 shadow-xl text-2xs text-text-secondary"
        >
          <div className="font-medium text-text-primary mb-0.5">Check the page before you send it</div>
          {warning}
          <button
            onClick={() => setWarning(null)}
            className="mt-1 block text-2xs text-text-muted hover:text-text-secondary underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full mt-1 z-50 w-64 bg-surface-elevated border border-border-default rounded-lg shadow-xl overflow-hidden">
            <button
              onClick={handleShareAsPage}
              disabled={preparing || !!offline}
              title={offline ?? undefined}
              className="w-full text-left px-3 py-2 hover:bg-surface-hover transition-colors border-b border-border-default"
            >
              <div className="text-xs font-medium text-text-primary">Share as page (.html)</div>
              <div className="text-2xs text-text-muted">
                One self-contained file a colleague can read — the whole session story
              </div>
            </button>
            <label
              className="flex items-start gap-2 px-3 py-1.5 border-b border-border-default cursor-pointer"
              onClick={(e) => e.stopPropagation()}
            >
              <input
                type="checkbox"
                className="mt-0.5"
                checked={includeCode}
                onChange={(e) => setIncludeCode(e.target.checked)}
              />
              <span className="text-2xs text-text-muted">Include code in the page (diffs + snippets)</span>
            </label>
            {formats.map((fmt) => (
              <button
                key={fmt.id}
                onClick={() => handleExport(fmt.id)}
                className="w-full text-left px-3 py-2 hover:bg-surface-hover transition-colors"
              >
                <div className="text-xs font-medium text-text-primary">{fmt.label}</div>
                <div className="text-2xs text-text-muted">{fmt.description}</div>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
