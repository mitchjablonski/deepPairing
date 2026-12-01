import path from "node:path";
import { defineConfig } from "vitest/config";

// `vscode` exists only inside the extension host. Tests that drive the
// provider resolve it to a small in-memory fake (test/fakes/vscode.ts).
export default defineConfig({
  resolve: {
    alias: { vscode: path.resolve(__dirname, "test/fakes/vscode.ts") },
  },
});
