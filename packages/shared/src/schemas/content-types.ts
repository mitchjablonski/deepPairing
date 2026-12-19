import { z } from "zod";
import { EvidenceInputSchema } from "./evidence.js";
import { RequirementClaimsSchema } from "./requirement-claims.js";

export const FindingSeveritySchema = z.enum(["info", "low", "medium", "high", "critical"]);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

export const FindingSchema = z.object({
  category: z.string(),
  title: z.string().optional(),
  detail: z.string(),
  /** Optional: high-level architectural findings sometimes have no code
   *  evidence to attach, and that's fine. The structural validator just
   *  needs to ensure findings is an array of objects, not a string. */
  evidence: z.union([z.string(), z.array(EvidenceInputSchema)]).optional(),
  /** How interesting / note-worthy — signals whether this belongs in the session at all. */
  significance: z.enum(["low", "medium", "high"]).describe("How note-worthy this finding is"),
  /**
   * Risk level for prioritization ("if we don't address this, how bad?").
   * Distinct from significance. Helps the developer know what to learn from
   * first. Optional so older sessions remain valid.
   */
  severity: FindingSeveritySchema.optional()
    .describe("Risk level if unaddressed — helps the human prioritize what to study first. Distinct from significance."),
  /**
   * How confident the agent is in this finding. The `present_findings` tool
   * accepts it and the UI renders a confidence badge, so it must be modelled
   * here — otherwise the non-strict validation boundary silently strips it
   * before the artifact is persisted. Optional for back-compat.
   */
  confidence: z.enum(["low", "medium", "high"]).optional().describe("How confident are you in this finding?"),
  impact: z.string().optional().describe("What happens if this is not addressed"),
  recommendation: z.string().optional().describe("What should be done"),
  relatedFindings: z.array(z.string()).optional(),
  /**
   * R1 (#279) — WHO IS THIS FINDING FOR?
   *
   * The privacy hole it closes: /deeppairing:review-pr instructs the agent to
   * sweep the human's philosophy ledger and turn every hit into a finding
   * ("this PR introduces X, which you rejected on 2026-03-04: '<your reason>'").
   * Findings the human approves post VERBATIM as inline comments on someone
   * else's pull request — so in round 13 a stranger's PR received the
   * reviewer's private cross-project stances, dates and all.
   *
   * `internal` means: show it to my pair on the review surface, and NEVER put
   * it in an outbound payload — not as an inline comment, not in the review
   * body. `postable` (the default, and what every finding written before this
   * field existed means) is the old behaviour, unchanged.
   *
   * Optional with a postable default is deliberate back-compat: absent === the
   * pre-R1 meaning, so no stored artifact changes shape or behaviour.
   */
  audience: z.enum(["internal", "postable"]).optional()
    .describe("'internal' = for your pair's eyes only; NEVER posted to a PR — use it for anything read out of their philosophy ledger or private history. 'postable' (the default) = may become an inline PR comment once they approve it."),
  /**
   * R4 P-A (#284) — THE NAMED CONCEPT behind this finding — the pairing-learning
   * hook, finally reachable from the corpus's healthiest surface. Findings are
   * 50% human-commented yet were concept-BLIND: the cross-project ledger was
   * unreachable from the type people actually read, so /review-pr's ledger sweep
   * had to route its learning moment through log_reasoning (the deadest type).
   *
   * Same `{ name, oneLineExplanation? }` shape ConceptBadge already consumes on
   * reasoning / decision options / debrief sections, so the badge renders inline
   * with ZERO new UI — and it is LEDGER-AWARE (recurrence count + your stance,
   * click → the ledger drawer at the matching row). `name` is `.min(1)` (an
   * empty concept is worse than none — it pollutes the ledger with an
   * unmatchable row); defined inline rather than referencing
   * DecisionOptionConceptSchema, which is declared later in this module.
   * Optional for back-compat: absent === today's render, exactly.
   */
  concept: z.object({
    name: z.string().min(1).describe("The underlying pattern (e.g. 'argon2id for password hashing', 'optimistic UI')"),
    oneLineExplanation: z.string().optional()
      .describe("Plain-English so the human learns the pattern, not just the finding"),
  }).optional()
    .describe("The named pattern behind this finding — surfaces as a ledger-aware ConceptBadge the human clicks to see recurrence + their cross-project stance. Name the concept and they learn the pattern, not just the fix."),
});

export type Finding = z.infer<typeof FindingSchema>;

/**
 * R1 (#279) — may this finding leave the machine? The ONE predicate every
 * outbound path consults (the GitHub payload builder and the authorization
 * gate's postable-evidence probe), so "internal" can never come to mean two
 * different things in two places. Absent audience === postable (back-compat).
 */
export function isPostableFinding(finding: { audience?: string } | null | undefined): boolean {
  return !!finding && finding.audience !== "internal";
}

// ResearchContentSchema is defined below PlanVisualSchema (it references it for
// the R4 `visuals` field) — see the "// --- research content ---" marker.

export const FileChangeSchema = z.object({
  filePath: z.string(),
  description: z.string().optional(),
  changeType: z.enum(["create", "modify", "delete"]).optional(),
});

export type FileChange = z.infer<typeof FileChangeSchema>;

/** A files field shared by plan steps and their conditional branches:
 *  either a list of paths or a list of structured FileChange entries. */
const PlanFilesSchema = z.union([z.array(z.string()), z.array(FileChangeSchema)]);

/** One conditional branch of a plan step (executes when the step's
 *  `condition` is met). Mirrors the `branches` shape the present_plan tool
 *  accepts; deliberately not recursive (branches don't nest). */
export const PlanBranchSchema = z.object({
  description: z.string(),
  reasoning: z.string(),
  files: PlanFilesSchema.optional(),
});

export type PlanBranch = z.infer<typeof PlanBranchSchema>;

export const PlanStepSchema = z.object({
  description: z.string(),
  reasoning: z.string(),
  /** Optional: not every plan step touches files (e.g. "run tests",
   *  "review the design"). The structural validator only needs files to
   *  be an array of strings/FileChange when present. */
  files: PlanFilesSchema.optional(),
  motivatedBy: z.array(z.string()).optional().describe("Finding titles that led to this step"),
  preview: z
    .object({
      before: z.string(),
      after: z.string(),
      filePath: z.string(),
    })
    .optional()
    .describe("Before/after code preview"),
  /**
   * Conditional-branch fields the `present_plan` tool accepts and the plan
   * renderer displays. Modelled here so the non-strict validation boundary
   * stops stripping them before the artifact is persisted. Optional for
   * back-compat.
   */
  condition: z.string().optional().describe("Condition that turns this step into a conditional branch"),
  branches: z.array(PlanBranchSchema).optional().describe("Sub-steps that execute if the condition is met"),
  /**
   * D10 (H2) — joint execution tracking. After the human approves a plan the
   * build phase was the longest dead-air stretch in the session: the agent
   * worked silently until a code_change appeared. The agent now marks steps
   * via update_plan_progress and the UI renders a live "Step 3 of 7" strip.
   * Optional for back-compat (absent = execution not tracked).
   */
  status: z.enum(["pending", "in_progress", "done", "skipped"]).optional()
    .describe("Execution status, updated by the agent via update_plan_progress"),
  statusNote: z.string().optional()
    .describe("One-line note shown beside the step (e.g. why it was skipped)"),
  /**
   * Skeleton plans — the SKEL fence id this step fills. The skeleton (stubs
   * fenced `SKEL[id] … /SKEL[id]` with a `SKEL_TODO` body) is written to disk
   * BEFORE the plan is presented; while this step is `in_progress` the
   * preflight hook fences edits to that id's regions. Optional for back-compat
   * (absent = an ordinary prose step).
   */
  skelId: z.string().regex(/^[A-Za-z0-9][\w.-]*$/).optional()
    .describe("Skeleton plans: the SKEL[id] fence this step fills, e.g. \"2\" or \"2.1\" (starts with a letter or digit; then letters, digits, '.', '_' or '-'; no spaces). While the step is in_progress on an approved plan, edits outside that fence are gated."),
});

export type PlanStep = z.infer<typeof PlanStepSchema>;

/** One planned file operation in a `file_map` visual. */
export const PlanVisualFileSchema = z.object({
  path: z.string(),
  change: z.enum(["create", "modify", "delete"]).optional(),
  note: z.string().optional(),
});

export type PlanVisualFile = z.infer<typeof PlanVisualFileSchema>;

/** One line-anchored annotation on an `annotated_code` visual — the agent
 *  pinning an explanation to a specific line ("this is the line that changes,
 *  and here's why"). `line` is the ABSOLUTE line number shown in the gutter
 *  (i.e. within [lineStart, lineStart + lines - 1]). */
export const PlanVisualAnnotationSchema = z.object({
  line: z.number(),
  note: z.string(),
  /** Semantic tag for styling the marker; purely presentational. */
  kind: z.enum(["add", "change", "remove", "context"]).optional(),
});

export type PlanVisualAnnotation = z.infer<typeof PlanVisualAnnotationSchema>;

/** U2 (round-15 generalization) — one section/clause of a `doc_map` visual: the
 *  non-code sibling of a `file_map` entry. `label` names the location in the
 *  document ("§5 — Burst limits"), `note` describes it, and the optional `risk`
 *  chip concentrates WHERE the danger lives ("§5 — high: undefined burst cap").
 *  This serves the code-only WHERE-locative gap (file_map/relatedPaths have no
 *  non-code analog) — "where in the document the key clause lives / where the
 *  risk concentrates". All-optional except `label` (an unlabeled row in a
 *  structural map is degenerate — nothing to point the reader at). */
export const PlanVisualDocSectionSchema = z.object({
  label: z.string().min(1).describe("Where in the document this is, e.g. '§5 — Burst limits' or 'Terms > 5.2'"),
  note: z.string().optional().describe("What the section/clause says or why it matters"),
  risk: z.enum(["low", "medium", "high"]).optional()
    .describe("Optional risk chip concentrating WHERE the danger lives, e.g. 'high' on '§5 — undefined burst cap'"),
});

export type PlanVisualDocSection = z.infer<typeof PlanVisualDocSectionSchema>;

/**
 * A visual attached to a plan (or spec) — rendered as a first-class,
 * commentable block alongside the explicit steps so the planning phase isn't a
 * wall of prose. One of:
 *   - "diagram"        — Mermaid source (flowchart / erDiagram / sequenceDiagram
 *                        / stateDiagram / classDiagram). The renderer is
 *                        fuzzy-safe: invalid Mermaid shows the source + an
 *                        error, never crashes.
 *   - "file_map"       — structured list of planned create/modify/delete ops.
 *   - "doc_map"        — U2: the non-code sibling of file_map — a structured list
 *                        of a document's sections/clauses, each with an optional
 *                        risk chip. Serves "where in the document the key clause
 *                        lives / where the risk concentrates".
 *   - "prototype"      — self-contained HTML/CSS rendered in a SANDBOXED iframe.
 *   - "annotated_code" — a real code snippet with line-anchored annotations,
 *                        rendered through the per-line-commentable code block so
 *                        the human can comment on the actual lines changing.
 *
 * Payload fields are per-kind and all optional so the structural validator
 * stays lenient; the renderer reads the field matching `kind`.
 */
export const PlanVisualSchema = z.object({
  /** Stable id — comments anchor to it. Keep it across revisions so a comment
   *  thread on a diagram survives the agent redrawing it. */
  id: z.string().describe("Stable id — comments anchor to it; KEEP IT ACROSS REVISIONS so a comment thread on a diagram survives the agent redrawing it"),
  kind: z.enum(["diagram", "file_map", "doc_map", "prototype", "annotated_code"]),
  title: z.string().optional(),
  caption: z.string().optional(),
  source: z.string().optional().describe("kind=diagram: Mermaid source"),
  files: z.array(PlanVisualFileSchema).optional().describe("kind=file_map: the planned file operations"),
  sections: z.array(PlanVisualDocSectionSchema).optional().describe("kind=doc_map: the document's sections/clauses, each with an optional risk chip"),
  html: z.string().optional().describe("kind=prototype: a self-contained HTML document (rendered sandboxed)"),
  code: z.string().optional().describe("kind=annotated_code: the code snippet to render + annotate"),
  filePath: z.string().optional().describe("kind=annotated_code: source path (drives syntax highlighting + the per-line comment anchor)"),
  /** kind="annotated_code": override the language inferred from filePath. */
  language: z.string().optional(),
  /** kind="annotated_code": line number of the snippet's first line (default 1)
   *  so gutter numbers and annotations match the real file. */
  lineStart: z.number().optional(),
  /** kind="annotated_code": line-anchored explanations. */
  annotations: z.array(PlanVisualAnnotationSchema).optional(),
});

/** Skeleton plans — snapshot visuals are keyed by PATH under this prefix
 *  (`skelcode:src/a.ts`), so a line thread survives a revise. Only visuals
 *  with this id prefix may carry `skeleton` metadata. */
export const SKELETON_VISUAL_PREFIX = "skelcode:";

/**
 * Skeleton plans (#606 parity PR 2) — one SKEL[id] fence inside a server-side
 * skeleton snapshot. Lines are absolute (1-based) in the snapshot's code.
 * `todo` = the body still holds SKEL_TODO; `filled` otherwise. "Active" is not
 * stored: the companion derives it live from the claiming step's status.
 */
export const SkeletonFenceViewSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  openLine: z.number(),
  closeLine: z.number(),
  status: z.enum(["todo", "filled"]),
});

export type SkeletonFenceView = z.infer<typeof SkeletonFenceViewSchema>;

/**
 * Skeleton plans — the SERVER-SET metadata on an `annotated_code` visual that
 * present_plan / revise_artifact snapshot from disk (id `skelcode:<path>`).
 * Deliberately NOT part of PlanVisualSchema: agents never author it (the tool
 * input schemas stay unchanged and a supplied value is stripped); it rides only
 * on stored content, through the coercer, to the renderer.
 */
/** #686 P1b — a content-free record of a fenced file's EXTERIOR (the file
 *  minus its fence bodies): SHA-256 of the normalized exterior lines and
 *  their count. Lets drift be detected for files whose code isn't stored. */
export const SkeletonExteriorDigestSchema = z.object({
  sha256: z.string(),
  lines: z.number().int().nonnegative(),
  /** The file's fence ids at snapshot time (ids only), so a later check can
   *  tell stripped markers from a changed exterior. */
  fenceIds: z.array(z.string()).optional(),
});
export type SkeletonExteriorDigest = z.infer<typeof SkeletonExteriorDigestSchema>;

export const SkeletonCodeSnapshotSchema = z.object({
  fences: z.array(SkeletonFenceViewSchema),
  /** An unfenced skeleton file (a file_map "create" entry with no fences). */
  tracked: z.boolean().optional(),
  /** Set when the snapshot cap cut the file short. */
  truncated: z.object({ shownLines: z.number(), totalLines: z.number() }).optional(),
  /** Malformed SKEL markers in this file (fences are then unknown). */
  markerError: z.string().optional(),
  /** Set when the server WITHHELD the file's content (a secret-shaped value
   *  was found on disk). The visual then carries no `code` at all. */
  withheld: z.string().optional(),
  /** When this file's snapshot text last CHANGED (ISO). A re-read that finds
   *  the same text keeps the old stamp, so a line comment made before it is
   *  known to sit on unchanged code. */
  takenAt: z.string().optional(),
  /** LIVE snapshots only: a per-process monotonic read stamp. The store keeps
   *  the newest read, so concurrent progress calls can't regress the view. */
  readAt: z.number().optional(),
  /** #686 P1b — this file's exterior digest at snapshot time. */
  exterior: SkeletonExteriorDigestSchema.optional(),
  /** #686 P1b — fenced files past the snapshot cap (no visual of their own):
   *  path and exterior digest only, never content. No digest = past the
   *  digest budget too (listed so it reads as "not checked"). */
  omitted: z.array(z.object({ path: z.string(), exterior: SkeletonExteriorDigestSchema.optional() })).optional(),
});

export type SkeletonCodeSnapshot = z.infer<typeof SkeletonCodeSnapshotSchema>;

/** A visual as STORED (agent shape + the optional server-set skeleton snapshot). */
export const StoredPlanVisualSchema = PlanVisualSchema.extend({
  skeleton: SkeletonCodeSnapshotSchema.optional(),
});

export type PlanVisual = z.infer<typeof StoredPlanVisualSchema>;

// --- research content ---------------------------------------------------------
// Defined here (not up by FindingSchema) so it can reference PlanVisualSchema
// for the R4 `visuals` field without a use-before-declaration (TDZ) error.

export const ResearchContentSchema = z.object({
  summary: z.string(),
  findings: z.array(FindingSchema),
  openQuestions: z.array(z.string()).optional(),
  /**
   * R4 P-B (#284) — visuals attached to a research readout (an architecture
   * diagram, a "shape of the system" file map). Reuses the EXISTING
   * PlanVisualSchema so the whole render + region-comment stack applies, and
   * renders through the shared <ArtifactVisuals>. Optional for back-compat.
   *
   * The strip fix: before R4 `visuals` existed ONLY on plan/spec/decision, so a
   * research artifact passing visuals had them SILENTLY STRIPPED at schema parse
   * — the diagram vanished between the agent drawing it and the human seeing it.
   * Diagrams are the one comprehension instrument with proven organic engagement,
   * which made that the worst possible field to drop.
   */
  visuals: z.array(PlanVisualSchema).optional(),
});

export type ResearchContent = z.infer<typeof ResearchContentSchema>;

export const PlanContentSchema = z.object({
  steps: z.array(PlanStepSchema),
  /**
   * M1.3 — a rough size signal. A NUMBER ("~N file changes") OR a short STRING
   * ("a handful across the CLI + store") — agents reach for prose here and a
   * number-only field rejected the whole plan (the dogfood friction). Both are
   * accepted; a string is stored and rendered verbatim.
   */
  estimatedChanges: z.union([z.number(), z.string()])
    .describe("Rough size of the change — a number of files (e.g. 3) OR a short phrase (e.g. 'a handful across the CLI + store'). Either works."),
  /** Optional visuals (diagrams / file maps / prototypes) that frame the plan.
   *  Optional for back-compat. */
  visuals: z.array(PlanVisualSchema).optional(),
});

export type PlanContent = z.infer<typeof PlanContentSchema>;

// --- Spec (think together before building) ---

/**
 * A single requirement in a co-authored spec. Kept deliberately lightweight
 * (rationale + acceptance criteria) because the goal is "make the mental
 * model explicit so we can argue about it" — not ceremony.
 *
 * The pairing value: each requirement has a rationale the developer can
 * challenge ("why do we need this?") and acceptance criteria the agent can
 * verify against later ("did we achieve this?"). Both are teaching moments.
 */
export const SpecRequirementSchema = z.object({
  id: z.string().describe("Stable identifier within this spec, e.g. 'REQ-1'"),
  statement: z.string().describe("WHAT the requirement is, in one sentence"),
  rationale: z.string().describe("WHY — the reason this requirement exists"),
  acceptanceCriteria: z
    .array(z.string())
    .describe("Testable conditions that, if true, satisfy this requirement"),
  priority: z.enum(["must", "should", "could"]).optional(),
});

export type SpecRequirement = z.infer<typeof SpecRequirementSchema>;

export const SpecTaskSchema = z.object({
  description: z.string(),
  /** Which requirement ids this task implements — the traceability link. */
  linkedRequirementIds: z.array(z.string()).optional(),
  estimate: z.enum(["xs", "s", "m", "l", "xl"]).optional(),
  /**
   * #507 S1 / #569 — execution tracking for a spec's tasks, the same shape as
   * PlanStep.status: the agent marks tasks via update_plan_progress (stepIndex
   * = task index) and the companion renders the live checklist. Optional for
   * back-compat (absent = execution not tracked).
   */
  status: z.enum(["pending", "in_progress", "done", "skipped"]).optional()
    .describe("Execution status, updated by the agent via update_plan_progress"),
  statusNote: z.string().optional()
    .describe("One-line note shown beside the task (e.g. why it was skipped)"),
});

export type SpecTask = z.infer<typeof SpecTaskSchema>;

/**
 * #571 slice 1 — one edge path or interaction risk the change must handle.
 * The #569 pilot approved a brief's architecture diagram with no comments, and
 * the independent reviewer then found five defects, all on paths the brief
 * never named (a wake/long-poll shape, a scoped early return, worker-controlled
 * text, a mode where the feature is inert, a hidden client hop). Naming them in
 * the brief puts them in front of the one human touch, before any code.
 */
export const SpecEdgePathSchema = z.object({
  /** Stable id (like a requirement's REQ-id): comment threads anchor to it, so
   *  an insert or reorder in a revision can't re-point them. Optional — legacy
   *  entries without one anchor by index. */
  id: z.string().min(1).optional().describe("Stable id within this spec, e.g. 'wake' — threads anchor to it; KEEP IT ACROSS REVISIONS"),
  path: z.string().describe("The state, transition, call path, input or mode, e.g. 'check_feedback long-poll wake'"),
  risk: z.string().describe("What goes wrong on that path if the change misses it"),
  handling: z.string().optional().describe("How the change handles it (or 'open' if undecided)"),
});

export type SpecEdgePath = z.infer<typeof SpecEdgePathSchema>;

export const SpecContentSchema = z.object({
  objective: z.string().describe("One-sentence objective the spec is chasing"),
  context: z.string().optional().describe("Background / constraints / existing system notes"),
  requirements: z.array(SpecRequirementSchema).min(1).describe("The requirements — non-empty; each carries rationale + acceptance criteria"),
  /**
   * Optional design notes — NOT a full design doc, just the chosen shape at
   * a high level. The plan artifact is for implementation; design here lives
   * between "why" and "how" and helps the human sanity-check the approach.
   */
  design: z.string().optional(),
  tasks: z.array(SpecTaskSchema).optional(),
  openQuestions: z.array(z.string()).optional(),
  /** Visuals (diagrams / file maps / prototypes) that frame the spec — same
   *  block as plans. Optional for back-compat. */
  visuals: z.array(PlanVisualSchema).optional(),
  /** #571 slice 1 — edge paths and interaction risks: the states, call paths,
   *  untrusted inputs and inert modes the change must handle. Optional for
   *  back-compat (absent = none declared; old specs render unchanged). */
  edgePaths: z.array(SpecEdgePathSchema).optional()
    .describe("Edge paths & interaction risks: every state/transition, call path (early returns, wake/long-poll, filtered views), input you don't control, and mode where the change is inert"),
});

export type SpecContent = z.infer<typeof SpecContentSchema>;

// --- Reasoning (the "show your work" artifact) ---

/** Suggestion-free concept shape for debrief sections (never stores agent alias suggestions). */
export const DebriefConceptSchema = z.object({
  name: z.string().describe("The concept name (e.g. 'dependency inversion', 'optimistic UI', 'debounce vs throttle')"),
  oneLineExplanation: z
    .string()
    .optional()
    .describe("One-sentence plain-English explanation for a developer who may not know the concept"),
});

/** A named concept the agent is applying — the pairing-learning hook. */
export const ReasoningConceptSchema = DebriefConceptSchema.extend({
  suggestedAliases: z
    .array(z.string())
    .max(12)
    .optional()
    .describe("Optional. Other short names for the same approach (inert until the human explicitly picks one at reject time; an alias asks, never refuses)."),
});

export type ReasoningConcept = z.infer<typeof ReasoningConceptSchema>;

/** How this reasoning step connects to another artifact. */
export const ReasoningRelationSchema = z.object({
  artifactId: z.string(),
  kind: z.enum(["elaborates", "answers", "supersedes"]),
});

export type ReasoningRelation = z.infer<typeof ReasoningRelationSchema>;

export const ReasoningContentSchema = z.object({
  action: z.string().describe("What you're about to do, in plain English"),
  reasoning: z.string().describe("Why this approach"),
  confidence: z.enum(["low", "medium", "high"]).optional(),
  /** Legacy: flat strings. New agents prefer alternativeDetails. */
  alternativesConsidered: z.array(z.string()).optional(),
  /** Rejected alternatives with structured reasons. */
  alternativeDetails: z
    .array(
      z.object({
        title: z.string(),
        reason: z.string(),
      }),
    )
    .optional(),
  /**
   * The named concept the agent is applying. THIS IS THE PAIRING LEVER —
   * when the agent surfaces the concept by name (instead of just applying
   * it silently), the human learns the pattern, not just the fix.
   */
  concept: ReasoningConceptSchema.optional(),
  /** Files / lines that motivated this reasoning step. */
  evidence: z.array(EvidenceInputSchema).optional(),
  /** Back-link to another artifact this reasoning elaborates / answers. */
  relatesTo: ReasoningRelationSchema.optional(),
});

export type ReasoningContent = z.infer<typeof ReasoningContentSchema>;

/**
 * C6b — the ONE DecisionOption shape. It existed twice — DecisionOptionSchema
 * (decision.ts, the wire shape) and DecisionOptionContentSchema (artifact.ts,
 * the stored shape) — held in sync only by cross-referencing comments, and the
 * concept sub-schema had ALREADY drifted (artifact.ts's carried .describe()
 * metadata the wire copy lacked). Both files now alias this. If the wire and
 * stored shapes ever legitimately diverge, extend from this base rather than
 * forking it.
 */
export const DecisionOptionConceptSchema = z.object({
  // Min 1 so a present-but-empty `concept: { name: "" }` is rejected. An
  // empty string is worse than no concept at all — it pollutes the ledger
  // with a row that can never match anything, blocking nothing.
  name: z.string().min(1).describe("The underlying pattern (e.g. 'argon2id for password hashing', 'optimistic UI')"),
  oneLineExplanation: z
    .string()
    .optional()
    .describe("Plain-English so the human learns the pattern, not just the option"),
  suggestedAliases: z
    .array(z.string())
    .max(12)
    .optional()
    .describe("Optional. Other short names for the same approach (inert until the human explicitly picks one at reject time; an alias asks, never refuses)."),
});

export const DecisionOptionBaseSchema = z.object({
  id: z.string().describe("Stable id — discussion threads anchor to it; KEEP IT ACROSS REVISIONS so a comment thread on an option survives a tune"),
  title: z.string(),
  description: z.string(),
  pros: z.array(z.string()),
  cons: z.array(z.string()),
  effort: z.enum(["low", "medium", "high"]),
  risk: z.enum(["low", "medium", "high"]),
  /**
   * M1.4 — is this the option you'd pick? OPTIONAL (absent = false / no
   * recommendation): an agent presenting a genuinely open call shouldn't have
   * to assert a preference on every arm. The UI's "recommended" badge + the
   * default keyboard focus already treat a missing flag as "not recommended".
   */
  recommendation: z.boolean().optional(),
  concept: DecisionOptionConceptSchema.optional(),
  /** DV1 — optional per-option visuals (Mermaid diagram / file map /
   *  annotated code), reusing PlanVisualSchema so the whole render + comment
   *  stack applies. */
  visuals: z.array(PlanVisualSchema).optional(),
});

// --- Changeset (#171 — multi-file review as ONE artifact) ---
//
// The biggest gap vs. competitors: a change spanning files reviewed as a single
// unit, with per-file review state and comments that can anchor across files.
// Coexists with `code_change` (single-file); the agent picks changeset for
// changes spanning 2+ files. Unified-diff only.

/** One line of a unified-diff hunk. `kind` tags it context / addition /
 *  deletion; `oldLine`/`newLine` are the 1-based numbers shown in the gutter
 *  (a `del` line has no newLine, an `add` line has no oldLine, `ctx` has both).
 *  Both optional so a partial hunk still renders. */
export const ChangesetHunkLineSchema = z.object({
  kind: z.enum(["ctx", "add", "del"]),
  content: z.string(),
  oldLine: z.number().int().optional(),
  newLine: z.number().int().optional(),
});
export type ChangesetHunkLine = z.infer<typeof ChangesetHunkLineSchema>;

/** A unified-diff hunk: the `@@ -a,b +c,d @@` header plus its lines. */
export const ChangesetHunkSchema = z.object({
  header: z.string().optional().describe("Unified-diff hunk header, e.g. '@@ -24,9 +24,14 @@ export function requireSession(...)'"),
  lines: z.array(ChangesetHunkLineSchema),
});
export type ChangesetHunk = z.infer<typeof ChangesetHunkSchema>;

/** Per-file add/del tally driving the diffstat bars. Optional (all new fields
 *  optional per repo convention); the renderer derives it from the hunks when
 *  absent. */
export const ChangesetFileStatsSchema = z.object({
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
export type ChangesetFileStats = z.infer<typeof ChangesetFileStatsSchema>;

/** One file in a changeset: its path, how it changed, its unified-diff hunks,
 *  and an optional add/del stat. */
export const ChangesetFileSchema = z.object({
  path: z.string(),
  changeType: z.enum(["modified", "added", "deleted"]),
  hunks: z.array(ChangesetHunkSchema),
  stats: ChangesetFileStatsSchema.optional(),
});
export type ChangesetFile = z.infer<typeof ChangesetFileSchema>;

/** Per-file DISPOSITION, keyed by file path. HUMAN-driven (set via the
 *  changeset-review route, NOT by the agent), stored on the artifact content so
 *  it rides getArtifacts()/check_feedback and the WS full-artifact patch — the
 *  same in-content pattern update_plan_progress uses for step statuses. A
 *  Record (not Map) per the frontend-store convention. Optional; absent = no
 *  file dispositioned yet.
 *
 *  #175 — the disposition is now "reviewed" (looks right) or "needs_changes"
 *  (flag it with a reason — see reviewReasons). `"skipped"` is a LEGACY value:
 *  it is no longer PRODUCED (the "Skip for now" toggle is gone), but is kept in
 *  the enum so pre-#175 on-disk changesets still parse. On read the UI maps a
 *  legacy "skipped" to PENDING (no disposition) — a skipped file was never a
 *  real "yes", so it must be re-reviewed rather than silently unlock approval. */
export const ChangesetReviewStateSchema = z.record(
  z.string(),
  z.enum(["reviewed", "needs_changes", "skipped"]),
);
export type ChangesetReviewState = z.infer<typeof ChangesetReviewStateSchema>;

/** #175 — per-file "needs changes" REASONS, keyed by file path. Set alongside a
 *  `needs_changes` disposition; the send-back action composes these into the
 *  revision feedback the agent reads via check_feedback. Optional (all new
 *  fields optional); a Record per the frontend-store convention. */
export const ChangesetReviewReasonsSchema = z.record(z.string(), z.string());
export type ChangesetReviewReasons = z.infer<typeof ChangesetReviewReasonsSchema>;

/** Q6 (#232) — WHOSE code is under review, and what a verdict MEANS.
 *
 *  Absent (or "local") = the default, and everything that shipped before this
 *  field existed: the agent wrote this change, it is on disk (or about to be),
 *  and approve/send-back is the LANDING gate — the review floor.
 *
 *  "external" = the changeset is SOMEONE ELSE'S code, pulled onto the rich
 *  surface so the human can read it properly (the canonical case: a GitHub PR
 *  they were pinged to review, fed in as per-file diffs from `gh pr diff`).
 *  Nothing here lands on their disk and nothing is theirs to ship, so the
 *  verdict is their REVIEW OPINION and it stays local until they choose to post
 *  it (post_pr_review). Three consequences, each enforced in code rather than
 *  left to prose:
 *    • the debrief gate does NOT count an external changeset as "code was
 *      presented" (debrief-gate.ts) — a session whose output is a posted PR
 *      review owes no walk-through of code the pair never wrote;
 *    • present_changeset skips the rejected-approach BLOCK for it — the agent
 *      is not proposing this code, and refusing to DISPLAY a colleague's PR
 *      because it brushes your stance would be absurd. The stance still bites,
 *      pointed outward: it surfaces as a finding on their PR;
 *    • the UI banners the artifact so "Approve" cannot be misread as "ship it".
 */
export const ChangesetReviewIntentSchema = z.enum(["local", "external"]);
export type ChangesetReviewIntent = z.infer<typeof ChangesetReviewIntentSchema>;

/** Q6 (#232), #343 — provenance for an external changeset: where the diff
 *  came from, so the banner can name the PR and link it, plus the immutable
 *  commit the human actually reviewed. Every field but `kind` remains optional
 *  so pre-#343 session files are readable. Posting APPROVE deliberately applies
 *  the stronger rule: no headSha means no authorization. */
export const ChangesetSourceSchema = z.object({
  kind: z.literal("github-pr").describe("Provenance kind. Today only 'github-pr'."),
  number: z.number().int().positive().optional().describe("PR number, e.g. 123"),
  url: z.string().optional().describe("Full PR URL — the banner links it"),
  headRef: z.string().optional().describe("Source branch, e.g. 'feat/rate-limit'"),
  baseRef: z.string().optional().describe("Target branch, e.g. 'main'"),
  author: z.string().optional().describe("PR author's GitHub login"),
  headSha: z.string().regex(/^[0-9a-fA-F]{40}$/)
    .transform((sha) => sha.toLowerCase())
    .optional()
    .describe("Immutable 40-hex Git commit SHA returned by gh pr view --json headRefOid for the exact diff shown to the human"),
});
export type ChangesetSource = z.infer<typeof ChangesetSourceSchema>;

export const ChangesetContentSchema = z.object({
  summary: z.string().optional(),
  files: z.array(ChangesetFileSchema),
  /** Risk annotations from the agent, per changeset (e.g. "touches auth",
   *  "migration included") — rendered as chips in the summary strip. */
  risks: z.array(z.string()).optional(),
  /** Human per-file disposition (set post-creation via the changeset-review route). */
  reviewState: ChangesetReviewStateSchema.optional(),
  /** #175 — per-file "needs changes" reasons (set post-creation via the
   *  changeset-review route), keyed by file path. */
  reviewReasons: ChangesetReviewReasonsSchema.optional(),
  /** Q6 (#232) — whose code this is. Absent = "local" (the pre-Q6 meaning: the
   *  agent's own change, awaiting the landing gate). See
   *  ChangesetReviewIntentSchema for exactly what "external" changes. */
  reviewIntent: ChangesetReviewIntentSchema.optional()
    .describe("Set to 'external' when this diff is SOMEONE ELSE'S code you are reviewing (a GitHub PR you were pinged on), not a change you are proposing. Omit for your own work. An external changeset's approve/needs-changes is the human's REVIEW VERDICT — it stays local until they say to post it, and it never means 'this code lands'."),
  reviewPageId: z.string().trim().min(1).optional()
    .describe("Artifact ID returned by present_page for this same review of your own code, in this session and under the same presentedBy identity. It links the overview to the diff for review order. Approving the page leaves the diff awaiting its own verdict."),
  /** Q6 (#232) — where an external changeset came from (the PR). */
  source: ChangesetSourceSchema.optional()
    .describe("Provenance of an external changeset — the PR and immutable commit it was pulled from: { kind: 'github-pr', number, url, headRef, baseRef, author, headSha }. Capture headSha from `gh pr view --json headRefOid`; an APPROVE without it is refused rather than guessed from the PR's later head."),
  /**
   * R4 P-B (#284) — a changeset-level visual: "the shape of what this PR
   * touches" — a diagram or file map that frames the whole diff before the
   * reader dives into hunks. Reuses PlanVisualSchema (render + region-comment
   * stack) via the shared <ArtifactVisuals>; rendered above the file rail.
   * Optional; before R4 it was silently stripped at parse (the round-13 class).
   */
  visuals: z.array(PlanVisualSchema).optional(),
});
export type ChangesetContent = z.infer<typeof ChangesetContentSchema>;

// --- Debrief (#190 — the end-of-feature comprehension surface) --------------
//
// The product's thesis — "shared understanding after building a feature, with a
// place to ask questions" — had NO artifact type. Real-usage data (253 artifacts
// over 45 days): per-file code_change cards were skimmed at 44s median while
// decisions/specs got minutes of genuine deliberation, and streamed reasoning
// cards got ZERO engagement. Cadence verdict: decisions stay real-time,
// COMPREHENSION BATCHES. The debrief is the missing batched half — presented
// ONCE at the end of a feature/autonomous run: what changed, why, what the agent
// decided alone, and what needs the human's eyes — with an ask-anything thread.
//
// All fields optional-tolerant per repo convention: only `summary` (the
// narrative — the thesis's core field) anchors the schema; a debrief carrying
// just a summary is valid.

/** One section of the ordered walk of what changed. Body is the narrative;
 *  concepts name the patterns the human learns (the pairing lever, reused from
 *  reasoning); evidence anchors the claim to real code; changesetRef/artifactRefs
 *  link to the underlying artifacts a reviewer can drill into. */
export const DebriefSectionSchema = z.object({
  title: z.string(),
  body: z.string().describe("The narrative for this part of the change, in plain English"),
  /** Named concepts applied here — same shape as reasoning/decision concepts so
   *  the UI reuses ConceptCallout. THE learning lever: name the pattern, not just
   *  the fix. */
  concepts: z.array(DebriefConceptSchema).optional(),
  /** Code evidence for this section (file:line + snippet + explanation), rendered
   *  through the shared Evidence/CommentableCode stack. Accepts a legacy string
   *  reference or a rich Evidence object (EvidenceInputSchema). */
  evidence: z.array(EvidenceInputSchema).optional(),
  /** The changeset artifact id this section walks through (drill-in link). */
  changesetRef: z.string().optional().describe("Artifact id of the changeset this section explains"),
  /** Other underlying artifact ids this section references (drill-in links). */
  artifactRefs: z.array(z.string()).optional(),
});
export type DebriefSection = z.infer<typeof DebriefSectionSchema>;

/** A decision the agent made WITHOUT the human — the accountability section.
 *  `what` was decided, `why`, and the `alternative` considered but not taken. */
export const DebriefDecisionSchema = z.object({
  what: z.string().describe("What you decided on your own"),
  why: z.string().describe("Why you made that call"),
  alternative: z.string().optional().describe("The alternative you considered but did not take"),
});
export type DebriefDecision = z.infer<typeof DebriefDecisionSchema>;

/** One explicit review-priority item — the "look here first" list. Links to the
 *  underlying artifact the reviewer should open. */
export const DebriefReviewItemSchema = z.object({
  what: z.string().describe("What the human should review"),
  why: z.string().describe("Why it warrants their eyes"),
  artifactRef: z.string().optional().describe("Artifact id to open for this item"),
});
export type DebriefReviewItem = z.infer<typeof DebriefReviewItemSchema>;

/** Something left undone and the reason — sets expectations honestly. */
export const DebriefDeferredSchema = z.object({
  what: z.string().describe("What was left undone"),
  why: z.string().describe("Why it was deferred"),
});
export type DebriefDeferred = z.infer<typeof DebriefDeferredSchema>;

export const DebriefContentSchema = z.object({
  /** The narrative — what we built and why. The anchor field. `.min(1)` for the
   *  same "empty is worse than absent" discipline title/context/concept.name use:
   *  an empty-narrative debrief on the flagship comprehension surface is a
   *  degenerate artifact, not a valid one. (The coercer stays lenient and
   *  defaults to "" so a legacy/partial render never crashes.) */
  summary: z.string().min(1),
  /** Ordered walk of what changed. */
  sections: z.array(DebriefSectionSchema).optional(),
  /** Decisions the agent made without the human — the accountability block. */
  decisionsMade: z.array(DebriefDecisionSchema).optional(),
  /** The prioritized review list — "look at these first". */
  needsYourEyes: z.array(DebriefReviewItemSchema).optional(),
  /** What was left undone and why. */
  deferred: z.array(DebriefDeferredSchema).optional(),
  /** Reuses the existing open-question machinery (spec/plan host these the same
   *  way) — questions the agent wants the human to weigh in on, threaded through
   *  the same questionIndex comment lane. */
  openQuestions: z.array(z.string()).optional(),
  /**
   * R4 P-B (#284) — visuals framing the debrief (e.g. "here's the shape of what
   * we built"). Reuses PlanVisualSchema via the shared <ArtifactVisuals> so
   * region-comments work. Optional; before R4 it was silently stripped at parse.
   */
  visuals: z.array(PlanVisualSchema).optional(),
  /**
   * #572 slice B1 — the agent's requirement claims against the debrief's
   * pinned brief (the artifact-level `briefRef`). Agent-reported account,
   * never acceptance. Strict admission policy (requirement-claims.ts); a
   * saved list is read through `readRequirementClaims`, never rewritten.
   * Optional; absent → the stored JSON is byte-identical to before.
   */
  requirementClaims: RequirementClaimsSchema.optional(),
});
export type DebriefContent = z.infer<typeof DebriefContentSchema>;

// --- Explainer (#190 A2 — the narrated evidence walk-through) ----------------
//
// The comprehension half of the thesis has two surfaces. A1 (the debrief) is the
// end-of-run digest of a change YOU just made — it carries problem-framing
// (decisionsMade, needsYourEyes). A2 (the explainer) is the OTHER shape: a
// read-only, ordered walk-through of how something WORKS — code archaeology
// ("how does auth work here?"), onboarding, a spike readout. It deliberately
// drops findings' problem-framing entirely: NO severity, NO significance, NO
// recommendation, NO confidence — it explains, it doesn't flag. Sections are read
// in order, each anchored to real Evidence, and the human can ask anything.
//
// Reuse, not rebuild: the section evidence is the SAME EvidenceInputSchema the
// research/debrief renderers already draw through Evidence + CommentableCode, so
// per-line commenting works with zero new rendering.

/** One section of the ordered walk. `heading` names the part; `body` is the
 *  markdown narration; `evidence` anchors the claim to real code (rendered
 *  through the shared Evidence/CommentableCode stack — accepts a legacy string
 *  reference or a rich Evidence object). Deliberately NO problem-framing fields
 *  (severity/significance/recommendation/confidence) — an explainer explains. */
export const ExplainerSectionSchema = z.object({
  // `.min(1)` — an untitled section in an ordered reading-list is degenerate
  // (the numbered progression needs something to name). Same "empty is worse
  // than absent" discipline the rest of the schemas use; the coercer stays
  // lenient and defaults to "" so a partial render never crashes.
  heading: z.string().min(1).describe("Names this part of the walk-through"),
  body: z.string().describe("Markdown narration for this section, in plain English"),
  /** Code evidence for this section (file:line + snippet + explanation). */
  evidence: z.array(EvidenceInputSchema).optional(),
});
export type ExplainerSection = z.infer<typeof ExplainerSectionSchema>;

export const ExplainerContentSchema = z.object({
  /** The walk-through's title (e.g. "How authentication works here"). `.min(1)` —
   *  part of the required core; also half the echo fingerprint (title + overview). */
  title: z.string().min(1),
  /** The one-paragraph "what you're about to read" — orients the reader before
   *  the walk. `.min(1)` (required core; the other half of the echo fingerprint). */
  overview: z.string().min(1),
  /** The ordered sections, read top-to-bottom as a numbered progression. Required
   *  and non-empty — the walk IS the artifact; an explainer with no sections is
   *  degenerate (and its absence is what the #184 truncation lane keys on). */
  sections: z.array(ExplainerSectionSchema).min(1),
  /** Related artifacts the reader can drill into (rendered via ArtifactRefLink).
   *  Optional per the backcompat convention. */
  relatedArtifactIds: z.array(z.string()).optional(),
  /** Seed questions for the ask-anything thread — rendered as one-click chips
   *  that prefill the composer. Optional per the backcompat convention. */
  suggestedQuestions: z.array(z.string()).optional(),
  /**
   * R4 P-B (#284) — visuals for the walk-through (e.g. a sequence diagram of the
   * request path the explainer narrates). Reuses PlanVisualSchema via the shared
   * <ArtifactVisuals> so region-comments work. Optional; before R4, an explainer
   * passing visuals had them SILENTLY STRIPPED at parse ("draw me the shape" was
   * impossible on the very surface built to transfer the world model). This is
   * the round-13 headline fix.
   */
  visuals: z.array(PlanVisualSchema).optional(),
  /**
   * R4 P-C (#284) — WHAT I'M NOT SURE ABOUT. The orientation artifact could not
   * admit uncertainty, yet "I could not tell whether the CLI door is covered — I
   * didn't read cli/init.ts" is the sentence a PR reviewer needs most. Each entry
   * renders above the fold with a one-click Ask on the existing thread (that CTA
   * is what keeps it out of the graveyard). Optional per the backcompat convention.
   *
   * FALSIFICATION NOTE: the explainer is a currently-zero-organic-use type. P-C
   * only earns its place if P-B (visuals) changes that — next round's dogfood
   * must check whether the explainer gets invoked at all; if still zero, the
   * recommendation is to STOP investing in the type.
   */
  unknowns: z.array(z.string()).optional()
    .describe("Honest gaps: what you could NOT determine and why (e.g. 'I couldn't tell whether the CLI path is covered — I didn't read cli/init.ts'). Renders above the fold with a one-click Ask."),
});
export type ExplainerContent = z.infer<typeof ExplainerContentSchema>;

// --- Page (#680 — the HTML-first review artifact) ----------------------------
//
// An agent-authored HTML page presented for review as its own artifact. The
// companion renders it full-width in the same opaque-origin, no-network
// sandbox PrototypeFrame uses for prototype visuals. It is a reviewable draft
// like research/plan: approve, request changes, or reject with a reason — and a
// reject feeds rejection memory exactly as the structured types do.

/** The page HTML cap, in UTF-8 bytes. Enforced by present_page (and the
 *  revise validator); the renderer refuses anything larger. */
export const PAGE_HTML_MAX_BYTES = 2 * 1024 * 1024;

export const PageContentSchema = z.object({
  /** The page's title (also the artifact title). `.min(1)` — required core. */
  title: z.string().min(1),
  /** One or two sentences on what the page shows and what you want from the
   *  reviewer. Rendered above the frame. Optional. */
  summary: z.string().optional(),
  /** The page itself: self-contained HTML (inline CSS/JS, no network). */
  html: z.string().min(1),
  /** Project-relative path of the file the page was read from, when it came
   *  from `path` rather than inline `html`. Server-set; optional. */
  sourcePath: z.string().optional(),
  /** The named pattern this page proposes, if any — same shape as the
   *  option/code-change concept, so a reject records it on the ledger and the
   *  gate can match it concept-to-concept. Optional. */
  concept: DecisionOptionConceptSchema.optional(),
});
export type PageContent = z.infer<typeof PageContentSchema>;
