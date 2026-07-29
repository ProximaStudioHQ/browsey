import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("screenshot processing pins a secure Sharp release and its supported Node floor", async () => {
  const packageJson = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  assert.equal(packageJson.engines.node, ">=20.9.0");
  assert.equal(packageJson.dependencies.sharp, "0.35.3");
  const screenshots = await import("browsey/screenshots");
  const batches = await import("browsey/batches");
  assert.equal(typeof screenshots.transformScreenshot, "function");
  assert.equal(typeof batches.validateBatchPlan, "function");
});

test("packed install payload is allowlisted and excludes checkout secrets", async () => {
  const stage = await mkdtemp(path.join(tmpdir(), "browsey-package-"));
  try {
    const { stdout } = await execFileAsync(
      "npm",
      ["pack", projectRoot, "--pack-destination", stage, "--silent"],
      { cwd: projectRoot },
    );
    const archive = path.join(stage, stdout.trim().split(/\r?\n/).at(-1));
    await execFileAsync("tar", ["-xzf", archive, "-C", stage]);
    const packed = path.join(stage, "package");

    await access(path.join(packed, "bin/browsey"));
    await access(path.join(packed, "src/cli/runtime-daemon.mjs"));
    await access(path.join(packed, "src/cli/self-test.mjs"));
    await access(path.join(packed, "src/screenshots/transform.mjs"));
    await access(path.join(packed, "scripts/install-local.sh"));
    await access(path.join(packed, "scripts/migrate-legacy-runtime.mjs"));
    await access(path.join(packed, "skills/browsey/SKILL.md"));

    await assert.rejects(access(path.join(packed, ".env")));
    await assert.rejects(access(path.join(packed, ".claude/settings.local.json")));
    assert.doesNotMatch(
      await readFile(path.join(packed, "scripts/install-local.sh"), "utf8"),
      /tar\s+[^\n]*-C\s+"?\$ROOT"?\s+-cf\s+-\s+\./,
    );

    const consumer = path.join(stage, "consumer");
    await mkdir(consumer);
    await writeFile(
      path.join(consumer, "package.json"),
      `${JSON.stringify({ name: "browsey-package-smoke", private: true }, null, 2)}\n`,
    );
    await execFileAsync(
      "npm",
      ["install", archive, "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: consumer },
    );
    const imported = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        "const mod=await import('browsey/screenshots');" +
          "if(typeof mod.transformScreenshot!=='function')process.exit(1)",
      ],
      { cwd: consumer },
    );
    assert.equal(imported.stderr, "");
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
});
