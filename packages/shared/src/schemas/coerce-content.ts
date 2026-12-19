import type { Artifact } from "./artifact.js";
import type { DecisionContent, CodeChangeContent } from "./artifact.js";
import type {
  ResearchContent,
  Finding,
  PlanContent,
  PlanStep,
  PlanBranch,
  PlanVisual,
  PlanVisualFile,
  PlanVisualDocSection,
  PlanVisualAnnotation,
  SkeletonCodeSnapshot,
  SkeletonExteriorDigest,
  SkeletonFenceView,
  SpecContent,
  SpecRequirement,
  SpecTask,
  SpecEdgePath,
  ReasoningContent,
  ChangesetContent,
  ChangesetFile,
  ChangesetHunk,
  ChangesetHunkLine,
  ChangesetReviewState,
  ChangesetSource,
  DebriefContent,
  DebriefSection,
  DebriefDecision,
  DebriefReviewItem,
  DebriefDeferred,
  ExplainerContent,
  ExplainerSection,
  PageContent,
} from "./content-types.js";
import { SKELETON_VISUAL_PREFIX } from "./content-types.js";

/**
 * Coercion boundary for artifact `content`.
 *
 * Artifacts arrive from the store as a loosely-typed bag (`Record<string,
 * unknown>`): the agent might ship partial, legacy, or malformed content, and
 * the renderers had been casting it unchecked (`getTypedContent`) and then
 * guarding every field by hand — a crash-by-omission waiting to happen
 * (`steps.map` on a non-array, `objective.split` on undefined, …).
 *
 * These coercers are the single, tested place that turns raw content into a
 * fully-shaped, correctly-typed object: every required field is present, every
 * array IS an array, enums fall back to a neutral default. They NEVER throw and
 * NEVER drop data (valid fields pass through untouched). Renderers call the
 * matching coercer once and then trust the shape, so the per-field guards go
 * away. Defaults are chosen to preserve conditional rendering — `""` is falsy
 * like `undefined`, `[]` has length 0 — so well-formed content renders exactly
 * as before.
 *
 * This is deliberately NOT `parseArtifactContent` (strict Zod safeParse): strict
 * validation would REJECT a partial artifact and hide the very data the agent
 * sent. Coercion shows what it can and fills the gaps.
 */

// --- primitives ---------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const obj = (v: unknown): Record<string, unknown> => (isObj(v) ? v : {});
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);
const num = (v: unknown, d = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const bool = (v: unknown, d = false): boolean => (typeof v === "boolean" ? v : d);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** Array of plain strings only (drops non-string junk). */
const strArr = (v: unknown): string[] => arr(v).filter((x): x is string => typeof x === "string");
/** `undefined` unless it's a non-empty string. */
const optStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
/** Required enum: the value if valid, else the supplied neutral default. */
function oneOf<T extends string>(v: unknown, allowed: readonly T[], d: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : d;
}
/** Optional enum: the value if valid, else `undefined` (no fabrication). */
function optOneOf<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;
}

const LMH = ["low", "medium", "high"] as const;

type CoercedConcept = { name: string; oneLineExplanation?: string; suggestedAliases?: string[] };

/** The shared "named concept" shape (decision option / code_change / reasoning). */
function coerceConcept(v: unknown): CoercedConcept | undefined {
  if (!isObj(v)) return undefined;
  const name = str(v.name);
  if (!name) return undefined; // matches the schema's `.min(1)` — empty concept is no concept
  const oneLineExplanation = optStr(v.oneLineExplanation);
  const suggestedAliases = strArr(v.suggestedAliases).map((s) => s.trim()).filter((s) => s.length > 0).slice(0, 12);
  return {
    name,
    ...(oneLineExplanation ? { oneLineExplanation } : {}),
    ...(suggestedAliases.length > 0 ? { suggestedAliases } : {}),
  };
}

// --- research -----------------------------------------------------------------

function coerceFinding(v: unknown): Finding {
  const f = obj(v);
  const out: Finding = {
    category: str(f.category),
    detail: str(f.detail),
    significance: oneOf(f.significance, LMH, "low"),
  };
  if (typeof f.title === "string") out.title = f.title;
  // evidence is string | (string | Evidence)[]; MIXED arrays are schema-legal
  // (EvidenceInputSchema is a union). D7 review — the old object-only filter
  // silently dropped legacy string elements, violating this file's own
  // never-drop-data contract (and making the exporter's string branch dead).
  if (typeof f.evidence === "string") out.evidence = f.evidence;
  else if (Array.isArray(f.evidence)) {
    out.evidence = f.evidence.filter((x: unknown) => typeof x === "string" || isObj(x)) as Finding["evidence"];
  }
  const severity = optOneOf(f.severity, ["info", "low", "medium", "high", "critical"] as const);
  if (severity) out.severity = severity;
  if (typeof f.impact === "string") out.impact = f.impact;
  if (typeof f.recommendation === "string") out.recommendation = f.recommendation;
  if (Array.isArray(f.relatedFindings)) out.relatedFindings = strArr(f.relatedFindings);
  const confidence = optOneOf(f.confidence, LMH);
  if (confidence) out.confidence = confidence;
  // R1 (#279) — `audience` MUST survive coercion. Every outbound path
  // (buildGitHubReviewPayload, the authorization gate) reads findings through
  // coerceResearchContent, so a field dropped here is a field that silently
  // reverts to postable — i.e. the private-stance leak reopening through the
  // back door. An unrecognized value falls back to undefined === postable,
  // which is the pre-R1 meaning; the WRITE side (Zod at the tool boundary)
  // is what guarantees only the two legal values ever land on disk.
  const audience = optOneOf(f.audience, ["internal", "postable"] as const);
  if (audience) out.audience = audience;
  // R4 P-A (#284) — `concept` MUST survive coercion. ResearchArtifact renders a
  // ledger-aware ConceptBadge from it, and a field dropped here is the feature
  // silently gone (the round-13 class: the badge just never appears). Reuse the
  // shared coerceConcept — empty-name concepts drop to undefined (matches the
  // schema's `.min(1)`), so a coerce round-trip is stable.
  const concept = coerceConcept(f.concept);
  if (concept) out.concept = concept;
  return out;
}

export function coerceResearchContent(raw: unknown): ResearchContent {
  const c = obj(raw);
  const out: ResearchContent = {
    summary: str(c.summary),
    findings: arr(c.findings).map(coerceFinding),
  };
  if (Array.isArray(c.openQuestions)) out.openQuestions = strArr(c.openQuestions);
  // R4 P-B (#284) — visuals must survive schema→store→render. coerceVisual is
  // hoisted (function declaration), so calling it here (before its definition
  // below) is fine.
  if (Array.isArray(c.visuals)) out.visuals = c.visuals.map((v, i) => coerceVisual(v, `visual_${i}`));
  return out;
}

// --- plan ---------------------------------------------------------------------

/** files: string[] OR FileChange[] — keep whichever valid shape is present. */
function coerceFiles(v: unknown): (string | Record<string, unknown>)[] | undefined {
  if (!Array.isArray(v)) return undefined;
  // O3 (#231) — `isObj` is a `v is Record<string, unknown>` type guard, so the
  // filtered array is already `Record<string, unknown>[]` (a valid member of the
  // return union) — no `as any` needed.
  return v.every((x) => typeof x === "string") ? (v as string[]) : v.filter(isObj);
}

function coercePlanStep(v: unknown): PlanStep {
  const s = obj(v);
  const out: PlanStep = {
    description: str(s.description),
    reasoning: str(s.reasoning),
  };
  const files = coerceFiles(s.files);
  // Q6 — was `as any`. The cast is real (coerceFiles keeps loose objects on the
  // never-drop-data contract, so it cannot prove the FileChange branch), but a
  // NAMED cast says exactly what is being asserted and where to look when the
  // schema moves; `any` would also have swallowed a genuine type error here.
  if (files) out.files = files as PlanStep["files"];
  if (Array.isArray(s.motivatedBy)) out.motivatedBy = strArr(s.motivatedBy);
  if (isObj(s.preview)) {
    out.preview = {
      before: str(s.preview.before),
      after: str(s.preview.after),
      filePath: str(s.preview.filePath),
    };
  }
  // D10 (H2) — execution tracking. Without this passthrough the coercer
  // (which builds `out` field-by-field) silently STRIPPED the statuses the
  // agent just wrote, and the live checklist never rendered from coerced
  // content.
  if (s.status === "pending" || s.status === "in_progress" || s.status === "done" || s.status === "skipped") {
    out.status = s.status;
  }
  if (typeof s.statusNote === "string") out.statusNote = s.statusNote;
  // Skeleton plans — same field-by-field trap as `status` above.
  if (typeof s.skelId === "string" && s.skelId) out.skelId = s.skelId;
  // Conditional-branch fields (now first-class in PlanStepSchema).
  if (typeof s.condition === "string") out.condition = s.condition;
  if (Array.isArray(s.branches)) {
    out.branches = s.branches.filter(isObj).map((b) => {
      const branch: PlanBranch = {
        description: str(b.description),
        reasoning: str(b.reasoning),
      };
      const bf = coerceFiles(b.files);
      if (bf) branch.files = bf as PlanBranch["files"];
      return branch;
    });
  }
  return out;
}

export function coercePlanContent(raw: unknown): PlanContent {
  const c = obj(raw);
  const out: PlanContent = {
    steps: arr(c.steps).map(coercePlanStep),
    // M1.3 — estimatedChanges is number|string. Preserve a non-empty string
    // verbatim (agents pass prose here); otherwise coerce to a number.
    estimatedChanges:
      typeof c.estimatedChanges === "string" && c.estimatedChanges.trim()
        ? c.estimatedChanges
        : num(c.estimatedChanges),
  };
  if (Array.isArray(c.visuals)) {
    out.visuals = c.visuals.map((v, i) => coerceVisual(v, `visual_${i}`));
  }
  return out;
}

/** Small non-crypto stable string hash (djb2) → base36. */
function hashStr(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/**
 * F4 — a visual with no `id` used to get a positional fallback (`visual_0`),
 * so inserting/reordering a visual between revisions shifted the ids and the
 * revision diff matched unrelated visuals (everything after the insert read as
 * "changed"). Derive a CONTENT-stable id instead, so the same visual keeps the
 * same id across versions regardless of position. Falls back to the positional
 * id only for an empty visual (nothing to key on).
 */
function visualFallbackId(o: Record<string, unknown>, indexFallback: string): string {
  const kind = typeof o.kind === "string" ? o.kind : "visual";
  // U2 — `sections` (doc_map payload) joins the content-hash parts so a doc_map
  // with ONLY sections still gets a content-stable id (not a positional one).
  const parts = [o.title, o.source, o.html, o.code, o.filePath, o.files, o.sections, o.annotations];
  const hasContent = parts.some(
    (p) => p != null && (typeof p !== "string" || p.length > 0) && (!Array.isArray(p) || p.length > 0),
  );
  return hasContent ? `${kind}_${hashStr(JSON.stringify(parts))}` : indexFallback;
}

/** Coerce a plan visual to a fully-shaped block (id always present so comments
 *  can anchor; kind a valid enum; payload fields kept when the right type). */
function coerceVisual(v: unknown, fallbackId: string): PlanVisual {
  const o = obj(v);
  const out: PlanVisual = {
    id: str(o.id) || visualFallbackId(o, fallbackId),
    kind: oneOf(o.kind, ["diagram", "file_map", "doc_map", "prototype", "annotated_code"] as const, "diagram"),
  };
  if (typeof o.title === "string") out.title = o.title;
  if (typeof o.caption === "string") out.caption = o.caption;
  if (typeof o.source === "string") out.source = o.source;
  if (typeof o.html === "string") out.html = o.html;
  if (Array.isArray(o.files)) {
    out.files = o.files.filter(isObj).map((f): PlanVisualFile => {
      const file: PlanVisualFile = { path: str(f.path) };
      const change = optOneOf(f.change, ["create", "modify", "delete"] as const);
      if (change) file.change = change;
      if (typeof f.note === "string") file.note = f.note;
      return file;
    });
  }
  // U2 — doc_map payload: the document's sections/clauses. Drop empty-label rows
  // (matches the schema's `.min(1)` — a row that points at nothing is degenerate)
  // so a coerce round-trip is stable, and keep a valid risk chip only.
  if (Array.isArray(o.sections)) {
    out.sections = o.sections
      .filter(isObj)
      .map((s): PlanVisualDocSection => {
        const section: PlanVisualDocSection = { label: str(s.label) };
        if (typeof s.note === "string") section.note = s.note;
        const risk = optOneOf(s.risk, LMH);
        if (risk) section.risk = risk;
        return section;
      })
      .filter((s) => s.label.length > 0);
  }
  // annotated_code payload
  if (typeof o.code === "string") out.code = o.code;
  if (typeof o.filePath === "string") out.filePath = o.filePath;
  if (typeof o.language === "string") out.language = o.language;
  if (typeof o.lineStart === "number" && Number.isFinite(o.lineStart)) out.lineStart = o.lineStart;
  if (Array.isArray(o.annotations)) {
    out.annotations = o.annotations
      .filter(isObj)
      .filter((a) => typeof a.line === "number" && Number.isFinite(a.line) && typeof a.note === "string")
      .map((a): PlanVisualAnnotation => {
        const ann: PlanVisualAnnotation = { line: a.line as number, note: a.note as string };
        const kind = optOneOf(a.kind, ["add", "change", "remove", "context"] as const);
        if (kind) ann.kind = kind;
        return ann;
      });
  }
  // Skeleton plans (#606 parity PR 2) — the server-set fence snapshot on an
  // annotated_code visual. Built field by field like everything above, so a
  // malformed value degrades to "no fences" rather than reaching the renderer.
  // Only a server snapshot id may carry it (defence in depth: every tool path
  // strips agent-supplied `skeleton`, and this keeps a stray one off the card).
  if (out.kind === "annotated_code" && (out.id.startsWith(SKELETON_VISUAL_PREFIX) || out.id.startsWith("skelcode-live:")) && isObj(o.skeleton)) {
    out.skeleton = coerceSkeletonSnapshot(o.skeleton);
  }
  return out;
}

function coerceSkeletonSnapshot(o: Record<string, unknown>): SkeletonCodeSnapshot {
  const fences: SkeletonFenceView[] = (Array.isArray(o.fences) ? o.fences : [])
    .filter(isObj)
    .filter((f) => typeof f.id === "string" && f.id.length > 0 && Number.isFinite(f.openLine) && Number.isFinite(f.closeLine))
    .map((f) => {
      const fence: SkeletonFenceView = {
        id: f.id as string,
        openLine: f.openLine as number,
        closeLine: f.closeLine as number,
        status: f.status === "filled" ? "filled" : "todo",
      };
      if (typeof f.title === "string" && f.title) fence.title = f.title;
      return fence;
    });
  const out: SkeletonCodeSnapshot = { fences };
  if (o.tracked === true) out.tracked = true;
  if (isObj(o.truncated) && Number.isFinite(o.truncated.shownLines) && Number.isFinite(o.truncated.totalLines)) {
    out.truncated = { shownLines: o.truncated.shownLines as number, totalLines: o.truncated.totalLines as number };
  }
  if (typeof o.markerError === "string" && o.markerError) out.markerError = o.markerError;
  if (typeof o.withheld === "string" && o.withheld) out.withheld = o.withheld;
  if (typeof o.takenAt === "string" && o.takenAt) out.takenAt = o.takenAt;
  if (typeof o.readAt === "number" && Number.isFinite(o.readAt)) out.readAt = o.readAt;
  const digest = (d: unknown): SkeletonExteriorDigest | null => {
    if (!isObj(d) || typeof d.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(d.sha256)) return null;
    if (typeof d.lines !== "number" || !Number.isInteger(d.lines) || d.lines < 0) return null;
    const out: SkeletonExteriorDigest = { sha256: d.sha256, lines: d.lines };
    if (Array.isArray(d.fenceIds)) out.fenceIds = d.fenceIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    return out;
  };
  const ext = digest(o.exterior);
  if (ext) out.exterior = ext;
  if (Array.isArray(o.omitted)) {
    const omitted = o.omitted
      .filter(isObj)
      .filter((e) => typeof e.path === "string" && e.path.length > 0)
      .map((e) => {
        const d = digest(e.exterior);
        return { path: e.path as string, ...(d ? { exterior: d } : {}) };
      });
    if (omitted.length > 0) out.omitted = omitted;
  }
  return out;
}

// --- spec ---------------------------------------------------------------------

function coerceRequirement(v: unknown): SpecRequirement {
  const r = obj(v);
  const out: SpecRequirement = {
    id: str(r.id),
    statement: str(r.statement),
    rationale: str(r.rationale),
    acceptanceCriteria: strArr(r.acceptanceCriteria),
  };
  const priority = optOneOf(r.priority, ["must", "should", "could"] as const);
  if (priority) out.priority = priority;
  return out;
}

function coerceTask(v: unknown): SpecTask {
  const t = obj(v);
  const out: SpecTask = { description: str(t.description) };
  if (Array.isArray(t.linkedRequirementIds)) out.linkedRequirementIds = strArr(t.linkedRequirementIds);
  const estimate = optOneOf(t.estimate, ["xs", "s", "m", "l", "xl"] as const);
  if (estimate) out.estimate = estimate;
  // #569 — execution tracking, the same passthrough coercePlanStep has: the
  // coercer builds `out` field-by-field, so without this it would strip the
  // statuses update_plan_progress just wrote.
  if (t.status === "pending" || t.status === "in_progress" || t.status === "done" || t.status === "skipped") {
    out.status = t.status;
  }
  if (typeof t.statusNote === "string") out.statusNote = t.statusNote;
  return out;
}

/** #571 — an edge path keeps `path` + `risk` (strings, defaulted) and the
 *  optional `id` / `handling`. Entries are mapped, never filtered: a legacy
 *  (id-less) entry's comment anchors by INDEX, so dropping a junk entry would
 *  re-point every later thread at the wrong row. */
function coerceEdgePath(v: unknown): SpecEdgePath {
  const e = obj(v);
  const out: SpecEdgePath = { path: str(e.path), risk: str(e.risk) };
  if (typeof e.id === "string" && e.id.length > 0) out.id = e.id;
  if (typeof e.handling === "string") out.handling = e.handling;
  return out;
}

/** #571 — the comment grain (`sectionId`) for one spec edge path:
 *  `spec:edge-path:<id>` when the entry has a stable id (survives revisions
 *  that insert or reorder), else `spec:edge-path:<index>` (legacy). */
export function specEdgePathSectionId(edgePath: { id?: unknown }, index: number): string {
  return typeof edgePath.id === "string" && edgePath.id.length > 0
    ? `spec:edge-path:${edgePath.id}`
    : `spec:edge-path:${index}`;
}

/** #571 — resolve an edge-path grain back to its entry: an id match first,
 *  then a legacy index (only onto an id-less entry, so a numeric key can't
 *  capture a row that anchors by id). */
export function findSpecEdgePath<T extends { id?: unknown }>(
  edgePaths: readonly T[] | undefined,
  sectionId: string,
): { edgePath: T; index: number } | undefined {
  if (!Array.isArray(edgePaths) || !sectionId.startsWith("spec:edge-path:")) return undefined;
  const key = sectionId.slice("spec:edge-path:".length);
  const byId = edgePaths.findIndex((e) => e && typeof e === "object" && e.id === key);
  if (byId >= 0) return { edgePath: edgePaths[byId]!, index: byId };
  if (/^\d+$/.test(key)) {
    const i = Number(key);
    const e = edgePaths[i];
    if (e && typeof e === "object" && !(typeof e.id === "string" && e.id.length > 0)) return { edgePath: e, index: i };
  }
  return undefined;
}

export function coerceSpecContent(raw: unknown): SpecContent {
  const c = obj(raw);
  const out: SpecContent = {
    objective: str(c.objective),
    requirements: arr(c.requirements).map(coerceRequirement),
  };
  if (typeof c.context === "string") out.context = c.context;
  if (typeof c.design === "string") out.design = c.design;
  if (Array.isArray(c.tasks)) out.tasks = c.tasks.map(coerceTask);
  if (Array.isArray(c.openQuestions)) out.openQuestions = strArr(c.openQuestions);
  if (Array.isArray(c.visuals)) out.visuals = c.visuals.map((v, i) => coerceVisual(v, `visual_${i}`));
  if (Array.isArray(c.edgePaths)) out.edgePaths = c.edgePaths.map(coerceEdgePath);
  return out;
}

// --- decision -----------------------------------------------------------------

function coerceOption(v: unknown): DecisionContent["options"][number] {
  const o = obj(v);
  const out: DecisionContent["options"][number] = {
    id: str(o.id),
    title: str(o.title),
    description: str(o.description),
    pros: strArr(o.pros),
    cons: strArr(o.cons),
    effort: oneOf(o.effort, LMH, "medium"),
    risk: oneOf(o.risk, LMH, "medium"),
    recommendation: bool(o.recommendation),
  };
  const concept = coerceConcept(o.concept);
  if (concept) out.concept = concept;
  // DV1 — per-option visuals. The option-scoped fallback id (`${id}_visual_${i}`)
  // only kicks in for a CONTENT-LESS visual; coerceVisual content-hashes when
  // there's content, which already distinguishes distinct diagrams. In the
  // present_options flow the write path stamps this same option-scoped id before
  // persistence, so a re-coerce keeps it (no drift); the scoping just guarantees
  // two options that both omit ids + content can't collide on `visual_0`.
  if (Array.isArray(o.visuals)) {
    out.visuals = o.visuals.map((vis, i) => coerceVisual(vis, `${out.id}_visual_${i}`));
  }
  return out;
}

export function coerceDecisionContent(raw: unknown): DecisionContent {
  const c = obj(raw);
  const out: DecisionContent = {
    context: str(c.context),
    options: arr(c.options).map(coerceOption),
    decisionId: str(c.decisionId),
  };
  // M1.1 — keep the short title only when it's a non-empty string; an absent
  // title leaves `out.title` unset so every downstream reader falls back to
  // context byte-identically to pre-M1.
  if (typeof c.title === "string" && c.title.trim()) out.title = c.title.trim();
  const stakes = optOneOf(c.stakes, LMH);
  if (stakes) out.stakes = stakes;
  return out;
}

// --- code_change --------------------------------------------------------------

export function coerceCodeChangeContent(raw: unknown): CodeChangeContent {
  const c = obj(raw);
  const out: CodeChangeContent = {
    filePath: str(c.filePath),
    changeType: oneOf(c.changeType, ["create", "modify", "delete"] as const, "modify"),
    before: str(c.before),
    after: str(c.after),
    reasoning: str(c.reasoning),
  };
  const confidence = optOneOf(c.confidence, LMH);
  if (confidence) out.confidence = confidence;
  const concept = coerceConcept(c.concept);
  if (concept) out.concept = concept;
  return out;
}

// --- reasoning ----------------------------------------------------------------

export function coerceReasoningContent(raw: unknown): ReasoningContent {
  const c = obj(raw);
  const out: ReasoningContent = {
    action: str(c.action),
    reasoning: str(c.reasoning),
  };
  const confidence = optOneOf(c.confidence, LMH);
  if (confidence) out.confidence = confidence;
  if (Array.isArray(c.alternativesConsidered)) out.alternativesConsidered = strArr(c.alternativesConsidered);
  if (Array.isArray(c.alternativeDetails)) {
    out.alternativeDetails = c.alternativeDetails.filter(isObj).map((d) => ({
      title: str(d.title),
      reason: str(d.reason),
    }));
  }
  const concept = coerceConcept(c.concept);
  if (concept) out.concept = concept;
  if (Array.isArray(c.evidence)) out.evidence = c.evidence.filter(isObj) as any;
  if (isObj(c.relatesTo)) {
    const kind = optOneOf(c.relatesTo.kind, ["elaborates", "answers", "supersedes"] as const);
    if (typeof c.relatesTo.artifactId === "string" && kind) {
      out.relatesTo = { artifactId: c.relatesTo.artifactId, kind };
    }
  }
  return out;
}

// --- changeset (#171) ---------------------------------------------------------

function coerceHunkLine(v: unknown): ChangesetHunkLine {
  const l = obj(v);
  const out: ChangesetHunkLine = {
    kind: oneOf(l.kind, ["ctx", "add", "del"] as const, "ctx"),
    content: str(l.content),
  };
  if (typeof l.oldLine === "number" && Number.isFinite(l.oldLine)) out.oldLine = l.oldLine;
  if (typeof l.newLine === "number" && Number.isFinite(l.newLine)) out.newLine = l.newLine;
  return out;
}

function coerceHunk(v: unknown): ChangesetHunk {
  const h = obj(v);
  const out: ChangesetHunk = { lines: arr(h.lines).map(coerceHunkLine) };
  if (typeof h.header === "string") out.header = h.header;
  return out;
}

function coerceChangesetFile(v: unknown): ChangesetFile {
  const f = obj(v);
  const out: ChangesetFile = {
    path: str(f.path),
    changeType: oneOf(f.changeType, ["modified", "added", "deleted"] as const, "modified"),
    hunks: arr(f.hunks).map(coerceHunk),
  };
  if (isObj(f.stats)) {
    out.stats = {
      additions: num((f.stats as Record<string, unknown>).additions),
      deletions: num((f.stats as Record<string, unknown>).deletions),
    };
  }
  return out;
}

/** Keep only known disposition values (drop junk) so the renderer trusts the
 *  map. #175 — "needs_changes" joins "reviewed"; legacy "skipped" is still
 *  tolerated on read (the renderer maps it to pending). */
function coerceReviewState(v: unknown): ChangesetReviewState | undefined {
  if (!isObj(v)) return undefined;
  const out: ChangesetReviewState = {};
  for (const [k, val] of Object.entries(v)) {
    if (val === "reviewed" || val === "needs_changes" || val === "skipped") out[k] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** #175 — keep only string reasons keyed by string path. */
function coerceReviewReasons(v: unknown): Record<string, string> | undefined {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === "string" && val.length > 0) out[k] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Q6 (#232) — the external changeset's provenance. Only `kind: "github-pr"`
 *  is recognized (the one shape the schema declares); everything else is
 *  optional and kept only when the right primitive type. A source object with
 *  an unknown kind yields undefined rather than a half-shaped record — the
 *  banner would have nothing true to say about it. */
function coerceChangesetSource(v: unknown): ChangesetSource | undefined {
  if (!isObj(v)) return undefined;
  if (v.kind !== "github-pr") return undefined;
  const out: ChangesetSource = { kind: "github-pr" };
  if (typeof v.number === "number" && Number.isInteger(v.number) && v.number > 0) out.number = v.number;
  if (typeof v.url === "string" && v.url.length > 0) out.url = v.url;
  if (typeof v.headRef === "string" && v.headRef.length > 0) out.headRef = v.headRef;
  if (typeof v.baseRef === "string" && v.baseRef.length > 0) out.baseRef = v.baseRef;
  if (typeof v.author === "string" && v.author.length > 0) out.author = v.author;
  // #343 — canonicalize a valid immutable commit id, but never trim, pad,
  // resolve, or replace a malformed/missing value. Legacy files remain
  // readable; the outbound APPROVE gate decides that unknown provenance cannot
  // authorize a review.
  if (typeof v.headSha === "string" && /^[0-9a-fA-F]{40}$/.test(v.headSha)) {
    out.headSha = v.headSha.toLowerCase();
  }
  return out;
}

export function coerceChangesetContent(raw: unknown): ChangesetContent {
  const c = obj(raw);
  const out: ChangesetContent = {
    files: arr(c.files).map(coerceChangesetFile),
  };
  if (typeof c.summary === "string") out.summary = c.summary;
  if (Array.isArray(c.risks)) out.risks = strArr(c.risks);
  const reviewState = coerceReviewState(c.reviewState);
  if (reviewState) out.reviewState = reviewState;
  const reviewReasons = coerceReviewReasons(c.reviewReasons);
  if (reviewReasons) out.reviewReasons = reviewReasons;
  // Q6 (#232) — reviewIntent/source are ADDITIVE: a changeset written before
  // they existed carries neither key, and this coercer must leave it
  // byte-identical (pinned by the back-compat test). "local" is never
  // materialized on read either — absent already MEANS local, and writing it
  // in would change the on-disk shape of every legacy artifact that round-trips.
  if (c.reviewIntent === "local" || c.reviewIntent === "external") out.reviewIntent = c.reviewIntent;
  if (out.reviewIntent !== "external" && typeof c.reviewPageId === "string" && c.reviewPageId.trim()) {
    out.reviewPageId = c.reviewPageId.trim();
  }
  const source = coerceChangesetSource(c.source);
  if (source) out.source = source;
  // R4 P-B (#284) — changeset-level visuals ("the shape of what this PR
  // touches"); preserve them through the coercer or the diagram is silently gone.
  if (Array.isArray(c.visuals)) out.visuals = c.visuals.map((v, i) => coerceVisual(v, `visual_${i}`));
  return out;
}

// --- debrief (#190) -----------------------------------------------------------

type DebriefConcept = { name: string; oneLineExplanation?: string };

/** Concepts array → fully-shaped, empty-concept-dropping list (matches the
 *  schema's `.min(1)` name rule, keeping debrief sections suggestion-free). */
function coerceConcepts(v: unknown): DebriefConcept[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v
    .map((item) => {
      const c = coerceConcept(item);
      if (!c) return undefined;
      return c.oneLineExplanation ? { name: c.name, oneLineExplanation: c.oneLineExplanation } : { name: c.name };
    })
    .filter((c): c is DebriefConcept => !!c);
}

/** Evidence array → keep strings AND objects (EvidenceInputSchema is a union;
 *  never-drop-data contract — mirror coerceFinding's evidence handling). */
function coerceEvidenceInputs(v: unknown): unknown[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x) => typeof x === "string" || isObj(x));
}

function coerceDebriefSection(v: unknown): DebriefSection {
  const s = obj(v);
  const out: DebriefSection = {
    title: str(s.title),
    body: str(s.body),
  };
  const concepts = coerceConcepts(s.concepts);
  if (concepts && concepts.length > 0) out.concepts = concepts;
  const evidence = coerceEvidenceInputs(s.evidence);
  if (evidence && evidence.length > 0) out.evidence = evidence as DebriefSection["evidence"];
  if (typeof s.changesetRef === "string") out.changesetRef = s.changesetRef;
  if (Array.isArray(s.artifactRefs)) out.artifactRefs = strArr(s.artifactRefs);
  return out;
}

function coerceDebriefDecision(v: unknown): DebriefDecision {
  const d = obj(v);
  const out: DebriefDecision = { what: str(d.what), why: str(d.why) };
  if (typeof d.alternative === "string") out.alternative = d.alternative;
  return out;
}

function coerceDebriefReviewItem(v: unknown): DebriefReviewItem {
  const r = obj(v);
  const out: DebriefReviewItem = { what: str(r.what), why: str(r.why) };
  if (typeof r.artifactRef === "string") out.artifactRef = r.artifactRef;
  return out;
}

function coerceDebriefDeferred(v: unknown): DebriefDeferred {
  const d = obj(v);
  return { what: str(d.what), why: str(d.why) };
}

export function coerceDebriefContent(raw: unknown): DebriefContent {
  const c = obj(raw);
  const out: DebriefContent = { summary: str(c.summary) };
  if (Array.isArray(c.sections)) out.sections = c.sections.map(coerceDebriefSection);
  if (Array.isArray(c.decisionsMade)) out.decisionsMade = c.decisionsMade.map(coerceDebriefDecision);
  if (Array.isArray(c.needsYourEyes)) out.needsYourEyes = c.needsYourEyes.map(coerceDebriefReviewItem);
  if (Array.isArray(c.deferred)) out.deferred = c.deferred.map(coerceDebriefDeferred);
  if (Array.isArray(c.openQuestions)) out.openQuestions = strArr(c.openQuestions);
  // R4 P-B (#284) — visuals framing the debrief; preserve through the coercer.
  if (Array.isArray(c.visuals)) out.visuals = c.visuals.map((v, i) => coerceVisual(v, `visual_${i}`));
  return out;
}

// --- explainer (#190 A2) ------------------------------------------------------

function coerceExplainerSection(v: unknown): ExplainerSection {
  const s = obj(v);
  const out: ExplainerSection = {
    heading: str(s.heading),
    body: str(s.body),
  };
  // Same never-drop-data contract as coerceDebriefSection's evidence: keep
  // strings AND objects (EvidenceInputSchema is a union).
  const evidence = coerceEvidenceInputs(s.evidence);
  if (evidence && evidence.length > 0) out.evidence = evidence as ExplainerSection["evidence"];
  return out;
}

export function coerceExplainerContent(raw: unknown): ExplainerContent {
  const c = obj(raw);
  const out: ExplainerContent = {
    // Defaults to "" (lenient) even though the strict schema requires .min(1) —
    // a partial/legacy explainer must still render, never crash.
    title: str(c.title),
    overview: str(c.overview),
    sections: arr(c.sections).map(coerceExplainerSection),
  };
  if (Array.isArray(c.relatedArtifactIds)) out.relatedArtifactIds = strArr(c.relatedArtifactIds);
  if (Array.isArray(c.suggestedQuestions)) out.suggestedQuestions = strArr(c.suggestedQuestions);
  // R4 P-B (#284) — the explainer's visuals (the round-13 headline: "draw me the
  // shape" was impossible because these were stripped). Preserve them.
  if (Array.isArray(c.visuals)) out.visuals = c.visuals.map((v, i) => coerceVisual(v, `visual_${i}`));
  // R4 P-C (#284) — the honest-gaps list. Strings only (strArr drops junk).
  if (Array.isArray(c.unknowns)) out.unknowns = strArr(c.unknowns);
  return out;
}

// --- page (#680) -------------------------------------------------------------

export function coercePageContent(raw: unknown): PageContent {
  const c = obj(raw);
  // Lenient like the other coercers: a partial page still renders (an empty
  // `html` shows the frame's "nothing to render" state), never crashes.
  const out: PageContent = { title: str(c.title), html: str(c.html) };
  if (typeof c.summary === "string" && c.summary.trim()) out.summary = c.summary;
  if (typeof c.sourcePath === "string" && c.sourcePath.trim()) out.sourcePath = c.sourcePath;
  const concept = coerceConcept(c.concept);
  if (concept && concept.name.trim()) {
    out.concept = concept;
  }
  return out;
}

// --- dispatcher ---------------------------------------------------------------

/** Coerce by artifact type. Returns null for types with no structured content
 *  (or an unknown type) so the caller can skip coercion. */
export function coerceArtifactContent(
  artifact: Pick<Artifact, "type" | "content">,
):
  | ResearchContent
  | PlanContent
  | SpecContent
  | DecisionContent
  | CodeChangeContent
  | ReasoningContent
  | ChangesetContent
  | DebriefContent
  | ExplainerContent
  | PageContent
  | null {
  switch (artifact.type) {
    case "research": return coerceResearchContent(artifact.content);
    case "plan": return coercePlanContent(artifact.content);
    case "spec": return coerceSpecContent(artifact.content);
    case "decision": return coerceDecisionContent(artifact.content);
    case "code_change": return coerceCodeChangeContent(artifact.content);
    case "reasoning": return coerceReasoningContent(artifact.content);
    case "changeset": return coerceChangesetContent(artifact.content);
    case "debrief": return coerceDebriefContent(artifact.content);
    case "explainer": return coerceExplainerContent(artifact.content);
    case "page": return coercePageContent(artifact.content);
    default: return null;
  }
}
