import { useState, useMemo, useRef, useEffect } from "react";
import { useArtifactStore } from "../stores/artifact";
import { useConnectionStore } from "../stores/connection";
import { usePreferencesStore, resolveTheme } from "../stores/preferences";
import { useModal } from "../hooks/useModal";
import { ArtifactIcon } from "./icons/ArtifactIcons";
import { fuzzyScore } from "../lib/fuzzy";
import { computeAttention } from "../lib/attention";
import { useOfflineReason } from "../hooks/useOfflineReason";
import { useToastStore } from "../stores/toast";
import { approveRefusalOf, type ApproveRefusal } from "./artifacts/ApproveRefusalNote";

/** Recursively collect string VALUES from artifact content (keys excluded). */
function collectStrings(v: unknown, out: string[] = []): string {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectStrings(x, out));
  return out.join(" ").replace(/\s+/g, " ");
}

interface PaletteItem {
  /** E3 (L3) — flattened artifact content, lowercase, capped; substring-searched. */
  searchText?: string;
  id: string;
  label: string;
  description?: string;
  icon?: string; // artifact type or action icon
  type: "artifact" | "action";
  action: () => void;
  /** #467 review — set when the command can't run now (e.g. offline): shown,
   *  disabled, with this reason, and Enter won't run it. */
  disabledReason?: string;
}

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const offline = useOfflineReason(); // #467 review — Approve all is an act
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const { dialogProps } = useModal({ onClose });
  const artifacts = useArtifactStore((s) => s.artifacts);
  const selectArtifact = useArtifactStore((s) => s.openArtifact);
  const updateArtifactStatus = useArtifactStore((s) => s.updateArtifactStatus);
  const selectedArtifactId = useArtifactStore((s) => s.selectedArtifactId);
  const nextUpBar = usePreferencesStore((s) => s.nextUpBar);
  const theme = usePreferencesStore((s) => s.theme);
  const setTheme = usePreferencesStore((s) => s.setTheme);
  const toggleSidebar = usePreferencesStore((s) => s.toggleSidebar);

  // Build searchable items
  const boundSessionId = useConnectionStore((st) => st.sessionId);
  const allItems = useMemo((): PaletteItem[] => {
    const items: PaletteItem[] = [];

    // Actions
    // F9 (L7) — the merged store carries OTHER sessions' drafts: a blanket
    // approve-all silently reviewed work the user may never have looked at
    // (and F6's owner routing means those writes now LAND). Scope to the
    // bound session when one is bound; the label discloses the scope + count.
    const approvableDrafts = artifacts.filter(
      (a) =>
        a.status === "draft" &&
        a.type !== "decision" &&
        (!boundSessionId || a.sessionId === boundSessionId),
    );
    const draftSessionCount = new Set(approvableDrafts.map((a) => a.sessionId)).size;
    // #430 PR 3 — attention commands, both routed through computeAttention.
    // "Next pending" is available with the Next-up bar on OR off: it only moves
    // the selection (like `n`), in the bar's Decide order (most consequential first, #430 slice 1), and needs
    // no bar to be useful. "Open review queue" opens the BAR's expanded queue,
    // so it is offered only when the bar is on — with it off there is no queue
    // surface to open, and a command that does nothing would lie.
    const decideQueue = computeAttention({ artifacts }).lanes.decide;
    if (decideQueue.length > 0) {
      items.push({
        id: "action_next_pending",
        label: `Next pending (${decideQueue.length} waiting on you, most consequential first)`,
        type: "action",
        action: () => {
          const idx = decideQueue.findIndex((d) => d.id === selectedArtifactId);
          const target = decideQueue[(idx + 1) % decideQueue.length]; // idx=-1 → the oldest
          if (target?.artifactId) selectArtifact(target.artifactId);
          onClose();
        },
      });
    }
    if (nextUpBar) {
      items.push({
        id: "action_open_review_queue",
        label: "Open review queue (Next-up bar)",
        type: "action",
        action: () => {
          onClose();
          window.dispatchEvent(new CustomEvent("dp:open-next-up"));
        },
      });
    }
    items.push({
      id: "action_past_sessions",
      label: "Browse past sessions (replay)",
      type: "action",
      action: () => {
        window.dispatchEvent(new CustomEvent("dp:open-sessions"));
        onClose(); // review BLOCKER — the modal opened UNDER the still-mounted palette
      },
    });
    items.push({
      id: "action_project_decisions",
      label: "View project decisions (all sessions)",
      type: "action",
      action: () => {
        window.dispatchEvent(new CustomEvent("dp:open-decisions"));
        onClose(); // open the modal from under the still-mounted palette
      },
    });
    items.push({
      id: "action_features",
      label: "View features (grouped work across all sessions)",
      type: "action",
      action: () => {
        window.dispatchEvent(new CustomEvent("dp:open-features"));
        onClose(); // open the modal from under the still-mounted palette
      },
    });
    // #212 (J4) — the top-level header Ledger button was cut; the palette
    // ("⌘K unifies everything") is now the keyboard door to the Ledger drawer,
    // alongside the Diagnostics entry. Same dp:open-your-taste event the taste
    // toasts + Diagnostics entry use, so all three land on the same drawer.
    items.push({
      id: "action_ledger",
      label: "Open the Ledger (cross-project taste)",
      type: "action",
      action: () => {
        window.dispatchEvent(new CustomEvent("dp:open-your-taste"));
        onClose(); // open the drawer from under the still-mounted palette
      },
    });
    items.push({
      id: "action_approve_all",
      label: `Approve all ${approvableDrafts.length} draft artifact${approvableDrafts.length === 1 ? "" : "s"}${boundSessionId ? " in this session" : !boundSessionId && draftSessionCount > 1 ? ` across ${draftSessionCount} sessions` : ""} (except decisions)`,
      type: "action",
      // #467 review — an act like any other: refused while this tab is offline.
      ...(offline ? { disabledReason: offline, description: offline } : {}),
      // F2 — decisions are intentionally EXCLUDED: a blanket "approved" flip
      // records no optionId, so the agent never learns which option was picked
      // (and resolveDecision never runs). They must be resolved individually via
      // the decision card. Await sequentially so a flaky daemon surfaces one
      // error toast, not N parallel ones, and a mid-batch failure stops cleanly.
      // #792 — a skeleton plan's refusal (open line comments / stale review) is
      // per item, not a failure: the plan stays a draft, the batch goes on, and
      // one specific toast names the refusals (the palette has no in-place note).
      action: async () => {
        if (offline) return;
        // Bind every queued plan to the revision rendered at activation, before
        // an earlier request can wait while a live update replaces a later plan.
        const approvals = approvableDrafts.map((a) => ({
          id: a.id,
          reviewedRevision: a.type === "plan" ? a.updatedAt : undefined,
        }));
        const refused: ApproveRefusal["kind"][] = [];
        for (const a of approvals) {
          try {
            await updateArtifactStatus(a.id, "approved", undefined, undefined, undefined, {
              inlineRefusal: true,
              ...(a.reviewedRevision !== undefined ? { reviewedRevision: a.reviewedRevision } : {}),
            });
          } catch (err) {
            const refusal = approveRefusalOf(err);
            if (refusal) { refused.push(refusal.kind); continue; }
            break; // store already toasted; don't fire a cascade of failures
          }
        }
        if (refused.length > 0) {
          const reasons = [
            ...(refused.includes("open_line_comments") ? ["open line comments"] : []),
            ...(refused.includes("stale_review") ? ["stale review"] : []),
          ].join(" / ");
          const n = refused.length;
          useToastStore.getState().push({
            kind: "info",
            title: `${n} approval${n === 1 ? "" : "s"} refused: ${reasons}`,
            body: `Open the plan${n === 1 ? "" : "s"} to resolve.`,
          });
        }
        onClose();
      },
    });
    // L4 (#196) — flip AWAY from the RESOLVED appearance, not the raw setting.
    // From the "system" default a naive dark↔light flip could set the theme the
    // OS already shows (a no-op first click). This lands on an explicit
    // dark/light; returning to "system" stays in the Settings sheet (the
    // palette is a fast binary flip, not a three-way cycle).
    const resolvedAppearance = resolveTheme(theme);
    items.push({
      id: "action_toggle_theme",
      label: `Switch to ${resolvedAppearance === "dark" ? "light" : "dark"} mode`,
      type: "action",
      action: () => { setTheme(resolvedAppearance === "dark" ? "light" : "dark"); onClose(); },
    });
    items.push({
      id: "action_toggle_sidebar",
      label: "Toggle sidebar",
      type: "action",
      action: () => { toggleSidebar(); onClose(); },
    });

    // Artifacts
    for (const a of artifacts) {
      if (a.status === "superseded") continue;
      // E3 (L3) — content is searchable, not just title/type: at 15+
      // artifacts "where did we discuss the retry policy?" needs an answer.
      // Review — string VALUES only: JSON.stringify put schema KEYS in the
      // haystack, so queries like 'status'/'steps'/'evidence' matched every
      // artifact structurally. 50KB cap (was a silent 2KB truncation that
      // failed exactly on the big artifacts where search matters most).
      const contentText = collectStrings(a.content).slice(0, 50_000).toLowerCase();
      items.push({
        id: a.id,
        label: a.title,
        description: `${a.type} · ${a.status}`,
        searchText: contentText,
        icon: a.type,
        type: "artifact",
        action: () => { selectArtifact(a.id); onClose(); },
      });
    }

    return items;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- store actions are stable identities; onClose (prop) is identity-unstable but behaviorally constant (a stale one still closes via stable setState)
  }, [artifacts, theme, boundSessionId, selectedArtifactId, nextUpBar, offline]);

  // Filter and sort by fuzzy score
  const results = useMemo(() => {
    if (!query.trim()) return allItems.slice(0, 10);

    return allItems
      .map((item) => ({
        item,
        score: Math.max(
          fuzzyScore(query, item.label),
          fuzzyScore(query, item.description ?? ""),
          // Content: exact-substring only (fuzzy over a 2000-char haystack
          // matches everything); scored below title hits so titles rank first.
          item.searchText?.includes(query.trim().toLowerCase()) ? 1 : -1,
        ),
      }))
      .filter((r) => r.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map((r) => r.item);
  }, [query, allItems]);

  // Reset selection when results change
  useEffect(() => {
    setSelectedIndex(0);
  }, [results.length]);

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const picked = results[selectedIndex];
      if (picked && !picked.disabledReason) picked.action();
    }
    // Escape is handled by useModal's dialogProps.onKeyDown on the panel (the
    // input's keydown bubbles to it) — no branch here, or it'd double-close.
  };

  return (
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" onClick={onClose} />

      {/* Palette */}
      <div
        {...dialogProps}
        aria-label="Command palette"
        className="fixed top-[20%] left-1/2 -translate-x-1/2 z-50 w-[500px] max-w-[90vw]
                      bg-surface-elevated border border-border-default rounded-xl shadow-2xl overflow-hidden"
      >
        {/* Search input */}
        <div className="px-4 py-3 border-b border-border-default">
          <input
            ref={inputRef}
            type="text"
            placeholder="Search artifacts, actions..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            className="w-full bg-transparent text-sm text-text-primary placeholder-text-muted
                       focus:outline-none"
          />
        </div>

        {/* Results */}
        <div className="max-h-[300px] overflow-y-auto py-1">
          {results.length === 0 ? (
            <div className="px-4 py-3 text-xs text-text-muted">No results</div>
          ) : (
            results.map((item, i) => (
              <button
                key={item.id}
                onClick={item.action}
                disabled={!!item.disabledReason}
                title={item.disabledReason}
                onMouseEnter={() => setSelectedIndex(i)}
                className={`w-full flex items-center gap-3 px-4 py-2 text-left transition-colors ${
                  i === selectedIndex
                    ? "bg-accent-blue-dim/40 text-accent-blue"
                    : "text-text-secondary hover:bg-surface-hover"
                }`}
              >
                {item.type === "artifact" && item.icon ? (
                  <ArtifactIcon type={item.icon} className="w-4 h-4 shrink-0" />
                ) : (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" className="shrink-0 opacity-50">
                    <path d="M6 3l5 5-5 5" />
                  </svg>
                )}
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-medium truncate">{item.label}</div>
                  {item.description && (
                    <div className="text-2xs text-text-muted truncate">{item.description}</div>
                  )}
                </div>
                {i === selectedIndex && (
                  <span className="text-2xs text-text-muted shrink-0">Enter</span>
                )}
              </button>
            ))
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2 border-t border-border-subtle flex items-center gap-3 text-2xs text-text-muted">
          <span><kbd className="font-mono">↑↓</kbd> navigate</span>
          <span><kbd className="font-mono">Enter</kbd> select</span>
          <span><kbd className="font-mono">Esc</kbd> close</span>
        </div>
      </div>
    </>
  );
}
