import { readFile, stat, unlink } from "node:fs/promises";

/**
 * Remove a lock only when the path still names the caller's owner token.
 *
 * A stale owner may finish after another process has reclaimed the path. The
 * owner check keeps that late finally block from deleting the replacement
 * owner's lock.
 */
export async function releaseOwnedFileLock(lockPath, owner) {
  let current;
  try {
    current = await readLockSnapshot(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  if (current.owner !== owner) return false;

  const confirmed = await readLockSnapshot(lockPath);
  if (
    confirmed.owner !== owner ||
    confirmed.ino !== current.ino ||
    confirmed.mtimeMs !== current.mtimeMs
  ) {
    return false;
  }

  try {
    await unlink(lockPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Reclaim a lock only after two matching stale observations. Owner release is
 * still checked separately because the stale process may resume later.
 */
/**
 * @param {string} lockPath
 * @param {{ staleMs?: number, now?: () => number }} [options]
 */
export async function reclaimStaleFileLock(
  lockPath,
  { staleMs, now = Date.now } = {},
) {
  let first;
  try {
    first = await readLockSnapshot(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
  if (now() - first.mtimeMs < staleMs) return false;

  let second;
  try {
    second = await readLockSnapshot(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
  if (
    second.owner !== first.owner ||
    second.ino !== first.ino ||
    second.mtimeMs !== first.mtimeMs ||
    now() - second.mtimeMs < staleMs
  ) {
    return false;
  }

  try {
    await unlink(lockPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
}

async function readLockSnapshot(lockPath) {
  const [raw, info] = await Promise.all([
    readFile(lockPath, "utf8"),
    stat(lockPath),
  ]);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    value = {};
  }
  return {
    owner: typeof value.owner === "string" ? value.owner : null,
    ino: info.ino,
    mtimeMs: info.mtimeMs,
  };
}
