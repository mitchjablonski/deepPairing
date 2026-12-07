#!/usr/bin/env node
// #681 — the bare `deeppairing` npm name. It owns no code: it loads the CLI
// that @deeppairing/mcp-server ships as its `deeppairing` bin, in this same
// process, so argv, stdin, signals and exit codes behave exactly as if that
// bin had been run directly. The version is pinned exactly at publish
// (`workspace:*` → the release version), so the two never drift.
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
// The package's `main` is dist/standalone.js; the CLI is dist/cli/init.js
// (its `bin.deeppairing`). Resolving `main` avoids depending on an `exports` map.
const cli = path.join(path.dirname(require.resolve("@deeppairing/mcp-server")), "cli", "init.js");
await import(pathToFileURL(cli).href);
