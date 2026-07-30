import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  realpath,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const CONFIG_DIRECTORY = ".browsey";
const CONFIG_NAME = "config.json";
const CONFIG_TEXT = '{\n  "schema_version": 1\n}\n';

export class BrowseyProjectError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "BrowseyProjectError";
    this.code = code;
  }
}

export async function findBrowseyProjectRoot(startDirectory, options = {}) {
  const lexicalStart = path.resolve(startDirectory ?? process.cwd());
  const lexicalHome = path.resolve(options.home_directory ?? homedir());
  const start = await existingDirectory(lexicalStart);
  const home = await canonicalHome(lexicalHome);
  const machineState = await canonicalPath(path.join(home, CONFIG_DIRECTORY));
  if (
    isWithinPath(path.join(lexicalHome, CONFIG_DIRECTORY), lexicalStart) ||
    isWithinPath(machineState, start)
  ) {
    return null;
  }

  for (const directory of ancestors(start)) {
    if (directory === home) return null;

    const boundary = await inspectBrowseyBoundary(directory);
    if (boundary?.kind === "valid") return publicProject(boundary);
    if (boundary?.kind === "incomplete") {
      throw projectError(
        "project_config_missing",
        `Browsey project config is missing: ${boundary.config_path}`,
      );
    }

    if (await inspectGitBoundary(directory)) return null;
  }
  return null;
}

export async function initializeBrowseyProject(startDirectory, options = {}) {
  const lexicalStart = path.resolve(startDirectory ?? process.cwd());
  const lexicalHome = path.resolve(options.home_directory ?? homedir());
  const start = await existingDirectory(lexicalStart);
  const home = await canonicalHome(lexicalHome);
  const machineState = await canonicalPath(path.join(home, CONFIG_DIRECTORY));
  if (
    start === home ||
    isWithinPath(path.join(lexicalHome, CONFIG_DIRECTORY), lexicalStart) ||
    isWithinPath(machineState, start)
  ) {
    throw projectError(
      "project_home_reserved",
      `${path.join(home, CONFIG_DIRECTORY)} is reserved for machine-local Browsey state.`,
    );
  }

  let nearestPackage = null;
  let target = null;
  for (const directory of ancestors(start)) {
    if (directory === home) break;

    const boundary = await inspectBrowseyBoundary(directory);
    if (boundary?.kind === "valid") {
      return { ...publicProject(boundary), created: false };
    }
    if (boundary?.kind === "incomplete") {
      target = boundary;
      break;
    }

    if (await inspectGitBoundary(directory)) {
      target = projectPaths(directory);
      break;
    }
    if (nearestPackage === null && await isRegularFile(path.join(directory, "package.json"))) {
      nearestPackage = directory;
    }
  }

  if (target === null) target = projectPaths(nearestPackage ?? start);
  if (target.project_root === home) {
    throw projectError(
      "project_home_reserved",
      `${path.join(home, CONFIG_DIRECTORY)} is reserved for machine-local Browsey state.`,
    );
  }
  return createProjectConfig(target);
}

export async function resolveBrowseyProjectPath(inputPath, options = {}) {
  if (typeof inputPath !== "string" || inputPath === "") {
    throw new TypeError("inputPath must be a non-empty string.");
  }
  if (path.isAbsolute(inputPath)) {
    return { path: inputPath, project_root: null };
  }

  const cwd = await existingDirectory(options.cwd ?? process.cwd());
  const project = await findBrowseyProjectRoot(cwd, options);
  const base = project?.project_root ?? cwd;
  return {
    path: path.resolve(base, inputPath),
    project_root: project?.project_root ?? null,
  };
}

async function createProjectConfig(target) {
  await ensureConfigDirectory(target.project_root);

  const current = await inspectBrowseyBoundary(target.project_root);
  if (current?.kind === "valid") {
    return { ...publicProject(current), created: false };
  }
  if (current?.kind !== "incomplete") {
    throw projectError(
      "project_init_conflict",
      `Could not initialize Browsey at ${target.project_root}.`,
    );
  }

  const temporaryPath = path.join(
    current.browsey_directory,
    `.config.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporaryPath, CONFIG_TEXT, { flag: "wx", mode: 0o644 });
    try {
      await link(temporaryPath, current.config_path);
      return { ...publicProject(current), created: true };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const winner = await inspectBrowseyBoundary(target.project_root);
      if (winner?.kind !== "valid") {
        throw projectError(
          "project_init_conflict",
          `Browsey project config was created concurrently but is invalid: ${current.config_path}`,
          { cause: error },
        );
      }
      return { ...publicProject(winner), created: false };
    }
  } catch (error) {
    if (error instanceof BrowseyProjectError) throw error;
    throw projectError(
      "project_init_failed",
      `Could not create Browsey project config: ${target.config_path}`,
      { cause: error },
    );
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

async function ensureConfigDirectory(projectRoot) {
  const directory = path.join(projectRoot, CONFIG_DIRECTORY);
  const current = await safeLstat(directory);
  if (current !== null) {
    assertSafeDirectory(current, directory);
    return;
  }

  try {
    await mkdir(directory, { mode: 0o755 });
  } catch (error) {
    if (error?.code !== "EEXIST") {
      throw projectError(
        "project_init_failed",
        `Could not create Browsey project directory: ${directory}`,
        { cause: error },
      );
    }
    const raced = await safeLstat(directory);
    assertSafeDirectory(raced, directory);
  }
}

async function inspectBrowseyBoundary(projectRoot) {
  const locations = projectPaths(projectRoot);
  const directoryEntry = await safeLstat(locations.browsey_directory);
  if (directoryEntry === null) return null;
  assertSafeDirectory(directoryEntry, locations.browsey_directory);

  const configEntry = await safeLstat(locations.config_path);
  if (configEntry === null) return { kind: "incomplete", ...locations };
  if (configEntry.isSymbolicLink()) {
    throw projectError(
      "project_config_symlink",
      `Browsey project config must not be a symlink: ${locations.config_path}`,
    );
  }
  if (!configEntry.isFile()) {
    throw projectError(
      "project_init_conflict",
      `Browsey project config must be a regular file: ${locations.config_path}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(await readFile(locations.config_path, "utf8"));
  } catch (error) {
    throw projectError(
      "project_config_invalid",
      `Browsey project config is not valid JSON: ${locations.config_path}`,
      { cause: error },
    );
  }
  validateConfig(parsed, locations.config_path);
  return { kind: "valid", ...locations };
}

function validateConfig(value, configPath) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw projectError(
      "project_config_invalid",
      `Browsey project config must be an object: ${configPath}`,
    );
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "schema_version") {
    throw projectError(
      "project_config_invalid",
      `Browsey project config supports only schema_version: ${configPath}`,
    );
  }
  if (value.schema_version !== 1) {
    throw projectError(
      "project_config_unsupported",
      `Unsupported Browsey project schema version: ${String(value.schema_version)}`,
    );
  }
}

async function inspectGitBoundary(directory) {
  const marker = path.join(directory, ".git");
  const entry = await safeLstat(marker);
  if (entry === null) return false;
  if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
    throw projectError(
      "project_git_invalid",
      `Git project marker must be a regular file or directory: ${marker}`,
    );
  }
  return true;
}

async function isRegularFile(filePath) {
  const entry = await safeLstat(filePath);
  return entry?.isFile() === true && !entry.isSymbolicLink();
}

function assertSafeDirectory(entry, directory) {
  if (entry?.isSymbolicLink()) {
    throw projectError(
      "project_config_symlink",
      `Browsey project directory must not be a symlink: ${directory}`,
    );
  }
  if (!entry?.isDirectory()) {
    throw projectError(
      "project_init_conflict",
      `Browsey project path must be a directory: ${directory}`,
    );
  }
}

async function existingDirectory(directory) {
  const absolute = path.resolve(directory ?? process.cwd());
  let canonical;
  try {
    canonical = await realpath(absolute);
    if (!(await stat(canonical)).isDirectory()) {
      throw projectError(
        "project_directory_invalid",
        `Browsey project path is not a directory: ${absolute}`,
      );
    }
  } catch (error) {
    if (error instanceof BrowseyProjectError) throw error;
    throw projectError(
      "project_directory_invalid",
      `Browsey project directory does not exist or is unreadable: ${absolute}`,
      { cause: error },
    );
  }
  return canonical;
}

async function canonicalHome(value) {
  const home = path.resolve(value ?? homedir());
  return canonicalPath(home);
}

async function canonicalPath(value) {
  try {
    return await realpath(value);
  } catch {
    return path.resolve(value);
  }
}

function* ancestors(start) {
  let current = start;
  while (true) {
    yield current;
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function isWithinPath(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    )
  );
}

function projectPaths(projectRoot) {
  const browseyDirectory = path.join(projectRoot, CONFIG_DIRECTORY);
  return {
    project_root: projectRoot,
    browsey_directory: browseyDirectory,
    config_path: path.join(browseyDirectory, CONFIG_NAME),
  };
}

function publicProject(project) {
  return {
    project_root: project.project_root,
    config_path: project.config_path,
  };
}

async function safeLstat(filePath) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw projectError(
      "project_filesystem_failed",
      `Could not inspect project path: ${filePath}`,
      { cause: error },
    );
  }
}

function projectError(code, message, options = {}) {
  return new BrowseyProjectError(code, message, options);
}
