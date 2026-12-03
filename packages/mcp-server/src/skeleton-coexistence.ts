import fs from "node:fs";
import path from "node:path";
import { resolveProjectRoot } from "./project-root.js";

const MAX_ANCESTORS = 128;
const MAX_STATE_BYTES = 64 * 1024;
const UNKNOWN = "\nSkeleton-skills coexistence: unable to determine applicable fill state safely. Check skeleton-skills state before edits. Its requirements still apply if a fill is active.";
const FILL = "\nSkeleton-skills coexistence: an existing fill remains applicable to edits, including between steps. Use skeleton-skills reshape for structural changes. When both tools have active fences, honor both sets of edit constraints and follow each approval workflow.";

/** Advisory only. The hook's enrollment inspects every ancestor: an enclosing
 * fill outranks nested scaffold/done state, even with activeStep: null.
 * Inspect only the workspace's ancestor chain, never a worktree's main checkout
 * or paths supplied by state. Bound traversal and reads; serialize no fields.
 */
export function skeletonCoexistenceNote(workspace?: string): string {
  try {
    if (workspace === undefined) {
      const root = resolveProjectRoot();
      workspace = root.worktree?.workspaceRoot ?? root.projectRoot;
    }
    const ancestors: string[] = [];
    // A workspace can be opened through a symlink or junction. Inspect its
    // actual ancestors while keeping linked skeleton state out of scope.
    for (let dir = fs.realpathSync.native(workspace); ; dir = path.dirname(dir)) {
      if (ancestors.length === MAX_ANCESTORS) return UNKNOWN;
      ancestors.push(dir);
      if (path.dirname(dir) === dir) break;
    }
    // Check components from the filesystem root before reading through them.
    for (const dir of [...ancestors].reverse()) {
      const entry = fs.lstatSync(dir);
      if (entry.isSymbolicLink() || !entry.isDirectory()) return UNKNOWN;
    }
    let filling = false;
    let uncertain = false;
    for (const dir of ancestors) {
      try {
        const stateDir = path.join(dir, ".skeleton");
        const store = fs.lstatSync(stateDir, { throwIfNoEntry: false });
        if (!store) continue;
        if (store.isSymbolicLink() || !store.isDirectory()) { uncertain = true; continue; }
        const file = path.join(stateDir, "state.json");
        const expected = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!expected) continue;
        if (!expected.isFile() || expected.isSymbolicLink() || expected.size > MAX_STATE_BYTES) { uncertain = true; continue; }
        const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        try {
          const opened = fs.fstatSync(fd);
          if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size > MAX_STATE_BYTES) {
            uncertain = true;
            continue;
          }
          const buffer = Buffer.alloc(MAX_STATE_BYTES + 1);
          let length = 0;
          while (length < buffer.length) {
            const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
            if (!count) break;
            length += count;
          }
          if (length > MAX_STATE_BYTES) { uncertain = true; continue; }
          const state: unknown = JSON.parse(buffer.subarray(0, length).toString("utf8"));
          if (!state || typeof state !== "object" || Array.isArray(state) || !("phase" in state) ||
            typeof state.phase !== "string" || !["scaffold", "fill", "done"].includes(state.phase)) { uncertain = true; continue; }
          if (state.phase === "fill") filling = true;
        } finally { fs.closeSync(fd); }
      } catch { uncertain = true; }
    }
    return `${filling ? FILL : ""}${uncertain ? UNKNOWN : ""}`;
  } catch { return UNKNOWN; }
}
