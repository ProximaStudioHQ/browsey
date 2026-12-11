import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BrowseyProjectError,
  findBrowseyProjectRoot,
  initializeBrowseyProject,
  resolveBrowseyProjectPath,
} from "../../src/core/project.mjs";

const CONFIG = '{\n  "schema_version": 1\n}\n';

async function withTempDirectory(fn) {
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), "browsey-project-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeConfig(root, contents = CONFIG) {
  await mkdir(path.join(root, ".browsey"), { recursive: true });
  await writeFile(path.join(root, ".browsey", "config.json"), contents);
}

test("discovers the nearest exact closed project marker", async () => {
  await withTempDirectory(async (root) => {
    const outer = path.join(root, "outer");
    const inner = path.join(outer, "packages", "app");
    await writeConfig(outer);
    await writeConfig(path.join(outer, "packages"));
    await mkdir(inner, { recursive: true });

    assert.deepEqual(await findBrowseyProjectRoot(inner), {
      project_root: path.join(outer, "packages"),
      config_path: path.join(outer, "packages", ".browsey", "config.json"),
    });
  });
});

test("rejects malformed, non-object, unknown-field, and unsupported nearest markers", async () => {
  const cases = [
    ["malformed", "{ nope", "project_config_invalid"],
    ["array", "[]\n", "project_config_invalid"],
    ["unknown", '{"schema_version":1,"provider":"local"}\n', "project_config_invalid"],
    ["unsupported", '{"schema_version":2}\n', "project_config_unsupported"],
  ];

  for (const [name, contents, code] of cases) {
    await withTempDirectory(async (root) => {
      const outer = path.join(root, "outer");
      const inner = path.join(outer, "inner");
      await writeConfig(outer);
      await writeConfig(inner, contents);

      await assert.rejects(
        findBrowseyProjectRoot(inner),
        (error) =>
          error instanceof BrowseyProjectError &&
          error.code === code,
        name,
      );
    });
  }
});

test("a config-less boundary fails runtime discovery instead of falling through", async () => {
  await withTempDirectory(async (root) => {
    const outer = path.join(root, "outer");
    const inner = path.join(outer, "inner");
    await writeConfig(outer);
    await mkdir(path.join(inner, ".browsey"), { recursive: true });

    await assert.rejects(
      findBrowseyProjectRoot(inner),
      (error) =>
        error instanceof BrowseyProjectError &&
        error.code === "project_config_missing",
    );
  });
});

test("runtime discovery never inherits a marker from outside a nested git checkout", async () => {
  await withTempDirectory(async (root) => {
    const nestedRepository = path.join(root, "parent", "vendor");
    const nested = path.join(nestedRepository, "src");
    await writeConfig(path.join(root, "parent"));
    await mkdir(path.join(nestedRepository, ".git"), { recursive: true });
    await mkdir(nested);

    assert.equal(await findBrowseyProjectRoot(nested), null);
  });
});

test("initializes the enclosing git checkout from a nested directory", async () => {
  await withTempDirectory(async (root) => {
    const nested = path.join(root, "packages", "app");
    await mkdir(path.join(root, ".git"));
    await mkdir(nested, { recursive: true });

    const result = await initializeBrowseyProject(nested);

    assert.equal(result.project_root, root);
    assert.equal(result.created, true);
    assert.equal(await readFile(result.config_path, "utf8"), CONFIG);
  });
});

test("treats a linked-worktree .git file as a local boundary without following it", async () => {
  await withTempDirectory(async (root) => {
    const mainCheckout = path.join(root, "main");
    const worktree = path.join(root, "linked");
    const nested = path.join(worktree, "packages", "app");
    await mkdir(path.join(mainCheckout, ".git"), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(
      path.join(worktree, ".git"),
      `gitdir: ${path.join(mainCheckout, ".git", "worktrees", "linked")}\n`,
    );

    const result = await initializeBrowseyProject(nested);

    assert.equal(result.project_root, worktree);
    assert.equal(await readFile(result.config_path, "utf8"), CONFIG);
    await assert.rejects(lstat(path.join(mainCheckout, ".browsey")));
  });
});

test("git beats a nearer package, while package and starting-directory fallbacks work", async () => {
  await withTempDirectory(async (root) => {
    const repository = path.join(root, "repo");
    const packageDirectory = path.join(repository, "packages", "app");
    await mkdir(path.join(repository, ".git"), { recursive: true });
    await mkdir(packageDirectory, { recursive: true });
    await writeFile(path.join(packageDirectory, "package.json"), "{}\n");
    assert.equal(
      (await initializeBrowseyProject(packageDirectory)).project_root,
      repository,
    );

    const packageOnly = path.join(root, "package-only");
    const packageNested = path.join(packageOnly, "src");
    await mkdir(packageNested, { recursive: true });
    await writeFile(path.join(packageOnly, "package.json"), "{}\n");
    assert.equal(
      (await initializeBrowseyProject(packageNested)).project_root,
      packageOnly,
    );

    const plain = path.join(root, "plain");
    await mkdir(plain);
    assert.equal((await initializeBrowseyProject(plain)).project_root, plain);
  });
});

test("a valid ancestor is idempotent and a config-less boundary is completed", async () => {
  await withTempDirectory(async (root) => {
    const initialized = path.join(root, "initialized");
    const nested = path.join(initialized, "nested");
    await writeConfig(initialized);
    await mkdir(nested);

    const before = await readFile(path.join(initialized, ".browsey", "config.json"));
    const reused = await initializeBrowseyProject(nested);
    const after = await readFile(path.join(initialized, ".browsey", "config.json"));
    assert.equal(reused.created, false);
    assert.deepEqual(after, before);

    const incomplete = path.join(root, "incomplete");
    await mkdir(path.join(incomplete, ".browsey"), { recursive: true });
    const completed = await initializeBrowseyProject(incomplete);
    assert.equal(completed.project_root, incomplete);
    assert.equal(completed.created, true);
  });
});

test("symlinked project state fails closed without touching its target", async () => {
  await withTempDirectory(async (root) => {
    const outside = path.join(root, "outside");
    const project = path.join(root, "project");
    await mkdir(outside);
    await mkdir(project);
    await symlink(outside, path.join(project, ".browsey"));

    await assert.rejects(
      initializeBrowseyProject(project),
      (error) =>
        error instanceof BrowseyProjectError &&
        error.code === "project_config_symlink",
    );
    await assert.rejects(lstat(path.join(outside, "config.json")));

    const second = path.join(root, "second");
    const target = path.join(outside, "target.json");
    await mkdir(path.join(second, ".browsey"), { recursive: true });
    await writeFile(target, CONFIG);
    await symlink(target, path.join(second, ".browsey", "config.json"));
    await assert.rejects(
      initializeBrowseyProject(second),
      (error) =>
        error instanceof BrowseyProjectError &&
        error.code === "project_config_symlink",
    );
    assert.equal(await readFile(target, "utf8"), CONFIG);
  });
});

test("concurrent initialization has one creator and one idempotent success", async () => {
  await withTempDirectory(async (root) => {
    const [left, right] = await Promise.all([
      initializeBrowseyProject(root),
      initializeBrowseyProject(root),
    ]);

    assert.deepEqual([left.created, right.created].sort(), [false, true]);
    assert.equal(await readFile(path.join(root, ".browsey", "config.json"), "utf8"), CONFIG);
  });
});

test("resolves only relative paths through an explicit project marker", async () => {
  await withTempDirectory(async (root) => {
    const project = path.join(root, "project");
    const nested = path.join(project, "packages", "app");
    await writeConfig(project);
    await mkdir(nested, { recursive: true });

    assert.deepEqual(
      await resolveBrowseyProjectPath("verify/smoke.suite.json", { cwd: nested }),
      {
        path: path.join(project, "verify", "smoke.suite.json"),
        project_root: project,
      },
    );

    const absolute = path.join(root, "absolute.suite.json");
    await writeConfig(nested, "{ bad");
    assert.deepEqual(
      await resolveBrowseyProjectPath(absolute, { cwd: nested }),
      { path: absolute, project_root: null },
    );
  });
});

test("marker-free relative paths preserve cwd behavior", async () => {
  await withTempDirectory(async (root) => {
    assert.deepEqual(
      await resolveBrowseyProjectPath("../verify/smoke.suite.json", { cwd: root }),
      {
        path: path.resolve(root, "../verify/smoke.suite.json"),
        project_root: null,
      },
    );
  });
});

test("the home Browsey namespace is never a project root", async () => {
  await withTempDirectory(async (home) => {
    const nested = path.join(home, "work");
    const machineState = path.join(home, ".browsey");
    const machineStateChild = path.join(machineState, "work");
    await writeConfig(home);
    await mkdir(nested);
    await mkdir(machineStateChild, { recursive: true });

    assert.equal(
      await findBrowseyProjectRoot(nested, { home_directory: home }),
      null,
    );
    assert.equal(
      await findBrowseyProjectRoot(machineStateChild, { home_directory: home }),
      null,
    );
    await assert.rejects(
      initializeBrowseyProject(home, { home_directory: home }),
      (error) =>
        error instanceof BrowseyProjectError &&
        error.code === "project_home_reserved",
    );
    await assert.rejects(
      initializeBrowseyProject(machineStateChild, { home_directory: home }),
      (error) =>
        error instanceof BrowseyProjectError &&
        error.code === "project_home_reserved",
    );
    await assert.rejects(lstat(path.join(machineStateChild, ".browsey")));
  });
});

test("the home Browsey namespace remains reserved through symlinks", async () => {
  await withTempDirectory(async (root) => {
    const home = path.join(root, "home");
    const outside = path.join(root, "machine-state");
    const machineStateChild = path.join(outside, "work");
    await mkdir(home);
    await mkdir(machineStateChild, { recursive: true });
    await symlink(outside, path.join(home, ".browsey"));
    const lexicalStart = path.join(home, ".browsey", "work");

    assert.equal(
      await findBrowseyProjectRoot(lexicalStart, { home_directory: home }),
      null,
    );
    await assert.rejects(
      initializeBrowseyProject(lexicalStart, { home_directory: home }),
      (error) =>
        error instanceof BrowseyProjectError &&
        error.code === "project_home_reserved",
    );
    await assert.rejects(lstat(path.join(machineStateChild, ".browsey")));
  });
});
