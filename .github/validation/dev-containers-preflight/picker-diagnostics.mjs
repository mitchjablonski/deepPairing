import fs from 'node:fs';
import path from 'node:path';
export const diagnosticKeys = ['pickerVisible', 'pickerRowsSeen', 'commandPaletteStillVisible',
  'multipleWindowsSeen', 'changedWindowSeen', 'dialogSeen', 'notificationSeen',
  'targetNameSeen', 'targetIdSeen', 'targetAmbiguous', 'privateLogScanComplete',
  'trustWarningSeen', 'trustWarningAcknowledged', 'uiProbeRegistrationChecked', 'uiProbeRegistered',
  'uiProbeModuleLoaded', 'uiProbeActivated', 'uiProbeDesktopKindVerified',
  'serverInstalledBeforeUiAttached', 'serverProcessStartedBeforeUiAttached', 'workspaceProbeActivatedBeforeUiAttached',
  'targetPickerStillVisibleAfterClick', 'targetPickerSelectedAfterClick',
  'workspaceOpenRequested', 'workspaceOpenAcknowledged'];
export const failureCategories = ['unclassified', 'owned-container-mismatch', 'docker-cli-unavailable', 'docker-permission-denied',
  'docker-daemon-unavailable', 'extension-activation-failed'];
export function category(text) {
  if (/docker[^\n]{0,100}(?:command not found|ENOENT)|spawn docker ENOENT/i.test(text)) return 'docker-cli-unavailable';
  if (/permission denied[^\n]{0,160}(?:docker|docker.sock)|(?:docker|docker.sock)[^\n]{0,160}permission denied/i.test(text)) return 'docker-permission-denied';
  if (/cannot connect to the docker daemon|is the docker daemon running|error during connect/i.test(text)) return 'docker-daemon-unavailable';
  if (/activating extension ['"]?ms-vscode-remote\.remote-containers[^\n]{0,150}failed|extension host[^\n]{0,100}(?:terminated|unresponsive)/i.test(text)) return 'extension-activation-failed';
  return 'unclassified';
}
// Only owned regular files, bounded traversal and bytes; no text leaves here.
export function scanPrivateLogs(base, diagnostics) {
  let files = 0, bytes = 0;
  diagnostics.privateLogScanComplete = true;
  function visit(dir, depth) {
    if (depth > 6) { diagnostics.privateLogScanComplete = false; return; }
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); }
    catch { diagnostics.privateLogScanComplete = false; return; }
    for (const entry of entries) {
      if (++files > 128) { diagnostics.privateLogScanComplete = false; return; }
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { visit(file, depth + 1); continue; }
      if (!entry.isFile()) continue;
      let fd;
      try {
        const size = fs.statSync(file).size;
        const length = Math.min(size, 65536);
        if (size > length) diagnostics.privateLogScanComplete = false;
        if ((bytes += length) > 1024 * 1024) { diagnostics.privateLogScanComplete = false; return; }
        fd = fs.openSync(file, 'r');
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, Math.max(0, size - length));
        const found = category(buffer.toString('utf8'));
        if (found !== 'unclassified') diagnostics.failureCategory = found;
      } catch { diagnostics.privateLogScanComplete = false; }
      finally { if (fd !== undefined) fs.closeSync(fd); }
    }
  }
  visit(base, 0);
}
