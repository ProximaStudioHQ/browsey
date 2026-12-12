import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { machine, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { install } from "../../scripts/standalone/install.mjs";

async function fixture(t) {
  const temp = await mkdtemp(path.join(tmpdir(), "browsey portable-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const home = path.join(temp, "test home");
  const root = path.join(temp, "Downloads", "Browsey");
  const link = path.join(home, ".local", "bin", "browsey");
  const build = async token => writeFile(path.join(root, "runtime/build-id"), token.repeat(64));
  await mkdir(path.join(root, "runtime"), { recursive: true });
  await writeFile(path.join(root, "browsey"), "tool");
  await writeFile(path.join(root, "unrelated"), "do not install");
  await build("a");
  return { home, root, link, build };
}

test("the trusted skill rejects a substituted archive even with a matching sidecar", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "browsey download-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../../skills/browsey/scripts/unpack.sh", import.meta.url));
  const run = promisify(execFile);
  const cpu = machine() === "x86_64" ? "x64" : "arm64";
  const mac = process.platform === "darwin";
  const file = mac ? `browsey-macos-${cpu}.zip` : `browsey-linux-${cpu}.tar.gz`;
  const archive = path.join(dir, file);
  const digest = async () => createHash("sha256").update(await readFile(archive)).digest("hex");
  const unpack = (...args) => run("/bin/bash", [script, ...args], { cwd: dir });

  await mkdir(path.join(dir, "Browsey"));
  await writeFile(path.join(dir, "Browsey/browsey"), "#!/bin/sh\nexit 73\n", { mode: 0o755 });
  if (mac) await run("ditto", ["-c", "-k", "--keepParent", "Browsey", file], { cwd: dir });
  else await run("tar", ["-czf", file, "Browsey"], { cwd: dir });
  // The test launcher must stay inert and retain macOS download checks.
  const quarantine = "0083;619ab321;Safari;";
  if (mac) await run("xattr", ["-w", "com.apple.quarantine", quarantine, archive]);
  const expected = await digest();
  const { stdout } = await unpack(archive, expected);
  const launcher = path.join(stdout.trim(), "browsey");
  assert.equal(await readFile(launcher, "utf8"), "#!/bin/sh\nexit 73\n");
  if (mac) {
    const metadata = await run("xattr", ["-p", "com.apple.quarantine", launcher]);
    assert.equal(metadata.stdout.trim(), quarantine);
  }

  // No download-controlled checksum can authorize extraction.
  await writeFile(archive, "substituted");
  await writeFile(archive + ".sha256", `${await digest()}  ${file}\n`);
  const before = await readdir(dir);
  await assert.rejects(unpack(archive), /TRUSTED_SHA256/);
  await assert.rejects(unpack(archive, "bad"), /TRUSTED_SHA256/);
  await assert.rejects(unpack(archive, expected), /SHA-256 mismatch/);
  await assert.rejects(unpack("wrong-platform.zip", expected), /for this host/);
  assert.deepEqual(await readdir(dir), before);
});

test("a standalone install checks the copy, keeps relative links and rechecks on repeat", async t => {
  const { home, root, link } = await fixture(t);
  await symlink("../browsey", path.join(root, "runtime/relative"));
  let runs = 0;
  const check = async command => {
    runs++;
    if (runs === 1) await assert.rejects(access(link), { code: "ENOENT" });
    assert.equal(await readFile(command, "utf8"), "tool");
    assert.notEqual(command, path.join(root, "browsey"));
    return { ok: true };
  };
  const first = await install({ home, root, check });
  assert.equal(first.reused, false);
  assert.equal(await readlink(link), path.join(first.directory, "browsey"));
  assert.equal(await readlink(path.join(first.directory, "runtime/relative")), "../browsey");
  await assert.rejects(access(path.join(first.directory, "unrelated")), { code: "ENOENT" });
  const second = await install({ home, root, check });
  assert.equal(second.reused, true);
  assert.equal(second.directory, first.directory);
  assert.equal(runs, 2);
});

test("failed trials leave no partial build and preserve the last working command", async t => {
  const { root, home, link, build } = await fixture(t);
  const check = async () => ({ ok: true });
  const first = await install({ home, root, check });
  const old = await readlink(link);
  await build("b");
  for (const fail of [async () => ({ ok: false }), async () => { throw new Error("startup"); }]) {
    await assert.rejects(install({ home, root, check: fail }));
    assert.equal(await readlink(link), old);
    assert.deepEqual(await readdir(path.dirname(first.directory)), [path.basename(first.directory)]);
  }
  const next = await install({ home, root, check });
  assert.notEqual(next.directory, first.directory);
  assert.equal(await readlink(link), path.join(next.directory, "browsey"));
  await access(old);
});

test("install refuses unrelated commands and dangling links before launching anything", async t => {
  for (const isLink of [false, true]) {
    const { root, home, link } = await fixture(t);
    await mkdir(path.dirname(link), { recursive: true });
    if (isLink) await symlink("elsewhere", link);
    else await writeFile(link, "unrelated");
    await assert.rejects(install({ home, root, check: assert.fail }), /left untouched/);
    if (isLink) assert.equal(await readlink(link), "elsewhere");
    else assert.equal(await readFile(link, "utf8"), "unrelated");
  }
});

test("the sample has explicit help and rejects arbitrary app arguments", async () => {
  const cli = fileURLToPath(new URL("../../bin/browsey", import.meta.url));
  const run = promisify(execFile);
  assert.match((await run(cli, ["demo", "--help"])).stdout, /demo \[--json\]/);
  await assert.rejects(run(cli, ["demo", "--target", "https://app.invalid"]), { code: 2 });
});
