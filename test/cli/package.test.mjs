import { readdir as listEntries } from "node:fs/promises";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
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
  assert.equal(packageJson.dependencies.sharp, "0.35.6");
  const screenshots = await import("browsey/screenshots");
  const batches = await import("browsey/batches");
  assert.equal(typeof screenshots.transformScreenshot, "function");
  assert.equal(typeof batches.validateBatchPlan, "function");
});

test("packed install payload is allowlisted and excludes checkout secrets", async () => {
  const stage = await mkdtemp(path.join(realpathSync(tmpdir()), "browsey-package-"));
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
    assert.equal(
      await readFile(path.join(packed, "LICENSE"), "utf8"),
      await readFile(path.join(projectRoot, "LICENSE"), "utf8"),
    );
    assert.equal(JSON.parse(await readFile(path.join(packed, "package.json"), "utf8")).license, "MIT");
    assert.deepEqual((await listEntries(packed)).filter(name => name.startsWith(".")), []);
    await assert.rejects(access(path.join(packed, "projects.json")));
    await assert.rejects(access(path.join(packed, "benchmarks")));
    for (const file of ["github-action/action.yml", "github-action/run.sh", "github-action/report.mjs", "examples/github-actions-verify.yml"]) {
      await access(path.join(packed, file));
    }
    await access(path.join(packed, "src/cli/runtime-daemon.mjs"));
    await access(path.join(packed, "src/cli/self-test.mjs"));
    await access(path.join(packed, "src/cli/setup.mjs"));
    await access(path.join(packed, "src/cli/demo.mjs"));
    await access(path.join(packed, "skills/browsey/references/standalone.md"));
    await access(path.join(packed, "skills/browsey/scripts/unpack.sh"));
    await access(path.join(packed, "AGENTS-SETUP.md"));
    await access(path.join(packed, "src/cli/benchmark.mjs"));
    const sample = path.join(packed, "skills/browsey/examples/profile-save");
    await access(path.join(sample, "server.mjs"));
    const recorded = JSON.parse(await readFile(path.join(sample, "recorded.json"), "utf8"));
    assert.equal(recorded.suite, "profile.suite.json");
    const suite = await readFile(path.join(sample, recorded.suite));
    assert.equal(createHash("sha256").update(suite).digest("hex"), recorded.suite_sha256);
    assert.deepEqual(recorded.cases.map(c => c.suite_passed), [true, false, true]);
    assert.ok(recorded.cases.every(c => c.confirmation_only_passed && c.cleanup_ok));
    const failure = recorded.cases[1];
    assert.equal(failure.screenshot_path, "reopened-profile.png");
    await access(path.join(sample, failure.screenshot_path));
    await access(path.join(packed, "src/screenshots/transform.mjs"));
    await access(path.join(packed, "scripts/install-local.sh"));
    await access(path.join(packed, "scripts/migrate-legacy-runtime.mjs"));
    await access(path.join(packed, "skills/browsey/SKILL.md"));
    await access(path.join(packed, "skills/browsey/examples/order-status/order.suite.json"));
    await access(path.join(packed, "skills/browsey/references/authoring.md"));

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
    const setup = await execFileAsync(
      path.join(consumer, "node_modules", ".bin", "browsey"),
      ["setup", "--help"],
      { cwd: consumer },
    );
    assert.match(setup.stdout, /setup \[--no-download\] \[--json\]/);
    await assert.rejects(access(path.join(consumer, ".browsey")));
    const imported = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        "const {runAdhoc,runPlan,parseSuite}=await import('browsey/verify');" +
          "if(![runAdhoc,runPlan,parseSuite].every(f=>typeof f==='function'))process.exit(1);" +
          "const mod=await import('browsey/screenshots');" +
          "if(typeof mod.transformScreenshot!=='function')process.exit(1)",
      ],
      { cwd: consumer },
    );
    assert.equal(imported.stderr, "");

    await execFileAsync(
      "npm",
      ["pkg", "set", "scripts.browsey=./node_modules/browsey/bin/browsey"],
      { cwd: consumer },
    );
    const packageJson = JSON.parse(
      await readFile(path.join(projectRoot, "package.json"), "utf8"),
    );
    const consumerPackageJson = JSON.parse(
      await readFile(path.join(consumer, "package.json"), "utf8"),
    );
    assert.equal(
      consumerPackageJson.scripts.browsey,
      "./node_modules/browsey/bin/browsey",
    );
    const localScript = await execFileAsync(
      "npm",
      ["run", "--silent", "browsey", "--", "--version"],
      { cwd: consumer },
    );
    assert.equal(localScript.stderr, "");
    assert.equal(localScript.stdout, `browsey ${packageJson.version}\n`);

    await mkdir(path.join(consumer, ".git"));
    const nested = path.join(consumer, "packages", "app");
    await mkdir(nested, { recursive: true });
    const initialized = await execFileAsync(
      path.join(consumer, "node_modules", "browsey", "bin", "browsey"),
      ["init", "--json"],
      { cwd: nested },
    );
    assert.equal(initialized.stderr, "");
    assert.deepEqual(JSON.parse(initialized.stdout), {
      ok: true,
      operation: "init",
      project_root: consumer,
      config_path: path.join(consumer, ".browsey", "config.json"),
      created: true,
    });
    assert.equal(
      await readFile(path.join(consumer, ".browsey", "config.json"), "utf8"),
      '{\n  "schema_version": 1\n}\n',
    );
    await mkdir(path.join(consumer, "verify"));
    await writeFile(
      path.join(consumer, "verify", "bad.suite.json"),
      "{ deliberately invalid",
    );
    await assert.rejects(
      execFileAsync(
        path.join(consumer, "node_modules", "browsey", "bin", "browsey"),
        ["verify", "verify/bad.suite.json"],
        { cwd: nested },
      ),
      (error) =>
        error?.code === 2 &&
        /valid JSON/i.test(error.stderr),
    );
    await assert.rejects(access(path.join(packed, ".browsey")));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
});

test("consumer setup is pinned and cannot fall through to the public npm package", async () => {
  const packageJson = JSON.parse(
    await readFile(path.join(projectRoot, "package.json"), "utf8"),
  );
  const archive = `./vendor/browsey-${packageJson.version}.tgz`;
  const files = [
    "README.md",
    "AGENTS-SETUP.md",
    "examples/github-actions-verify.yml",
    "skills/browsey/SKILL.md",
    "skills/browsey/references/driving.md",
  ];
  const contents = await Promise.all(
    files.map((file) => readFile(path.join(projectRoot, file), "utf8")),
  );

  for (const [index, content] of contents.entries()) {
    assert.doesNotMatch(
      content,
      /(?:^|\n)[ \t]*(?:run:[ \t]*)?npx browsey(?:[ \t]|$)/,
      files[index],
    );
    assert.doesNotMatch(
      content,
      /(?:^|\n)[ \t]*(?:(?:[A-Z_][A-Z0-9_]*=\S+)[ \t]+)*browsey(?:[ \t]|$)/,
      files[index],
    );
    assert.doesNotMatch(content, /\|\s*browsey(?:[ \t]|$)/, files[index]);
  }
  for (const content of contents.slice(0, 2)) {
    const install = `npm install -D ${archive} && ./node_modules/.bin/browsey setup`;
    assert.ok(content.includes(install), 'use the versioned archive and project-local setup');
    assert.doesNotMatch(content, /COMMIT_SHA|github:(?!ProximaStudioHQ\/browsey\b)[\w.-]+\/browsey\b/);
    assert.match(content, /npm ci && \.\/node_modules\/\.bin\/browsey setup/);
    assert.doesNotMatch(content, /npm pkg set scripts\.browsey|npm run --silent browsey --/);
  }
  assert.match(contents[2], /uses: \.\/node_modules\/browsey\/github-action/);
  assert.match(contents[2], /cancel-in-progress: true/);
  assert.doesNotMatch(contents[2], /pull_request_target|ubuntu-latest/);
  assert.match(contents[2], /upload-failure: 'false'/);
  assert.match(
    contents[1],
    /\.\/node_modules\/\.bin\/browsey verify <suite>/,
  );
  for (const content of contents.slice(3)) {
    assert.match(content, /Never use `npx browsey`/);
    assert.match(content, /\.\/node_modules\/\.bin\/browsey session start/);
  }
});
