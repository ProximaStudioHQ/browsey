// Node resolves the ESM main module URL through symlinks, but process.argv[1]
// keeps the path as typed. Comparing the two directly makes every CLI entry a
// silent no-op when Browsey is reached through a symlinked directory, so
// compare against the physical path of argv[1] instead.
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

export function isMainModule(importMetaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return physicalPath(fileURLToPath(importMetaUrl)) === physicalPath(entry);
  } catch {
    return false;
  }
}

function physicalPath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}
