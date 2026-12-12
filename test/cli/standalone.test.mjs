import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
