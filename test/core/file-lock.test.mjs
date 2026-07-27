import assert from "node:assert/strict";
import {
  access,
  mkdtemp,
  readFile,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  reclaimStaleFileLock,
  releaseOwnedFileLock,
} from "../../src/core/file-lock.mjs";

test("a resumed stale owner cannot delete its replacement owner's lock", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-lock-owner-"));
  const lockPath = path.join(root, "artifact.lock");

  await writeLock(lockPath, "replacement");
  assert.equal(await releaseOwnedFileLock(lockPath, "stale-owner"), false);
  assert.equal(JSON.parse(await readFile(lockPath, "utf8")).owner, "replacement");

  assert.equal(await releaseOwnedFileLock(lockPath, "replacement"), true);
  await assert.rejects(access(lockPath));
});

test("stale reclamation observes owner and inode before removing a lock", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-lock-stale-"));
  const lockPath = path.join(root, "artifact.lock");
  await writeLock(lockPath, "crashed-owner");
  const old = new Date(Date.now() - 60_000);
  await utimes(lockPath, old, old);

  assert.equal(await reclaimStaleFileLock(lockPath, {
    staleMs: 1_000,
  }), true);
  await assert.rejects(access(lockPath));
});

function writeLock(lockPath, owner) {
  return writeFile(lockPath, `${JSON.stringify({ owner })}\n`, {
    mode: 0o600,
  });
}
