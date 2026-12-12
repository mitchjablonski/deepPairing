// #871 — one "daemon start" for the concurrency test: a separate process that
// runs the real policy against the real file-backed store in a shared temp dir
// and reports a successful launch, like the daemon does. It waits for a "go"
// message so every worker decides at the same moment.
import { createFileAutoOpenStateStore, decideAutoOpen, recordAutoOpenResult } from "../../auto-open.js";

const [stateDir, projectHash, offsetMs] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4] ?? "0")];
process.on("message", () => {
  const store = createFileAutoOpenStateStore(stateDir);
  const decision = decideAutoOpen({
    env: { DEEPPAIRING_AUTO_OPEN: "first" },
    projectHash,
    projectRoot: `/fake/${projectHash}`,
    store,
    now: () => Date.now() + offsetMs,
  });
  if (decision.open) recordAutoOpenResult({ store, projectHash, decision, outcome: "opened" });
  process.send?.({ type: "decided", decision }, () => process.exit(0));
});
process.send?.({ type: "ready" });
