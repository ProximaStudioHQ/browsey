// Only local CLI entry points opt in. A daily list confers authority over
// specific files, never over an evidence directory or an entire session.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fs } from "node:fs";
import { appendFile, copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, statfs, unlink, writeFile } from "node:fs/promises";
import { setPriority } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { browseyRoot, createFileArtifactStore } from "../core/artifacts.mjs";
import { reclaimStaleFileLock, releaseOwnedFileLock } from "../core/file-lock.mjs";
import { isMainModule } from "./is-main-module.mjs";

const DAY = 86400000;
const defaults = { days: 14, minimum_days: 2, max_gb: 10, keep_free_gb: 30 };
const date = time => new Date(time).toISOString().slice(0, 10);
const privateFile = { flag: "wx", mode: 0o600 };
const warn = message => console.warn("browsey records: " + message);
const pressure = "Storage limit reached. Recent recordings are protected.";
const absent = error => { if (error.code !== "ENOENT") throw error; };
// Detect accidental edits and rows copied to another day.
const checksum = (day, row) => createHash("sha256").update(day + JSON.stringify(row)).digest("hex");

export function recordingWarnings(structured, stderr) {
  const messages = new Set();
  return {
    notify: message => structured ? messages.add(message) : stderr(`browsey records: ${message}\n`),
    get fields() { return messages.size ? { recording_warnings: [...messages] } : {}; },
  };
}

export async function recordingSettings(root = browseyRoot(), notify = warn, checkPressure = true) {
  if (process.env.BROWSEY_ARTIFACT_ROOT?.trim()) return;
  const file = join(root, "recordings.json");
  try {
    if (!(await lstat(file)).isFile()) throw new Error();
    const input = JSON.parse(await readFile(file, "utf8"));
    if (input?.enabled === false) return;
    const config = { ...defaults, ...input };
    if (input?.enabled !== true || Object.keys(defaults).some(k => !Number.isFinite(config[k]))
      || !Number.isSafeInteger(config.days) || !Number.isSafeInteger(config.minimum_days)
      || config.minimum_days < 2 || config.days < config.minimum_days || config.days > 36500
      || config.max_gb <= 0 || config.keep_free_gb < 0) throw new Error();
    if (notify) {
      const dir = join(root, "recordings");
      const last = await lstat(join(dir, ".last")).catch(() => null);
      if (checkPressure && last?.size) notify(pressure);
      const cutoff = Date.now() - 2 * DAY;
      if (!last || last.mtimeMs < cutoff) {
        const [oldest] = await days({ dir }).catch(() => []);
        if (oldest && (last || oldest.slice(0, 10) < date(cutoff))) {
          notify("No successful cleanup in over two days. Run browsey records prune to check.");
        }
      }
    }
    return config;
  } catch (error) {
    if (error.code !== "ENOENT") notify?.(`Cannot read valid settings from ${file}. Recording management is off.`);
  }
}

async function registry(root, create = false) {
  const dir = join(root, "recordings");
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid recordings directory.");
  const base = await realpath(root);
  return { root, dir, base, device: (await lstat(base, { bigint: true })).dev };
}

// Refuse replaced files, in-place changes, hard links, and symlinks at any depth.
async function identify(reg, name) {
  if (!/^(traces\/trc_[a-z0-9]+\.jsonl|evidence\/(\.index\/evd_[a-z0-9]+\.json|(trc_[a-z0-9]+|untraced)\/evd_[a-z0-9]+\.[\w.-]+))$/.test(name)) {
    throw new Error("Invalid recording path.");
  }
  const path = join(reg.root, name);
  const s = await lstat(path, { bigint: true });
  if (!s.isFile() || s.dev !== reg.device || s.nlink !== 1n || await realpath(path) !== join(reg.base, name)) throw new Error("Unsafe file.");
  return [name, Number(s.blocks) * 512, `${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`];
}

let nextCheck = 0;
export async function localStore(root = browseyRoot(), { now = Date.now, auto = true, daemon = false, notify = warn } = {}) {
  const normal = createFileArtifactStore({ root });
  const config = await recordingSettings(root, daemon ? null : notify);
  if (!config) return normal;
  try {
    const reg = await registry(root, true);
    if (auto && now() >= nextCheck) {
      nextCheck = now() + 60000;
      const last = await lstat(join(reg.dir, ".last")).catch(() => null);
      if (!last || date(last.mtimeMs) !== date(now())) {
        spawn(process.execPath, [fileURLToPath(import.meta.url), "sweep"],
          { detached: true, stdio: "ignore", env: { ...process.env, BROWSEY_HOME: root } })
          .on("error", () => notify("Could not start cleanup.")).unref();
      }
    }
    return createFileArtifactStore({ root, async register(paths, session, trace) {
      try {
        const day = date(now());
        const files = await Promise.all(paths.map(path => identify(reg, relative(root, path))));
        const row = [session ?? null, trace ?? null, files];
        await appendFile(join(reg.dir, day + ".jsonl"), JSON.stringify([checksum(day, row), ...row]) + "\n",
          { mode: 0o600, flag: fs.O_APPEND | fs.O_CREAT | fs.O_WRONLY | fs.O_NOFOLLOW });
        return new Date(Date.parse(day) + (config.days + 1) * DAY).toISOString();
      } catch { notify("Could not register a recording. It will be left in place."); }
    } });
  } catch { notify("Cannot open the recordings directory. Recording management is off."); return normal; }
}

async function days(reg) {
  return (await readdir(reg.dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^\d{4}-\d\d-\d\d\.jsonl$/.test(entry.name))
    .map(entry => entry.name).sort();
}

async function* rows(reg, name, id = "") {
  const path = join(reg.dir, name);
  if (!(await lstat(path)).isFile()) return;
  const input = (await open(path, fs.O_RDONLY | fs.O_NOFOLLOW)).createReadStream();
  try {
    for await (const line of createInterface({ input })) {
      if (!line.includes(id)) continue;
      try {
        const [digest, ...row] = JSON.parse(line);
        const [session, trace, files] = row;
        if (row.length !== 3 || (session !== null && !/^bsn_[a-z0-9]+$/.test(session))
          || (trace !== null && !/^trc_[a-z0-9]+$/.test(trace)) || !Array.isArray(files)
          || ![1, 2].includes(files.length) || !files.every(file => Array.isArray(file) && file.length === 3
            && typeof file[0] === "string" && Number.isSafeInteger(file[1]) && file[1] >= 0
            && /^\d+:\d+:\d+:\d+$/.test(file[2]))) continue;
        if (checksum(name.slice(0, 10), row) === digest) yield row;
      } catch { /* A torn or changed line never grants permission to remove a file. */ }
    }
  } finally { input.destroy(); }
}

async function unchanged(reg, files, result = { skipped: 0 }) {
  const found = [];
  const before = result.skipped;
  for (const file of files) {
    const [name] = file;
    try {
      if ((await identify(reg, name))[2] !== file[2]) result.skipped++;
      else found.push(join(reg.root, name));
    } catch (error) {
      if (error.code !== "ENOENT") result.skipped++;
    }
  }
  return result.skipped === before ? found : [];
}

async function keep(root, id, out) {
  if (!/^(evd|trc|bsn)_[a-z0-9]+$/.test(id)) throw new Error("Invalid recording ID.");
  const reg = await registry(root).catch(absent);
  let count = 0;
  for (const name of reg ? await days(reg) : []) {
    for await (const [session, trace, files] of rows(reg, name, id)) {
      const single = id.startsWith("evd_");
      if (single ? !files[0][0].includes("/" + id + ".") : id !== session && id !== trace) continue;
      const sources = await unchanged(reg, files);
      if (sources.length !== files.length) throw new Error("Recording changed or unavailable.");
      if (!count && !single) await mkdir(out, { mode: 0o700 });
      for (const source of sources) {
        const target = single ? out : join(out, relative(root, source));
        if (!single) await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await copyFile(source, target, fs.COPYFILE_FICLONE | fs.COPYFILE_EXCL);
        count++;
        if (single) return count;
      }
    }
  }
  if (!count) throw new Error("No managed recording found for this ID. Older or unmanaged files may still be at their original path.");
  return count;
}

async function claim(lock, owner) {
  // Publish only a complete owner token, even if interrupted during creation.
  const temp = join(dirname(lock), owner);
  await writeFile(temp, JSON.stringify({ owner }), privateFile);
  try { await link(temp, lock); return true; }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  finally { await unlink(temp); }
  if (await reclaimStaleFileLock(lock, { staleMs: DAY })) return claim(lock, owner);
  const raw = await readFile(lock, "utf8").catch(absent);
  if (!raw) return false;
  const prior = JSON.parse(raw).owner;
  try { process.kill(Number(prior.split("-")[0]), 0); }
  catch (error) {
    if (error.code === "ESRCH" && await releaseOwnedFileLock(lock, prior)) return claim(lock, owner);
  }
  return false;
}

export async function prune(root, dry = false) {
  const result = { removed: 0, skipped: 0 };
  const config = await recordingSettings(root, warn, false);
  if (!config) return result;
  const reg = await registry(root).catch(absent);
  if (!reg) return result;
  const lock = join(reg.dir, ".lock");
  const owner = process.pid + "-" + randomUUID();
  if (!dry && !await claim(lock, owner)) return result;
  try {
    const disk = await statfs(root);
    let excess = config.keep_free_gb * 1e9 - disk.bavail * disk.bsize;
    let used = 0;
    const totals = new Map();
    for (const name of await days(reg)) {
      let bytes = 0, registered = false;
      for await (const [, , files] of rows(reg, name)) {
        registered = true;
        for (const file of files) bytes += file[1];
      }
      if (!registered) continue;
      totals.set(name, bytes);
      used += bytes;
    }
    for (const [name, bytes] of totals) {
      const age = (Date.now() - Date.parse(name.slice(0, 10))) / DAY - 1;
      if (age < config.minimum_days || (age < config.days && used <= config.max_gb * 1e9 && excess <= 0)) break;
      for await (const [, trace, files] of rows(reg, name)) {
        for (const path of await unchanged(reg, files, result)) {
          if (!dry) await unlink(path);
          result.removed++;
          if (!dry && trace && dirname(path) === join(root, "evidence", trace)) await rmdir(dirname(path)).catch(() => {});
        }
      }
      if (!dry) await unlink(join(reg.dir, name));
      used -= bytes;
      excess -= bytes;
    }
    const limited = used > config.max_gb * 1e9 || excess > 0;
    if (limited) warn(pressure);
    if (!dry) {
      const temp = join(reg.dir, owner);
      await writeFile(temp, limited ? "!" : "", privateFile);
      await rename(temp, join(reg.dir, ".last"));
    }
    return result;
  } finally { if (!dry) await releaseOwnedFileLock(lock, owner); }
}

if (isMainModule(import.meta.url)) {
  const [command, id, flag, out, ...extra] = process.argv.slice(2);
  const root = browseyRoot();
  try {
    if (process.env.BROWSEY_ARTIFACT_ROOT?.trim()) throw new Error("Use a local home without BROWSEY_ARTIFACT_ROOT.");
    if (command === "sweep") {
      setPriority(10);
      await prune(root);
    } else if (command === "prune" && !flag && (!id || id === "--dry-run")) {
      const { removed, skipped } = await prune(root, Boolean(id));
      console.log(`${removed} files ${id ? "would be removed" : "removed"}. ${skipped} changed or unsafe files skipped.`);
    } else if (command === "keep" && flag === "--out" && out && !extra.length) {
      await recordingSettings(root);
      console.log(`${await keep(root, id, out)} files saved.`);
    } else throw new Error("Usage: browsey records prune [--dry-run] | keep <id> --out <new-path>");
  } catch (error) { warn(error.message); process.exitCode = 1; }
}
