import { execFile } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const source = fileURLToPath(new URL("../", import.meta.url));
const usage = "Usage: ./browsey install [--json]\nInstalls for this account under ~/.local and checks a disposable sample app.";
const message = error => error?.message ?? String(error);

async function installedTarget(link, store) {
  let info;
  try {
    info = await lstat(link);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (info.isSymbolicLink()) {
    const target = await readlink(link);
    if (path.dirname(path.dirname(target)) === store && path.basename(target) === "browsey" &&
        /^[a-f0-9]{64}-[a-zA-Z0-9]{6}$/.test(path.basename(path.dirname(target)))) return target;
  }
  throw new Error(`${link} already exists. It was left untouched. Use ./browsey directly from the extracted folder.`);
}

// Publish the link only after the *copied* package has passed its trial.
// A failed or interrupted upgrade must leave an existing installation usable.
export async function install({ root = source, home = homedir(), check = checkInstallation } = {}) {
  if (!path.isAbsolute(home)) throw new Error("The home directory must be absolute.");
  const bin = path.join(home, ".local", "bin");
  const link = path.join(bin, "browsey");
  const store = path.join(home, ".local", "share", "browsey", "standalone");
  const id = (await readFile(path.join(root, "runtime", "build-id"), "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid build ID. Download the archive again.");
  const previous = await installedTarget(link, store);
  await mkdir(store, { recursive: true, mode: 0o700 });
  await mkdir(bin, { recursive: true, mode: 0o700 });

  // A unique staging path prevents two installers from trusting or deleting
  // each other's partially copied files. Recheck the active build on repeat.
  const reused = previous !== null && path.basename(path.dirname(previous)).startsWith(id + "-");
  const directory = reused ? path.dirname(previous) : await mkdtemp(path.join(store, id + "-"));
  const launcher = path.join(directory, "browsey");
  let activated = reused;
  try {
    if (!reused) {
      for (const entry of ["browsey", "runtime"]) {
        await cp(path.join(root, entry), path.join(directory, entry), {
          recursive: true, verbatimSymlinks: true,
        });
      }
    }
    const demo = await check(launcher);
    if (demo?.ok !== true) throw new Error("The installation did not pass the demo.");
    if (previous === null) {
      await symlink(launcher, link);
      activated = true;
    } else if (!reused) {
      const scratch = await mkdtemp(path.join(bin, ".browsey-"));
      try {
        const next = path.join(scratch, "browsey");
        await symlink(launcher, next);
        if (await installedTarget(link, store) !== previous) throw new Error("The existing command changed during installation.");
        await rename(next, link);
        activated = true;
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
    return { ok: true, operation: "install", command: link, reused, directory,
      guide: path.join(directory, "runtime/node_modules/browsey/AGENTS-SETUP.md"), demo };
  } finally {
    if (!activated) await rm(directory, { recursive: true, force: true });
  }
}

async function checkInstallation(launcher) {
  // Validate with the shipped browser and Node even on a developer machine.
  const env = { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  const { stdout } = await promisify(execFile)(launcher, ["demo", "--json"], { env }).catch(error => {
    let reason;
    try { reason = JSON.parse(error.stdout).error; } catch { /* incomplete startup */ }
    throw new Error(reason || "The bundled browser could not start. Stop on security prompts. Otherwise run ./browsey doctor.");
  });
  return JSON.parse(stdout);
}

async function main(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return 0;
  }
  if (args.some(arg => arg !== "--json")) {
    console.error(usage);
    return 2;
  }
  const json = args.includes("--json");
  try {
    if (!json) console.error("Installing for this account and testing a working and broken save…");
    const result = await install();
    if (json) console.log(JSON.stringify(result));
    else {
      console.log("Browsey is ready. The sample accepted a working save and caught a rejected one.");
      console.log("Evidence: " + result.demo.directory);
      console.log("From your project run: ~/.local/bin/browsey setup");
      console.log("For your agent: " + result.guide);
    }
    return 0;
  } catch (error) {
    if (json) console.log(JSON.stringify({ ok: false, operation: "install", error: message(error) }));
    else console.error("Install failed. " + message(error));
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
