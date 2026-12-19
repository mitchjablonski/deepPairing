import fs from "node:fs";
import path from "node:path";
import type { RejectedApproach } from "../store/store-interface.js";
import type { ProjectPreferencesStoreView } from "../store/file-store.js";
import {
  discoverStanceSeedCandidates,
  readSeedFile,
  SeedFileTooLargeError,
  STANCE_SEED_MAX_BYTES,
  STANCE_SEED_MAX_CANDIDATES,
  type StanceSeedDryRunResult,
} from "../store/stance-seed.js";
import { resolveStanceProjectRoot } from "./stance-add.js";
import { safeText } from "./stance-allow.js";

export interface StanceSeedIo {
  projectRoot: string;
  env: NodeJS.ProcessEnv;
  write: (text: string) => void;
  writeErr: (text: string) => void;
  openStore?: (projectRoot: string) => Promise<SeedPreferences>;
  homeDir?: string;
}

type SeedPreferences = Pick<ProjectPreferencesStoreView, "getSessionMemory"> & { dispose?: () => void };

const SEED_USAGE =
  "  Usage: stance seed [<path>...] --dry-run [--json]\n" +
  "  Extracts candidate stances from CLAUDE.md, AGENTS.md, and accepted ADRs without modifying any files.\n" +
  "  Notes: one-word names (e.g. \"Never use Redis\") are skipped; plain-prose passwords without a key/value shape may still show in the preview.\n";

type LoadExistingStancesResult =
  | { ok: true; stances: readonly RejectedApproach[] }
  | { ok: false; reason: "too_large" | "unsafe" };

async function loadExistingStancesReadOnly(
  projectRoot: string,
  io: StanceSeedIo,
): Promise<LoadExistingStancesResult> {
  // Never create .deeppairing/ or touch malformed preferences on dry-run (Amendment 1).
  const root = resolveStanceProjectRoot(projectRoot, io.env, io.homeDir);
  if (!root || !io.openStore) return { ok: true, stances: [] };
  const prefsPath = path.join(root, ".deeppairing", "preferences.json");
  if (!fs.existsSync(prefsPath)) return { ok: true, stances: [] };
  let store: SeedPreferences | undefined;
  try {
    const text = readSeedFile(root, prefsPath);
    let preferencesSnapshot: unknown;
    try {
      preferencesSnapshot = JSON.parse(text);
    } catch {
      io.writeErr("Could not parse preferences.json. Existing stances were not checked.\n");
      preferencesSnapshot = {};
    }
    store = await io.openStore(root);
    const { rejectedApproaches } = store.getSessionMemory({ readOnly: true, preferencesSnapshot });
    return { ok: true, stances: rejectedApproaches };
  } catch (err) {
    return { ok: false, reason: err instanceof SeedFileTooLargeError ? "too_large" : "unsafe" };
  } finally {
    store?.dispose?.();
  }
}

/** Format dry-run candidates cleanly with injective terminal-control escaping. */
export function formatStanceSeedDryRun(result: StanceSeedDryRunResult): string {
  const lines: string[] = [];
  if (result.filesScanned.length === 0) {
    lines.push("  No guidance files or ADRs found under project root (checked CLAUDE.md, CLAUDE.local.md, .claude/CLAUDE.md, AGENTS.md, docs/adr, docs/decisions, doc/adr).\n");
    return lines.join("");
  }

  lines.push(
    `  Scanned ${result.filesScanned.length} file(s); extracted ${result.candidates.length} candidate(s)` +
      (result.truncatedByCapCount > 0 ? ` (capped at ${STANCE_SEED_MAX_CANDIDATES}, ${result.truncatedByCapCount} more omitted)` : "") +
      ".\n",
  );

  for (let i = 0; i < result.candidates.length; i++) {
    const c = result.candidates[i]!;
    lines.push(
      `\n  [${i + 1}] ${safeText(c.relPath)}:${c.line} (${c.sourceType})\n` +
        `      source: ${safeText(c.excerpt)}\n` +
        `      what:   ${safeText(c.what)}\n` +
        `      why:    ${safeText(c.reasonWithAttribution)}\n`,
    );
  }

  const notes: string[] = [];
  if (result.skippedExistingCount > 0) notes.push(`${result.skippedExistingCount} already covered`);
  if (result.skippedSuppressedCount > 0) notes.push(`${result.skippedSuppressedCount} suppressed`);
  if (result.omittedUnsafeCount > 0) {
    const adrNote = result.omittedUnsafeAdrCount > 0 ? ` (${result.omittedUnsafeAdrCount} ADR(s) skipped)` : "";
    notes.push(`${result.omittedUnsafeCount} omitted by safety filter${adrNote}`);
  }
  if (notes.length > 0) {
    lines.push(`\n  Filtered: ${notes.join(", ")}.\n`);
  }
  return lines.join("");
}

/**
 * #620 Phase 1 — `deeppairing stance seed [<path>...] --dry-run [--json]`.
 * Read-only in slice 1: extracts deterministic stance candidates for precision measurement
 * before the interactive human walk ships.
 */
export async function runStanceSeedCommand(args: readonly string[], io: StanceSeedIo): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.write(SEED_USAGE);
    return 0;
  }

  let dryRun = false;
  let json = false;
  const explicitPaths: string[] = [];
  for (const arg of args) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      io.writeErr(`  ✗ Unknown flag for stance seed.\n${SEED_USAGE}`);
      return 1;
    } else {
      explicitPaths.push(arg);
    }
  }

  if (!dryRun) {
    io.writeErr(
      "  ✗ Interactive `stance seed` walk is held until the `--dry-run` precision gate passes. Re-run with `--dry-run`.\n",
    );
    return 1;
  }

  const existingResult = await loadExistingStancesReadOnly(io.projectRoot, io);
  if (!existingResult.ok) {
    if (existingResult.reason === "too_large") {
      io.writeErr(
        `  ✗ preferences.json is too large for preview (exceeds the ${Math.round(STANCE_SEED_MAX_BYTES / 1024)} KB limit). Preview stopped.\n`,
      );
    } else {
      io.writeErr("  ✗ Cannot safely read preferences.json. Preview stopped.\n");
    }
    return 1;
  }
  const result = discoverStanceSeedCandidates(io.projectRoot, {
    ...(explicitPaths.length > 0 ? { explicitPaths } : {}),
    existingStances: existingResult.stances,
  });

  if (json) {
    io.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  io.write(formatStanceSeedDryRun(result));
  return 0;
}
