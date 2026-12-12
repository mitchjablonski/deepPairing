import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectHashOf } from "../../project-root.js";
import { writeJsonAtomic } from "../../store/atomic-write.js";

export interface OperatorCapability {
  port: number;
  secret: string;
}

export const OPERATOR_SECRET = /^[a-f0-9]{64}$/;

export function isLocalPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535;
}

/** The initial terminal integration can verify Unix permission bits on Linux.
 * Native Windows requires an ACL-aware implementation before it can issue. */
function capabilityPath(projectRoot: string, instanceId: string, create: boolean): string {
  if (!/^[a-f0-9]{24}$/.test(instanceId)) throw new Error("Invalid daemon instance");
  const uid = process.getuid?.();
  if (process.platform !== "linux" || uid === undefined) throw new Error("Unsupported private storage");
  const home = path.resolve(os.homedir());
  const root = path.parse(home).root;
  for (let dir = home; ; dir = path.dirname(dir)) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) || (stat.mode & 0o022) !== 0) {
      throw new Error("Unsafe home directory");
    }
    if (dir === root) break;
  }

  const data = path.join(home, ".deeppairing");
  const operator = path.join(data, "remote-operator");
  for (const dir of [data, operator]) {
    if (create) {
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const stat = fs.lstatSync(dir);
    const unsafeBits = dir === operator ? 0o077 : 0o022;
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & unsafeBits) !== 0) {
      throw new Error("Unsafe operator directory");
    }
  }
  return path.join(operator, `${projectHashOf(projectRoot)}-${instanceId}.json`);
}

export function publishOperatorCapability(projectRoot: string, instanceId: string, capability: OperatorCapability): void {
  const file = capabilityPath(projectRoot, instanceId, true);
  writeJsonAtomic(file, capability, 0, { mode: 0o600 });
  if (readOperatorCapability(projectRoot, instanceId)?.secret !== capability.secret) {
    try { fs.unlinkSync(file); } catch { /* best-effort */ }
    // Issuance remains disabled if the filesystem did not preserve privacy.
    throw new Error("Could not verify private operator storage");
  }
}

export function readOperatorCapability(projectRoot: string, instanceId: string): OperatorCapability | undefined {
  try {
    const file = capabilityPath(projectRoot, instanceId, false);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
          stat.nlink !== 1 || stat.size > 256) return;
      const bytes = Buffer.alloc(257);
      const length = fs.readSync(fd, bytes, 0, bytes.length, null);
      if (length > 256) return;
      const record = JSON.parse(bytes.toString("utf8", 0, length)) as Partial<OperatorCapability>;
      if (isLocalPort(record?.port) && typeof record?.secret === "string" && OPERATOR_SECRET.test(record.secret)) {
        return { port: record.port, secret: record.secret };
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return;
  }
}

export function removeOperatorCapability(projectRoot: string, instanceId: string, secret: string): void {
  try {
    if (readOperatorCapability(projectRoot, instanceId)?.secret === secret) {
      fs.unlinkSync(capabilityPath(projectRoot, instanceId, false));
    }
  } catch { /* absent, unsafe, or already replaced */ }
}
