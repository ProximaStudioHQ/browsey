import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, copyFile, cp, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("package bin resolves npm's node_modules/.bin symlink", async () => {
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), "browsey-bin-"));
  try {
    const binDirectory = path.join(root, "node_modules", ".bin");
    await mkdir(binDirectory, { recursive: true });
    const linkedBin = path.join(binDirectory, "browsey");
    await symlink(path.join(ROOT, "bin", "browsey"), linkedBin);

    const { stdout } = await execFileAsync(linkedBin, ["--help"], { cwd: root });
    assert.match(stdout, /browsey verify/);
    assert.match(stdout, /browsey init \[directory\] \[--json\]/);
    assert.match(stdout, /browsey doctor/);
    assert.match(stdout, /browsey session start/);
    assert.match(stdout, /browsey page/);
    assert.match(stdout, /browsey action/);
    assert.match(
      stdout,
      /browsey batch run <session-id> --input <plan\.json\|json\|-> \[--json\]/,
    );
    assert.match(stdout, /browsey capture/);
    assert.match(stdout, /browsey recipe/);

    const version = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")).version;
    const result = await execFileAsync(linkedBin, ["--version"], { cwd: root });
    assert.equal(result.stdout.trim(), `browsey ${version}`);

    const doctorHelp = await execFileAsync(linkedBin, ["doctor", "--help"], { cwd: root });
    assert.match(doctorHelp.stdout, /browsey doctor/);
    assert.doesNotMatch(doctorHelp.stdout, /browser:\s+ok/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("package bin routes init and writes only to the containing checkout", async () => {
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), "browsey-bin-init-"));
  try {
    const nested = path.join(root, "packages", "app");
    await mkdir(path.join(root, ".git"));
    await mkdir(nested, { recursive: true });

    const { stdout, stderr } = await execFileAsync(
      path.join(ROOT, "bin", "browsey"),
      ["init", "--json"],
      { cwd: nested },
    );

    assert.equal(stderr, "");
    const result = JSON.parse(stdout);
    assert.equal(result.ok, true);
    assert.equal(result.project_root, root);
    assert.equal(result.created, true);
    assert.equal(
      await readFile(path.join(root, ".browsey", "config.json"), "utf8"),
      '{\n  "schema_version": 1\n}\n',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("package bin resolves its exact agent-browser dependency from npm's hoisted bin", async () => {
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), "browsey-hoisted-bin-"));
  try {
    const nodeModules = path.join(root, "node_modules");
    const browseyRoot = path.join(nodeModules, "browsey");
    const browseyBinDirectory = path.join(browseyRoot, "bin");
    const hoistedBinDirectory = path.join(nodeModules, ".bin");
    const agentBrowserRoot = path.join(nodeModules, "agent-browser");
    const ambientBinDirectory = path.join(root, "ambient-bin");
    await mkdir(browseyBinDirectory, { recursive: true });
    await mkdir(hoistedBinDirectory, { recursive: true });
    await mkdir(agentBrowserRoot, { recursive: true });
    await mkdir(ambientBinDirectory, { recursive: true });

    const browseyBin = path.join(browseyBinDirectory, "browsey");
    await copyFile(path.join(ROOT, "bin", "browsey"), browseyBin);
    await chmod(browseyBin, 0o755);
    await cp(path.join(ROOT, "src"), path.join(browseyRoot, "src"), { recursive: true });
    await copyFile(path.join(ROOT, "package.json"), path.join(browseyRoot, "package.json"));
    await symlink(path.relative(hoistedBinDirectory, browseyBin), path.join(hoistedBinDirectory, "browsey"));

    for (const dependency of ["sharp", "playwright-core"]) {
      await symlink(path.join(ROOT, "node_modules", dependency), path.join(nodeModules, dependency));
    }
    const packageJson = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"));
    const expectedVersion = packageJson.dependencies["agent-browser"];
    assert.match(expectedVersion, /^\d+\.\d+\.\d+$/);
    await writeFile(
      path.join(agentBrowserRoot, "package.json"),
      `${JSON.stringify({ name: "agent-browser", version: expectedVersion })}\n`,
    );
    const bundledAgentBrowser = path.join(agentBrowserRoot, "agent-browser");
    await writeFile(
      bundledAgentBrowser,
      `#!/bin/sh\nif [ "\${1:-}" = "--version" ]; then echo "agent-browser ${expectedVersion}"; fi\nexit 0\n`,
    );
    await chmod(bundledAgentBrowser, 0o755);
    await symlink(
      path.relative(hoistedBinDirectory, bundledAgentBrowser),
      path.join(hoistedBinDirectory, "agent-browser"),
    );

    const ambientAgentBrowser = path.join(ambientBinDirectory, "agent-browser");
    await writeFile(
      ambientAgentBrowser,
      "#!/bin/sh\necho 'agent-browser 99.99.99'\nexit 0\n",
    );
    await chmod(ambientAgentBrowser, 0o755);

    const linkedBrowsey = path.join(hoistedBinDirectory, "browsey");
    const { stdout, stderr } = await execFileAsync(linkedBrowsey, ["doctor"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${ambientBinDirectory}${path.delimiter}${process.env.PATH ?? ""}`,
      },
    });
    assert.equal(stderr, "");
    assert.match(stdout, new RegExp(`agent-browser:\\s+agent-browser ${expectedVersion.replaceAll(".", "\\.")}`));
    assert.match(stdout, /browser:\s+ok/);
    assert.doesNotMatch(stdout, /99\.99\.99/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("linked worktree node_modules runs the actual CLI entry point", async t => {
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), "browsey-linked-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "worktree"));
  await mkdir(path.join(root, "deps/.bin"), { recursive: true });
  await symlink(ROOT, path.join(root, "deps/browsey"));
  await symlink("../browsey/bin/browsey", path.join(root, "deps/.bin/browsey"));
  await symlink("../deps", path.join(root, "worktree/node_modules"));
  const { stdout } = await execFileAsync(path.join(root, "worktree/node_modules/.bin/browsey"), ["verify", "--help"]);
  assert.match(stdout, /--require-outcome/);
});

test("CLI entries set process.exitCode instead of calling process.exit", async () => {
  // process.exit() tears the process down before a piped stdout has drained,
  // truncating large `verify --json` / `inspect --json` output at the 64 KiB
  // pipe buffer. Entries must set process.exitCode and let the loop end.
  const cliDirectory = path.join(ROOT, "src", "cli");
  const entries = (await readdir(cliDirectory)).filter((name) => name.endsWith(".mjs"));
  assert.ok(entries.includes("verify.mjs") && entries.includes("inspect.mjs") && entries.includes("serve.mjs"));
  for (const name of entries) {
    const source = await readFile(path.join(cliDirectory, name), "utf8");
    const offenders = source
      .split("\n")
      .filter((line) => /\bprocess\.exit\(/.test(line) && !line.trim().startsWith("//"));
    assert.deepEqual(offenders, [], `${name} calls process.exit()`);
  }
});

test("package bin and CLI entries run when reached through a symlinked directory", async () => {
  // Node realpaths the ESM main module but argv[1] keeps the typed path, so a
  // `fileURLToPath(import.meta.url) === argv[1]` guard makes every entry a
  // silent exit-0 no-op behind a symlinked node_modules or checkout.
  const root = await mkdtemp(path.join(tmpdir(), "browsey-symlinked-dir-"));
  try {
    const linkedRoot = path.join(root, "node_modules", "browsey");
    await mkdir(path.dirname(linkedRoot), { recursive: true });
    await symlink(ROOT, linkedRoot);

    const direct = await execFileAsync(path.join(ROOT, "bin", "browsey"), ["--version"], { cwd: root });
    assert.match(direct.stdout, /^browsey \d+\.\d+\.\d+/);

    const linked = await execFileAsync(path.join(linkedRoot, "bin", "browsey"), ["--version"], { cwd: root });
    assert.equal(linked.stdout, direct.stdout);
    const version = await execFileAsync(process.execPath, [path.join(linkedRoot, "src", "cli", "version.mjs")], { cwd: root });
    assert.equal(version.stdout, direct.stdout);

    const entry = await execFileAsync(
      process.execPath,
      [path.join(linkedRoot, "src", "cli", "init.mjs"), "--help"],
      { cwd: root },
    );
    assert.match(entry.stdout, /Usage:/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
