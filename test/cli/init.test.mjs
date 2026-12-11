import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runInitCli } from "../../src/cli/init.mjs";

async function withTempDirectory(fn) {
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), "browsey-init-cli-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function capture() {
  const out = [];
  const err = [];
  return {
    stdout: (value) => out.push(value),
    stderr: (value) => err.push(value),
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

test("init --json creates the git-root marker from a nested cwd", async () => {
  await withTempDirectory(async (root) => {
    const nested = path.join(root, "packages", "app");
    await mkdir(path.join(root, ".git"));
    await mkdir(nested, { recursive: true });
    const output = capture();

    const code = await runInitCli(["--json"], { cwd: nested, ...output });

    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(output.out()), {
      ok: true,
      operation: "init",
      project_root: root,
      config_path: path.join(root, ".browsey", "config.json"),
      created: true,
    });
    assert.equal(output.err(), "");
    assert.equal(
      await readFile(path.join(root, ".browsey", "config.json"), "utf8"),
      '{\n  "schema_version": 1\n}\n',
    );
  });
});

test("init accepts one directory and reports idempotency in human output", async () => {
  await withTempDirectory(async (root) => {
    const target = path.join(root, "target");
    await mkdir(target);
    const first = capture();
    const second = capture();

    assert.equal(await runInitCli(["target"], { cwd: root, ...first }), 0);
    assert.match(first.out(), /Initialized Browsey project/);
    assert.match(first.out(), new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    assert.equal(await runInitCli([target], { cwd: root, ...second }), 0);
    assert.match(second.out(), /already initialized/i);
    assert.equal(second.err(), "");
  });
});

test("init help and argument errors return usage without writing", async () => {
  await withTempDirectory(async (root) => {
    const help = capture();
    assert.equal(await runInitCli(["--help"], { cwd: root, ...help }), 0);
    assert.match(help.out(), /browsey init \[directory\] \[--json\]/);

    for (const argv of [["--bogus"], ["one", "two"], ["missing"]]) {
      const output = capture();
      assert.equal(await runInitCli(argv, { cwd: root, ...output }), 2);
      assert.match(output.err(), /Usage:|Unknown|directory|argument/i);
    }
  });
});

test("init conflict returns a closed JSON failure and preserves the config", async () => {
  await withTempDirectory(async (root) => {
    await mkdir(path.join(root, ".browsey"));
    const configPath = path.join(root, ".browsey", "config.json");
    const original = '{"schema_version":2}\n';
    await writeFile(configPath, original);
    const output = capture();

    const code = await runInitCli(["--json"], { cwd: root, ...output });

    assert.equal(code, 1);
    assert.deepEqual(JSON.parse(output.out()), {
      ok: false,
      operation: "init",
      error: {
        code: "project_config_unsupported",
        message: "Unsupported Browsey project schema version: 2",
      },
    });
    assert.equal(output.err(), "");
    assert.equal(await readFile(configPath, "utf8"), original);
  });
});
