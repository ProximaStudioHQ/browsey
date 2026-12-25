import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { isMainModule } from "../../src/cli/is-main-module.mjs";

async function withArgv1(value, run) {
  const original = process.argv[1];
  process.argv[1] = value;
  try {
    return await run();
  } finally {
    process.argv[1] = original;
  }
}

test("isMainModule matches argv[1] reached through a symlinked directory", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-main-module-"));
  try {
    const realDirectory = path.join(root, "real");
    const linkedDirectory = path.join(root, "linked");
    await mkdir(realDirectory);
    const realEntry = path.join(realDirectory, "entry.mjs");
    await writeFile(realEntry, "");
    await symlink(realDirectory, linkedDirectory);
    const linkedEntry = path.join(linkedDirectory, "entry.mjs");

    // Node hands the module its realpath URL while argv[1] keeps the typed path.
    const moduleUrl = pathToFileURL(realEntry).href;
    assert.equal(await withArgv1(linkedEntry, () => isMainModule(moduleUrl)), true);
    assert.equal(await withArgv1(realEntry, () => isMainModule(moduleUrl)), true);
    assert.equal(
      await withArgv1(path.join(realDirectory, "other.mjs"), () => isMainModule(moduleUrl)),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isMainModule is false without argv[1] and for a non-file URL", async () => {
  assert.equal(await withArgv1(undefined, () => isMainModule(import.meta.url)), false);
  assert.equal(await withArgv1("/nonexistent/entry.mjs", () => isMainModule("not a url")), false);
});
