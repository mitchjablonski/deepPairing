import { useEffect, useRef, useState, useCallback } from "react";
import { apiBase, apiGet } from "../../lib/api";
import { useArtifactStore } from "../../stores/artifact";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { useOverlayPresence } from "../../stores/overlay";
import { useOfflineReason } from "../../hooks/useOfflineReason";
import { useUnsavedText } from "../../lib/unsavedText";

interface FileViewerProps {
  filePath: string;
  highlightStart?: number;
  highlightEnd?: number;
  /** Artifact ID for anchoring comments */
  artifactId?: string;
  onClose: () => void;
}

export function FileViewer({
  filePath,
  highlightStart,
  highlightEnd,
  artifactId,
  onClose,
}: FileViewerProps) {
  const offline = useOfflineReason(); // #487 review — act paths gate on the shared offline condition (#467)
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  

  // Line selection state
  const [selectStart, setSelectStart] = useState<number | null>(null);
  const [selectEnd, setSelectEnd] = useState<number | null>(null);
  const [commentText, setCommentText] = useState("");
  useUnsavedText(`file-comment:${filePath}`, commentText); // #487 review (Fable) — Reload asks before discarding it
  const [submitting, setSubmitting] = useState(false);

  const submitComment = useArtifactStore((s) => s.submitComment);
  useOverlayPresence(); // UX4 — suppress global artifact shortcuts while this modal is up

  // U3 — the modal was a keyboard trap: no Escape, no backdrop-dismiss, and the
  // loading branch had no Close, so a hung /api/files fetch stranded the user.
  // A document-level Escape closes it from any branch; the main panel also traps
  // Tab + restores focus to the trigger on unmount.
  const panelRef = useRef<HTMLDivElement>(null);
  useFocusTrap(panelRef, !loading && !error && !!content);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // If a line selection is open, let the input's own Escape clear it first.
        if (selectStart == null) onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, selectStart]);

  useEffect(() => {
    setLoading(true);
    // C-4 — /api/files is Bearer-gated (reading project files is the daemon's
    // highest-value read). The daemon injects the token as
    // window.__deepPairingToken into the served index.html; attach it the same
    // way RepairDecisionModal does for /api/prompts.
    const token = (window as any).__deepPairingToken as string | undefined;
    // #765 — absolute, like every other read: a relative URL resolves
    // against the VS Code webview's own origin, not the daemon.
    apiGet(
      `${apiBase()}/api/files?path=${encodeURIComponent(filePath)}`,
      token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
    )
      .then((res) => {
        if (!res.ok) throw new Error("File not cached");
        return res.json();
      })
      .then((data) => setContent(data.content))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [filePath]);

  useEffect(() => {
    if (content && highlightRef.current) {
      highlightRef.current.scrollIntoView?.({ behavior: "smooth", block: "center" });
    }
  }, [content]);

  const handleLineClick = useCallback(
    (lineNum: number, shiftKey: boolean) => {
      if (shiftKey && selectStart != null) {
        // Extend selection
        setSelectEnd(lineNum);
      } else {
        // Start new selection
        setSelectStart(lineNum);
        setSelectEnd(lineNum);
      }
    },
    [selectStart],
  );

  const clearSelection = () => {
    setSelectStart(null);
    setSelectEnd(null);
    setCommentText("");
  };

  const selectionRange =
    selectStart != null && selectEnd != null
      ? { start: Math.min(selectStart, selectEnd), end: Math.max(selectStart, selectEnd) }
      : null;

  const lines = content?.split("\n") ?? [];

  const getSelectedSnippet = (): string => {
    if (!selectionRange) return "";
    return lines.slice(selectionRange.start - 1, selectionRange.end).join("\n");
  };

  const handleSubmitComment = async () => {
    if (offline) return; // #487 review — refused offline (the control is disabled too)
    if (!commentText.trim() || !artifactId || !selectionRange) return;
    setSubmitting(true);
    try {
      await submitComment(
        artifactId,
        commentText.trim(),
        {
          lineStart: selectionRange.start,
          lineEnd: selectionRange.end,
          filePath,
        },
      );
      // U4 — only clear on success. The store already rolls back + toasts on
      // failure (and re-throws), so on error we keep the typed text and the
      // selection so the user can retry instead of losing their comment.
      setCommentText("");
      clearSelection();
    } catch {
      /* store surfaced the error toast; leave text + selection intact for retry */
    } finally {
      // Always re-enable — pre-U4 a thrown POST left `submitting` true forever,
      // permanently disabling the composer.
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" onClick={onClose}>
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Loading ${filePath}`}
          onClick={(e) => e.stopPropagation()}
          className="bg-surface-primary rounded-lg p-6 flex items-center gap-4"
        >
          <span className="text-sm text-text-muted">Loading {filePath}…</span>
          {/* U3 — a Close even while loading, so a hung fetch can't trap the user. */}
          <button onClick={onClose} className="px-2 py-1 text-xs text-text-muted hover:text-text-primary hover:bg-surface-hover rounded">
            Close
          </button>
        </div>
      </div>
    );
  }

  if (error || !content) {
    return (
      <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" onClick={onClose}>
        <div
          role="dialog"
          aria-modal="true"
          aria-label="File unavailable"
          onClick={(e) => e.stopPropagation()}
          className="bg-surface-primary rounded-lg p-6 max-w-sm"
        >
          <p className="text-sm text-accent-red mb-3">
            {error ?? "File not available"} — the agent hasn't read this file yet.
          </p>
          <button onClick={onClose} className="px-3 py-1.5 bg-surface-elevated text-sm rounded hover:bg-surface-hover">
            Close
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-8" onClick={onClose}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${filePath} (file viewer)`}
        onClick={(e) => e.stopPropagation()}
        className="bg-surface-primary rounded-lg shadow-xl flex flex-col max-w-4xl w-full max-h-[85vh]"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-border-default bg-surface-secondary rounded-t-lg">
          <div className="flex items-center gap-2">
            <span className="text-sm font-mono font-medium text-text-primary">{filePath}</span>
            <span className="text-xs text-text-muted">{lines.length} lines</span>
            {highlightStart != null && highlightEnd != null && (
              <span className="px-1.5 py-0.5 text-xs bg-accent-amber-dim text-accent-amber rounded">
                Evidence: L{highlightStart}-{highlightEnd}
              </span>
            )}
            {selectionRange && (
              <span className="px-1.5 py-0.5 text-xs bg-accent-blue-dim text-accent-blue rounded">
                Selected: L{selectionRange.start}-{selectionRange.end}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {selectionRange && (
              <button
                onClick={clearSelection}
                className="px-2 py-1 text-xs text-text-muted hover:text-text-primary hover:bg-surface-hover rounded"
              >
                Clear selection
              </button>
            )}
            <button
              onClick={onClose}
              className="px-2 py-1 text-xs text-text-muted hover:text-text-primary hover:bg-surface-hover rounded"
            >
              Close
            </button>
          </div>
        </div>

        {/* Instruction hint */}
        {!selectionRange && (
          <div className="px-4 py-1.5 bg-accent-blue-dim border-b border-accent-blue/20 text-xs text-accent-blue">
            Click a line number to select it. Shift-click to select a range. Then add a comment.
          </div>
        )}

        {/* File content */}
        <div className="flex-1 overflow-auto">
          <pre className="text-xs font-mono leading-5">
            {lines.map((line, i) => {
              const lineNum = i + 1;
              const isEvidenceHighlight =
                highlightStart != null &&
                highlightEnd != null &&
                lineNum >= highlightStart &&
                lineNum <= highlightEnd;
              const isSelected =
                selectionRange != null &&
                lineNum >= selectionRange.start &&
                lineNum <= selectionRange.end;

              return (
                <div
                  key={i}
                  ref={isEvidenceHighlight && lineNum === highlightStart ? highlightRef : undefined}
                  className={`flex ${
                    isSelected
                      ? "bg-accent-blue-dim border-l-2 border-accent-blue"
                      : isEvidenceHighlight
                        ? "bg-accent-amber-dim border-l-2 border-accent-amber"
                        : "hover:bg-surface-secondary border-l-2 border-transparent"
                  }`}
                >
                  <span
                    role="button"
                    tabIndex={0}
                    aria-label={`Comment on line ${lineNum}${isSelected ? " (selected)" : ""} — Shift+Enter to extend the range`}
                    aria-pressed={isSelected}
                    onClick={(e) => handleLineClick(lineNum, e.shiftKey)}
                    onKeyDown={(e) => {
                      // a11y — line selection was mouse-only; Enter selects this
                      // line, Shift+Enter extends the range (mirrors shift-click).
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handleLineClick(lineNum, e.shiftKey);
                      }
                    }}
                    className={`w-12 shrink-0 text-right pr-3 py-0.5 select-none border-r border-border-subtle cursor-pointer hover:bg-accent-blue-dim hover:text-accent-blue transition-colors focus:outline-none focus:ring-1 focus:ring-accent-blue focus:ring-inset ${
                      isSelected ? "text-accent-blue font-semibold" : isEvidenceHighlight ? "text-text-secondary" : "text-text-muted"
                    }`}
                  >
                    {lineNum}
                  </span>
                  <span className={`px-3 py-0.5 whitespace-pre flex-1 ${
                    isSelected ? "text-text-primary" : isEvidenceHighlight ? "text-text-primary" : "text-text-secondary"
                  }`}>
                    {line || " "}
                  </span>
                </div>
              );
            })}
          </pre>
        </div>

        {/* Comment input — appears when lines are selected */}
        {selectionRange && artifactId && (
          <div className="border-t border-border-default p-3 bg-surface-secondary rounded-b-lg">
            <div className="mb-2">
              <div className="text-xs text-text-muted mb-1">
                Comment on <span className="font-mono font-medium text-accent-blue">L{selectionRange.start}-{selectionRange.end}</span>:
              </div>
              <pre className="text-xs font-mono bg-surface-primary border border-border-default rounded p-2 max-h-20 overflow-auto text-text-secondary">
                {getSelectedSnippet()}
              </pre>
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                placeholder="Add your comment about these lines..."
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    handleSubmitComment();
                  }
                  if (e.key === "Escape") clearSelection();
                }}
                disabled={submitting}
                autoFocus
                // UX3 — themed tokens; the old gray border + no bg/text rendered
                // black-on-dark (invisible while typing) in the dark theme.
                className="flex-1 px-3 py-2 bg-surface-secondary border border-border-default rounded text-xs
                           text-text-primary placeholder-text-muted
                           focus:outline-none focus:ring-1 focus:ring-accent-blue focus:border-transparent"
              />
              <button
                title={offline ?? undefined}
                onClick={handleSubmitComment}
                disabled={(!commentText.trim() || submitting) || !!offline}
                className="px-3 py-2 bg-accent-blue-strong text-white text-xs font-medium rounded
                           hover:bg-accent-blue/80 disabled:bg-surface-elevated disabled:text-text-muted transition-colors"
              >
                Comment
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
