import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { installPreloadErrorRecovery } from "./lib/chunk-error";
import { LazyMotion, domAnimation } from "motion/react";
import "./index.css";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { checkProjectParam } from "./lib/inbox";
import { useToastStore } from "./stores/toast";

// E5 — a stale tab's first re-hashed chunk import fails after a deploy;
// auto-reload once (loop-guarded) so the tab picks up the fresh index.html.
installPreloadErrorRecovery();

// #848 — an inbox link to another project carries `project=<hash>`. If this
// daemon serves a DIFFERENT project (the port changed hands between the sweep
// and the click), drop the session/artifact ids before anything binds them,
// and say so. Runs before the first render, so no deep link resolves first.
try {
  const verdict = checkProjectParam(
    window.location.search,
    typeof (window as { __dpProjectHash?: unknown }).__dpProjectHash === "string"
      ? (window as unknown as { __dpProjectHash: string }).__dpProjectHash
      : null,
  );
  if (verdict) {
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${verdict.search}${window.location.hash}`);
    if (verdict.mismatch) {
      useToastStore.getState().push({
        kind: "info",
        title: "This port now serves a different project",
        body: "The inbox link pointed at a project that is no longer running here. Showing this project instead; reopen the inbox to find the item.",
      });
    }
  }
} catch {
  // A URL we can't parse is left exactly as it was.
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      {/* B5 — LazyMotion + `m.` components (ArtifactPanel, DecisionCard)
          instead of the full `motion` import: only the domAnimation feature
          set ships (~15-20kB gzip saved vs full motion; domAnimation itself
          is still statically imported here). strict throws if a full
          `motion.` component sneaks back in. */}
      <LazyMotion features={domAnimation} strict>
        <App />
      </LazyMotion>
    </ErrorBoundary>
  </StrictMode>,
);
