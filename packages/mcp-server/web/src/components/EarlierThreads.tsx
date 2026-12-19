import { AnchoredThread } from "./AnchoredThread";
import type { EarlierThread } from "../lib/findingThreads";

/** Comments from earlier versions whose subject this version no longer has. */
export function EarlierThreads({ artifactId, threads }: { artifactId: string; threads: EarlierThread[] }) {
  if (threads.length === 0) return null;
  return (
    <section className="space-y-2" aria-label="Comments on earlier versions" data-testid="earlier-threads">
      <h3 className="text-xs font-semibold text-text-muted uppercase tracking-wide">Comments on earlier versions</h3>
      <p className="text-2xs text-text-muted">This version changed or dropped what these were about.</p>
      {threads.map((t) => (
        <div key={t.key} className="p-3 bg-surface-secondary rounded-lg border border-white/[0.06]">
          <div className="text-xs font-medium text-text-primary break-words">
            {t.title ?? "An earlier part"}
            {t.version != null && <span className="text-text-muted font-normal"> (v{t.version})</span>}
          </div>
          <AnchoredThread artifactId={artifactId} comments={t.comments} label={t.title ?? "an earlier part"} keepVerdicts />
        </div>
      ))}
    </section>
  );
}
