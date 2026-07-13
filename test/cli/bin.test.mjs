import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("package bin resolves npm's node_modules/.bin symlink", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-bin-"));
  try {
    const binDirectory = path.join(root, "node_modules", ".bin");
    await mkdir(binDirectory, { recursive: true });
    const linkedBin = path.join(binDirectory, "browsey");
    await symlink(path.join(ROOT, "bin", "browsey"), linkedBin);

    const { stdout } = await execFileAsync(linkedBin, ["--help"], { cwd: root });
    assert.match(stdout, /browsey verify/);
    assert.match(stdout, /browsey doctor/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
