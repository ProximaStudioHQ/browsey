import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function createInstallerFixture(root) {
  const home = path.join(root, "home");
  const fakeBin = path.join(root, "fake-bin");
  const packageRoot = path.join(root, "fixture", "package");
  const installRoot = path.join(home, ".claude", "tools", "browsey");
  const binDir = path.join(home, ".claude", "tools", "bin");
  const skillRoot = path.join(home, ".claude", "skills", "browsey");
  const codexSkillRoot = path.join(home, ".codex", "skills", "browsey");

  await mkdir(path.join(packageRoot, "bin"), { recursive: true });
  await mkdir(path.join(packageRoot, "scripts"), { recursive: true });
  await mkdir(path.join(packageRoot, "skills", "browsey"), { recursive: true });
  await mkdir(path.join(installRoot, "bin"), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(skillRoot, { recursive: true });
  await mkdir(codexSkillRoot, { recursive: true });
  await mkdir(fakeBin, { recursive: true });

  const newBrowsey = path.join(packageRoot, "bin", "browsey");
  await writeFile(
    newBrowsey,
    "#!/usr/bin/env bash\nif [ \"${1:-}\" = \"--version\" ]; then echo 'browsey 9.9.9'; exit 0; fi\nexit 1\n",
  );
  await chmod(newBrowsey, 0o755);
  await writeFile(path.join(packageRoot, "skills", "browsey", "SKILL.md"), "new skill\n");
  await writeFile(path.join(packageRoot, "skills", "browsey", "current.txt"), "current\n");
  await writeFile(
    path.join(packageRoot, "scripts", "migrate-legacy-runtime.mjs"),
    "if (process.env.BROWSEY_TEST_MIGRATION_FAIL === '1') process.exit(23);\n" +
      "process.stdout.write('{\"ok\":true}\\n');\n",
  );

  const oldBrowsey = path.join(installRoot, "bin", "browsey");
  await writeFile(oldBrowsey, "#!/usr/bin/env bash\necho 'browsey old'\n");
  await chmod(oldBrowsey, 0o755);
  await symlink(oldBrowsey, path.join(binDir, "browsey"));
  await writeFile(path.join(installRoot, "known-good.txt"), "known good\n");
  await writeFile(path.join(skillRoot, "SKILL.md"), "old skill\n");
  await writeFile(path.join(skillRoot, "stale.txt"), "stale\n");
  await writeFile(path.join(codexSkillRoot, "SKILL.md"), "old codex skill\n");
  await writeFile(path.join(codexSkillRoot, "stale.txt"), "stale codex\n");

  const fakeAgentBrowser = path.join(root, "fake-agent-browser");
  await writeFile(fakeAgentBrowser, "#!/usr/bin/env bash\nexit 0\n");
  await chmod(fakeAgentBrowser, 0o755);

  const fakeNpm = path.join(fakeBin, "npm");
  await writeFile(
    fakeNpm,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "pack" ]; then
  shift
  pack_destination=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--pack-destination" ]; then
      pack_destination=$2
      shift 2
      continue
    fi
    shift
  done
  tar -czf "$pack_destination/browsey-test.tgz" -C "$BROWSEY_TEST_PACKAGE_SOURCE" package
  echo browsey-test.tgz
  exit 0
fi
if [ "\${1:-}" = "--prefix" ]; then
  install_root=$2
  if [ "\${BROWSEY_TEST_NPM_FAIL_INSTALL:-0}" = "1" ]; then
    echo "simulated npm install failure" >&2
    exit 17
  fi
  mkdir -p "$install_root/node_modules/playwright-core" "$install_root/node_modules/.bin"
  cp "$BROWSEY_TEST_AGENT_BROWSER" "$install_root/node_modules/.bin/agent-browser"
  chmod +x "$install_root/node_modules/.bin/agent-browser"
  exit 0
fi
echo "unexpected fake npm invocation: $*" >&2
exit 18
`,
  );
  await chmod(fakeNpm, 0o755);

  const fakeMv = path.join(fakeBin, "mv");
  await writeFile(
    fakeMv,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${BROWSEY_TEST_MV_FAIL_ACTIVATION:-0}" = "1" ] &&
   [[ "\${1:-}" == */.browsey-install.*/package ]] &&
   [ "\${2:-}" = "$BROWSEY_TEST_INSTALL_ROOT" ]; then
  echo "simulated activation failure" >&2
  exit 19
fi
if [ -n "\${BROWSEY_TEST_MV_FAIL_SKILL_DESTINATION:-}" ] &&
   [[ "\${1:-}" == */.browsey-skill.* ]] &&
   [ "\${2:-}" = "$BROWSEY_TEST_MV_FAIL_SKILL_DESTINATION" ]; then
  echo "simulated skill activation failure" >&2
  exit 20
fi
exec "$BROWSEY_TEST_REAL_MV" "$@"
`,
  );
  await chmod(fakeMv, 0o755);

  const fakeNode = path.join(fakeBin, "node");
  await writeFile(fakeNode, "#!/usr/bin/env bash\nexec \"$BROWSEY_TEST_REAL_NODE\" \"$@\"\n");
  await chmod(fakeNode, 0o755);

  return {
    home,
    packageRoot: path.dirname(packageRoot),
    installRoot,
    binDir,
    skillRoot,
    codexSkillRoot,
    fakeAgentBrowser,
    fakeBin,
  };
}

async function assertKnownGoodFixture(fixture) {
  assert.equal(
    await readFile(path.join(fixture.installRoot, "known-good.txt"), "utf8"),
    "known good\n",
  );
  assert.equal(
    await readlink(path.join(fixture.binDir, "browsey")),
    path.join(fixture.installRoot, "bin", "browsey"),
  );
  assert.equal(await readFile(path.join(fixture.skillRoot, "SKILL.md"), "utf8"), "old skill\n");
  assert.equal(await readFile(path.join(fixture.skillRoot, "stale.txt"), "utf8"), "stale\n");
  assert.equal(
    await readFile(path.join(fixture.codexSkillRoot, "SKILL.md"), "utf8"),
    "old codex skill\n",
  );
  assert.equal(
    await readFile(path.join(fixture.codexSkillRoot, "stale.txt"), "utf8"),
    "stale codex\n",
  );
}

function installerEnv(fixture, extra = {}) {
  return {
    ...process.env,
    HOME: fixture.home,
    CODEX_HOME: path.join(fixture.home, ".codex"),
    PATH: `${fixture.binDir}:${fixture.fakeBin}:${process.env.PATH}`,
    BROWSEY_TEST_PACKAGE_SOURCE: fixture.packageRoot,
    BROWSEY_TEST_AGENT_BROWSER: fixture.fakeAgentBrowser,
    BROWSEY_TEST_INSTALL_ROOT: fixture.installRoot,
    BROWSEY_TEST_REAL_MV: "/bin/mv",
    BROWSEY_TEST_REAL_NODE: process.execPath,
    ...extra,
  };
}

test("shared install keeps the known-good version when staged dependency installation fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-install-failure-"));
  try {
    const fixture = await createInstallerFixture(root);

    await assert.rejects(
      execFileAsync("bash", ["scripts/install-local.sh"], {
        cwd: projectRoot,
        env: installerEnv(fixture, { BROWSEY_TEST_NPM_FAIL_INSTALL: "1" }),
      }),
      /dependency installation failed/,
    );

    await assertKnownGoodFixture(fixture);
    assert.deepEqual(
      (await readdir(path.dirname(fixture.installRoot))).filter((name) =>
        name.startsWith(".browsey-install.") || name.startsWith(".browsey-previous."),
      ),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared install keeps every known-good artifact when legacy runtime migration fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-install-migration-failure-"));
  try {
    const fixture = await createInstallerFixture(root);

    await assert.rejects(
      execFileAsync("bash", ["scripts/install-local.sh"], {
        cwd: projectRoot,
        env: installerEnv(fixture, { BROWSEY_TEST_MIGRATION_FAIL: "1" }),
      }),
      /legacy runtime migration failed/,
    );

    await assertKnownGoodFixture(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("in-place install invokes legacy migration and fails closed before reporting success", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-install-in-place-migration-"));
  try {
    const home = path.join(root, "home");
    const binDir = path.join(home, ".local", "bin");
    const fakeBin = path.join(root, "fake-bin");
    const runtimeHome = path.join(root, "browsey-home");
    const runDir = path.join(runtimeHome, "run");
    const migrationLog = path.join(root, "migration-args.txt");
    await mkdir(binDir, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(runDir, "local.pid"), `${process.pid}\n`, { mode: 0o600 });
    await writeFile(path.join(runDir, "local.sock"), "not-a-socket\n", { mode: 0o600 });

    const nodeWrapper = path.join(fakeBin, "node");
    await writeFile(
      nodeWrapper,
      `#!/usr/bin/env bash
if [[ "\${1:-}" == */scripts/migrate-legacy-runtime.mjs ]]; then
  printf '%s\n' "$*" > "$BROWSEY_TEST_MIGRATION_LOG"
fi
exec "$BROWSEY_TEST_REAL_NODE" "$@"
`,
    );
    await chmod(nodeWrapper, 0o755);

    await assert.rejects(
      execFileAsync("bash", ["scripts/install-local.sh"], {
        cwd: projectRoot,
        env: {
          ...process.env,
          HOME: home,
          CLAUDE_SANDBOX: "0",
          BROWSEY_HOME: runtimeHome,
          BROWSEY_BIN_DIR: binDir,
          BROWSEY_TEST_MIGRATION_LOG: migrationLog,
          BROWSEY_TEST_REAL_NODE: process.execPath,
          PATH: `${binDir}:${fakeBin}:${process.env.PATH}`,
        },
      }),
      /legacy runtime migration failed/,
    );

    assert.equal(
      await readFile(migrationLog, "utf8"),
      `${path.join(projectRoot, "scripts", "migrate-legacy-runtime.mjs")} ` +
        `--browsey-home ${runtimeHome} --installed-root ${projectRoot} ` +
        "--allow-legacy-version-mismatch\n",
    );
    await assert.rejects(access(path.join(binDir, "browsey")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failure before the first skill replacement rolls back without empty-array errors", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-install-pre-skill-failure-"));
  try {
    const fixture = await createInstallerFixture(root);

    await assert.rejects(
      execFileAsync("bash", ["scripts/install-local.sh"], {
        cwd: projectRoot,
        env: installerEnv(fixture, { BROWSEY_TEST_NPM_FAIL_INSTALL: "1" }),
      }),
      (error) => {
        assert.match(error.stderr, /dependency installation failed/);
        assert.doesNotMatch(error.stderr, /unbound variable/i);
        return true;
      },
    );

    await assertKnownGoodFixture(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("in-place install succeeds with no Claude or Codex skill catalog", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-install-empty-catalog-"));
  try {
    const home = path.join(root, "home");
    const binDir = path.join(home, ".local", "bin");
    await mkdir(binDir, { recursive: true });

    const result = await execFileAsync("bash", ["scripts/install-local.sh"], {
      cwd: projectRoot,
      env: {
        ...process.env,
        HOME: home,
        CLAUDE_SANDBOX: "0",
        CODEX_HOME: path.join(home, ".codex"),
        BROWSEY_HOME: path.join(root, "browsey-home"),
        BROWSEY_BIN_DIR: binDir,
        PATH: `${binDir}:${process.env.PATH}`,
      },
    });

    assert.match(result.stdout, /installed browsey/);
    assert.doesNotMatch(result.stdout, /installed Browsey skill/);
    await access(path.join(binDir, "browsey"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared install restores the known-good version when atomic activation fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-install-rollback-"));
  try {
    const fixture = await createInstallerFixture(root);

    await assert.rejects(
      execFileAsync("bash", ["scripts/install-local.sh"], {
        cwd: projectRoot,
        env: installerEnv(fixture, { BROWSEY_TEST_MV_FAIL_ACTIVATION: "1" }),
      }),
      /simulated activation failure/,
    );

    await assertKnownGoodFixture(fixture);
    assert.deepEqual(
      (await readdir(path.dirname(fixture.installRoot))).filter((name) =>
        name.startsWith(".browsey-install.") || name.startsWith(".browsey-previous."),
      ),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared install rolls back package, link, and both skill catalogs when a skill activation fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-install-skill-rollback-"));
  try {
    const fixture = await createInstallerFixture(root);

    await assert.rejects(
      execFileAsync("bash", ["scripts/install-local.sh"], {
        cwd: projectRoot,
        env: installerEnv(fixture, {
          BROWSEY_TEST_MV_FAIL_SKILL_DESTINATION: fixture.codexSkillRoot,
        }),
      }),
      /simulated skill activation failure/,
    );

    await assertKnownGoodFixture(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared install rolls back every activated artifact when PATH validation fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-install-path-rollback-"));
  try {
    const fixture = await createInstallerFixture(root);
    const rogueBrowsey = path.join(fixture.fakeBin, "browsey");
    await writeFile(rogueBrowsey, "#!/usr/bin/env bash\necho rogue\n");
    await chmod(rogueBrowsey, 0o755);

    await assert.rejects(
      execFileAsync("bash", ["scripts/install-local.sh"], {
        cwd: projectRoot,
        env: installerEnv(fixture, {
          PATH: `${fixture.fakeBin}:${process.env.PATH}`,
        }),
      }),
      /PATH still resolves a different executable/,
    );

    await assertKnownGoodFixture(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared install rolls back every activated artifact when PATH cannot resolve browsey", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-install-path-empty-rollback-"));
  try {
    const fixture = await createInstallerFixture(root);

    await assert.rejects(
      execFileAsync("bash", ["scripts/install-local.sh"], {
        cwd: projectRoot,
        env: installerEnv(fixture, {
          PATH: `${fixture.fakeBin}:/usr/bin:/bin`,
        }),
      }),
      /PATH does not resolve browsey/,
    );

    await assertKnownGoodFixture(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared install activates a complete staged version and replaces skill catalogs convergently", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-install-success-"));
  try {
    const fixture = await createInstallerFixture(root);

    await execFileAsync("bash", ["scripts/install-local.sh"], {
      cwd: projectRoot,
      env: installerEnv(fixture),
    });

    await assert.rejects(access(path.join(fixture.installRoot, "known-good.txt")));
    await access(path.join(fixture.installRoot, "node_modules", "playwright-core"));
    await access(path.join(fixture.installRoot, "node_modules", ".bin", "agent-browser"));
    assert.equal(await readFile(path.join(fixture.skillRoot, "SKILL.md"), "utf8"), "new skill\n");
    assert.equal(await readFile(path.join(fixture.skillRoot, "current.txt"), "utf8"), "current\n");
    await assert.rejects(access(path.join(fixture.skillRoot, "stale.txt")));
    assert.equal(
      await readFile(path.join(fixture.codexSkillRoot, "SKILL.md"), "utf8"),
      "new skill\n",
    );
    assert.equal(
      await readFile(path.join(fixture.codexSkillRoot, "current.txt"), "utf8"),
      "current\n",
    );
    await assert.rejects(access(path.join(fixture.codexSkillRoot, "stale.txt")));
    assert.deepEqual(
      (await readdir(path.dirname(fixture.skillRoot))).filter((name) =>
        name.startsWith(".browsey-skill.") || name.startsWith(".browsey-skill-previous."),
      ),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
