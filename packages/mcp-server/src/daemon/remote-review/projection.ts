import { ArtifactStatusSchema, ArtifactTypeSchema, type Artifact } from "@deeppairing/shared";

const MAX_ARTIFACTS = 24;
// Bound work even when recent records are malformed or belong to another session.
const MAX_SCANNED_ARTIFACTS = 96;
const MAX_TITLE_LENGTH = 120;
const MAX_EXCERPT_LENGTH = 500;

export interface RemoteReviewSnapshot {
  artifacts: Array<{
    title: string;
    type: Artifact["type"];
    status: Artifact["status"];
    excerpt: string;
  }>;
  truncated: boolean;
}

function boundedText(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  if (value.length <= limit) return value;
  const prefix = value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "");
  return `${prefix}…`;
}

function excerpt(artifact: Artifact): string {
  const content = artifact.content;
  switch (artifact.type) {
    case "research":
    case "changeset":
    case "debrief":
    case "page":
      return boundedText(content?.summary, MAX_EXCERPT_LENGTH);
    case "decision":
      return boundedText(content?.context, MAX_EXCERPT_LENGTH);
    case "reasoning":
      return boundedText(content?.reasoning, MAX_EXCERPT_LENGTH);
    case "spec":
      return boundedText(content?.objective, MAX_EXCERPT_LENGTH);
    case "explainer":
      return boundedText(content?.overview, MAX_EXCERPT_LENGTH);
    case "plan": {
      const steps = content?.steps;
      if (!Array.isArray(steps)) return "";
      return boundedText(
        steps.slice(0, 3).map((step) => boundedText(step?.description, MAX_EXCERPT_LENGTH))
          .filter(Boolean).join("\n"),
        MAX_EXCERPT_LENGTH,
      );
    }
    case "code_change":
      return "";
  }
}

/**
 * Only accepts the grant's session and stored artifacts. No identifiers or rich
 * content cross this boundary. The shell must render these strings as text.
 * Limits bound JSON even if every input code unit takes six escaped bytes.
 */
export function projectRemoteReviewSnapshot(
  sessionId: string,
  artifacts: readonly Artifact[],
): RemoteReviewSnapshot {
  const rows: RemoteReviewSnapshot["artifacts"] = [];
  const firstIndex = Math.max(0, artifacts.length - MAX_SCANNED_ARTIFACTS);
  for (let i = artifacts.length - 1; i >= firstIndex; i--) {
    const artifact = artifacts[i];
    if (!artifact || artifact.sessionId !== sessionId ||
      !ArtifactTypeSchema.options.includes(artifact.type) ||
      !ArtifactStatusSchema.options.includes(artifact.status)) continue;
    if (rows.length === MAX_ARTIFACTS) return { artifacts: rows, truncated: true };
    rows.push({
      title: boundedText(artifact.title, MAX_TITLE_LENGTH),
      type: artifact.type,
      status: artifact.status,
      excerpt: excerpt(artifact),
    });
  }
  return { artifacts: rows, truncated: firstIndex > 0 };
}
