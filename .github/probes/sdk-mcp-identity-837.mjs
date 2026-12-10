import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const slots = ["a", "b"];

if (process.argv[2] === "observe") {
  observe(process.argv[3], process.argv[4]);
} else {
  await probe();
}

function observe(dir, slot) {
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;

    let result;
    if (request.method === "initialize") {
      const id = process.env.CLAUDE_CODE_SESSION_ID;
      const present = typeof id === "string" && id.length > 0;
      const salt = readFileSync(join(dir, "salt"));
      const report = join(dir, slot + ".json");
      const temporary = report + "." + process.pid;
      writeFileSync(temporary, JSON.stringify({
        present,
        digest: present ? createHmac("sha256", salt).update(id).digest("hex") : null,
        expectedCwd: realpathSync(process.cwd()) === realpathSync(join(dir, "project")),
        pid: process.pid,
      }), { flag: "wx", mode: 0o600 });
      renameSync(temporary, report);
      result = {
        protocolVersion: request.params.protocolVersion,
        serverInfo: { name: "session-observer", version: "1.0.0" },
        capabilities: { tools: {} },
      };
    } else if (request.method === "tools/list") {
      result = { tools: [] };
    } else if (request.method === "ping") {
      result = {};
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }),
    }) + "\n");
  });
}

async function probe() {
  const dir = process.cwd();
  const project = join(dir, "project");
  const claudeConfig = join(dir, "claude-config");
  mkdirSync(project, { mode: 0o700 });
  mkdirSync(claudeConfig, { mode: 0o700 });
  writeFileSync(join(dir, "salt"), randomBytes(32), { mode: 0o600 });

  const sdkDir = join(dir, "node_modules", "@anthropic-ai");
  const sdk = JSON.parse(readFileSync(join(sdkDir, "claude-agent-sdk", "package.json"), "utf8"));
  if (sdk.version !== "0.3.337") throw new Error("Unexpected Agent SDK version");
  console.log("Node " + process.version + " · Agent SDK " + sdk.version);

  const native = join(sdkDir, "claude-agent-sdk-linux-" + process.arch, "claude");
  let cliVersion = "unavailable";
  if (existsSync(native)) {
    try {
      const version = execFileSync(native, ["--version"], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] });
      cliVersion = version.match(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] ?? "unavailable";
    } catch {
      // Startup can still resolve the bundled executable.
    }
  }
  console.log("Bundled Claude Code version: " + cliVersion);

  // No user prompt is ever sent. Reject any unexpected request to the model base.
  let modelRequests = 0;
  const trap = createServer((_request, response) => {
    modelRequests += 1;
    response.writeHead(503).end();
  });
  await new Promise((resolve, reject) => {
    trap.once("error", reject);
    trap.listen(0, "127.0.0.1", resolve);
  });
  const env = {
    ...process.env,
    ANTHROPIC_BASE_URL: "http://127.0.0.1:" + trap.address().port,
    CLAUDE_CONFIG_DIR: claudeConfig,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    MCP_CONNECTION_NONBLOCKING: "0",
  };
  const handles = [];
  let startupResults;
  let records;
  try {
    const { startup } = await import("@anthropic-ai/claude-agent-sdk");
    startupResults = await Promise.allSettled(slots.map(async (slot) => {
      const handle = await startup({
        initializeTimeoutMs: 15_000,
        options: {
          cwd: project,
          env,
          strictMcpConfig: true,
          settingSources: [],
          persistSession: false,
          mcpServers: {
            observer: { type: "stdio", command: process.execPath, args: [script, "observe", dir, slot] },
          },
        },
      });
      handles.push(handle);
    }));
    const paths = slots.map((slot) => join(dir, slot + ".json"));
    for (let i = 0; i < 20 && !paths.every(existsSync); i += 1) await sleep(100);
    records = paths.map((path) => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);
  } finally {
    for (const handle of handles) handle.close();
    trap.close();
    trap.closeAllConnections();
  }

  const observed = records.map(Boolean);
  const nativePresent = records.map((record) => record?.present ?? null);
  const initialized = startupResults.map((result) => result.status === "fulfilled");
  let reason = null;
  if (modelRequests > 0) reason = "model-request-attempted";
  else if (!initialized.every(Boolean)) reason = "sdk-startup-not-complete";
  else if (!observed.every(Boolean)) reason = "mcp-initialize-not-observed";
  else if (!records.every((record) => record.expectedCwd) || records[0].pid === records[1].pid) {
    reason = "child-scope-unverified";
  }
  console.log(JSON.stringify({
    classification: reason === null ? "observed" : "inconclusive",
    reason,
    initialized,
    observed,
    nativePresent,
    nativeEqual: reason === null && nativePresent.every(Boolean) ? records[0].digest === records[1].digest : null,
    modelRequestAttempted: modelRequests > 0,
  }));
  if (modelRequests > 0) process.exitCode = 1;
}
