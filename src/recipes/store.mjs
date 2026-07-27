import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { browseyRoot } from "../core/artifacts.mjs";
import {
  reclaimStaleFileLock,
  releaseOwnedFileLock,
} from "../core/file-lock.mjs";
import { createValidationId } from "../core/ids.mjs";
import { assertValidRecipe, computeRecipeDigest } from "./schema.mjs";

const RECIPE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REGISTRY_SCHEMA_VERSION = 1;
const LOCK_STALE_MS = 30_000;
const LOCK_ATTEMPTS = 100;
const LOCK_WAIT_MS = 10;

export function createFileRecipeStore(options = {}) {
  const root = options.root ?? path.join(browseyRoot(options.context ?? options), "recipes");
  const now = options.now ?? (() => new Date());
  const idFactory = options.idFactory ?? randomUUID;
  const registryWriter = options.registryWriter ?? writeRegistry;

  return Object.freeze({
    kind: "file",
    root,
    createCandidate: (draft) => withRecipeLock(root, draft?.recipe_id, options, async () => {
      const recipeId = assertRecipeId(draft?.recipe_id);
      const registry = await readRegistry(root, recipeId) ?? createRegistry(recipeId, now);
      return createCandidateLocked({
        root,
        recipeId,
        draft,
        registry,
        registryWriter,
        now,
      });
    }),

    inspect: async (recipeId, inspectOptions = {}) => {
      const id = assertRecipeId(recipeId);
      const registry = await requireRegistry(root, id);
      const version = inspectOptions.version ?? registry.active_version;
      if (version === null) throw new Error(`Recipe ${id} has no active recipe version.`);
      assertVersion(version);
      const versionState = registry.versions[String(version)];
      if (!versionState) throw new Error(`Recipe ${id} version ${version} does not exist.`);
      const recipe = await readVerifiedRecipe(
        root,
        id,
        version,
        versionState.digest,
      );
      return {
        recipe,
        lifecycle: versionState.state,
        active_version: registry.active_version,
        last_validation_id: versionState.last_validation_id,
      };
    },

    list: async () => {
      await ensurePrivateDirectory(root);
      const entries = await readdir(root, { withFileTypes: true });
      const output = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || !RECIPE_ID.test(entry.name)) continue;
        const registry = await readRegistry(root, entry.name);
        if (!registry) continue;
        output.push({
          recipe_id: registry.recipe_id,
          active_version: registry.active_version,
          versions: Object.keys(registry.versions).map(Number).sort((a, b) => a - b),
          updated_at: registry.updated_at,
        });
      }
      return output.sort((a, b) => a.recipe_id.localeCompare(b.recipe_id));
    },

    recordValidation: (input) => withRecipeLock(root, input?.recipe_id, options, async () => {
      const recipeId = assertRecipeId(input?.recipe_id);
      assertVersion(input?.recipe_version);
      const registry = await requireRegistry(root, recipeId);
      const state = registry.versions[String(input.recipe_version)];
      if (!state) throw new Error("Validation references an unknown recipe version.");
      if (state.digest !== input.recipe_digest) {
        throw new Error("Validation recipe digest does not match the immutable version.");
      }
      const activeVersionAtValidation = validationActiveVersion(input);

      const validationId = createValidationId(idFactory);
      const success = input.receipt?.ok === true &&
        input.receipt?.status === "acquisition_complete";
      const record = {
        schema_version: 1,
        validation_id: validationId,
        recipe_id: recipeId,
        recipe_version: input.recipe_version,
        recipe_digest: input.recipe_digest,
        provider: requiredString(input.provider, "provider"),
        active_version_at_validation: activeVersionAtValidation,
        run_id: nullableString(input.receipt?.run_id),
        receipt_digest: digestJson(input.receipt ?? null),
        success,
        validated_at: isoNow(now),
      };
      const validationPath = recipeValidationPath(root, recipeId, validationId);
      await ensurePrivateDirectory(path.dirname(validationPath));
      await writeExclusiveJson(validationPath, record);
      state.last_validation_id = validationId;
      registry.updated_at = isoNow(now);
      await registryWriter(root, recipeId, registry);
      return clone(record);
    }),

    activate: (input) => activateVersion({
      root,
      input,
      options,
      now,
      registryWriter,
      requireFresh: false,
    }),

    rollback: (input) => activateVersion({
      root,
      input,
      options,
      now,
      registryWriter,
      requireFresh: true,
    }),

    retire: (input) => withRecipeLock(root, input?.recipe_id, options, async () => {
      const recipeId = assertRecipeId(input?.recipe_id);
      const registry = await requireRegistry(root, recipeId);
      assertExpectedActive(input, registry.active_version);
      if (registry.active_version === null) {
        throw new Error(`Recipe ${recipeId} has no active recipe version.`);
      }
      registry.versions[String(registry.active_version)].state = "retired";
      registry.active_version = null;
      registry.updated_at = isoNow(now);
      await registryWriter(root, recipeId, registry);
      return clone(registry);
    }),
  });
}

async function activateVersion({
  root,
  input,
  options,
  now,
  registryWriter,
  requireFresh,
}) {
  return withRecipeLock(root, input?.recipe_id, options, async () => {
    const recipeId = assertRecipeId(input?.recipe_id);
    assertVersion(input?.recipe_version);
    const registry = await requireRegistry(root, recipeId);
    assertExpectedActive(input, registry.active_version);
    const target = registry.versions[String(input.recipe_version)];
    if (!target) throw new Error("Activation references an unknown recipe version.");
    if (target.state === "retired") throw new Error("A retired recipe version cannot be activated.");

    const validationId = requiredString(input.validation_id, "validation_id");
    const validation = await readValidation(root, recipeId, validationId);
    if (!validation) throw new Error("Activation requires a validation record.");
    if (
      validation.recipe_id !== recipeId ||
      validation.recipe_version !== input.recipe_version ||
      validation.recipe_digest !== target.digest
    ) {
      throw new Error("Activation validation is not bound to the exact recipe digest.");
    }
    if (validation.success !== true) {
      throw new Error("Activation requires a successful validation.");
    }
    if (validation.active_version_at_validation !== input.expected_active_version) {
      throw new Error(
        requireFresh
          ? "Rollback requires a fresh validation against the current active version."
          : "Activation validation is stale for the current active version.",
      );
    }

    const oldActive = registry.active_version;
    if (oldActive !== null && oldActive !== input.recipe_version) {
      registry.versions[String(oldActive)].state = "superseded";
    }
    target.state = "active";
    target.last_validation_id = validationId;
    registry.active_version = input.recipe_version;
    registry.updated_at = isoNow(now);
    await registryWriter(root, recipeId, registry);
    return clone(registry);
  });
}

async function createCandidateLocked({
  root,
  recipeId,
  draft,
  registry,
  registryWriter,
  now,
}) {
  for (;;) {
    const version = registry.next_version;
    const recipe = candidateRecipe(draft, version);
    const versionPath = recipeVersionPath(root, recipeId, version);
    await ensurePrivateDirectory(path.dirname(versionPath));

    const orphan = await readOptionalJson(versionPath);
    if (orphan !== null) {
      const recovered = verifyRecipeArtifact(orphan, recipeId, version);
      registerCandidate(registry, recovered, now);
      await registryWriter(root, recipeId, registry);
      if (recovered.digest === recipe.digest) return clone(recovered);
      continue;
    }

    await writeExclusiveJson(versionPath, recipe);
    registerCandidate(registry, recipe, now);
    await registryWriter(root, recipeId, registry);
    return clone(recipe);
  }
}

function candidateRecipe(draft, version) {
  const recipe = {
    ...draft,
    recipe_version: version,
  };
  recipe.digest = computeRecipeDigest(recipe);
  assertValidRecipe(recipe);
  return recipe;
}

function registerCandidate(registry, recipe, now) {
  registry.versions[String(recipe.recipe_version)] = {
    state: "candidate",
    digest: recipe.digest,
    created_at: isoNow(now),
    last_validation_id: null,
  };
  registry.next_version = recipe.recipe_version + 1;
  registry.updated_at = isoNow(now);
}

async function readVerifiedRecipe(root, recipeId, version, registryDigest) {
  const recipe = await readJson(recipeVersionPath(root, recipeId, version));
  const verified = verifyRecipeArtifact(recipe, recipeId, version);
  if (verified.digest !== registryDigest) {
    throw new Error("Recipe artifact digest does not match the registry.");
  }
  return verified;
}

function verifyRecipeArtifact(recipe, recipeId, version) {
  const verified = assertValidRecipe(recipe);
  if (
    verified.recipe_id !== recipeId ||
    verified.recipe_version !== version
  ) {
    throw new Error("Recipe artifact identity does not match its storage path.");
  }
  return verified;
}

async function readOptionalJson(filePath) {
  try {
    return await readJson(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function assertExpectedActive(input, actual) {
  if (!Object.hasOwn(input ?? {}, "expected_active_version")) {
    throw new TypeError("expected_active_version is required.");
  }
  const expected = input.expected_active_version;
  if (expected !== null) assertVersion(expected);
  if (expected !== actual) {
    throw new Error("The active version changed before this lifecycle update.");
  }
}

function validationActiveVersion(input) {
  if (!Object.hasOwn(input ?? {}, "active_version_at_validation")) {
    throw new TypeError("active_version_at_validation is required.");
  }
  const version = input.active_version_at_validation;
  if (version !== null) assertVersion(version);
  return version;
}

function createRegistry(recipeId, now) {
  const timestamp = isoNow(now);
  return {
    schema_version: REGISTRY_SCHEMA_VERSION,
    recipe_id: recipeId,
    next_version: 1,
    active_version: null,
    versions: {},
    created_at: timestamp,
    updated_at: timestamp,
  };
}

async function readRegistry(root, recipeId) {
  try {
    const value = await readJson(recipeRegistryPath(root, recipeId));
    validateRegistry(value, recipeId);
    return value;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function requireRegistry(root, recipeId) {
  const registry = await readRegistry(root, recipeId);
  if (!registry) throw new Error(`Recipe ${recipeId} does not exist.`);
  return registry;
}

function validateRegistry(value, recipeId) {
  if (
    !isPlainObject(value) ||
    value.schema_version !== REGISTRY_SCHEMA_VERSION ||
    value.recipe_id !== recipeId ||
    !Number.isInteger(value.next_version) ||
    value.next_version < 1 ||
    !isPlainObject(value.versions)
  ) {
    throw new Error("Recipe registry is malformed.");
  }
}

async function writeRegistry(root, recipeId, registry) {
  const destination = recipeRegistryPath(root, recipeId);
  await ensurePrivateDirectory(path.dirname(destination));
  await writeAtomicJson(destination, registry);
}

async function readValidation(root, recipeId, validationId) {
  if (!/^val_[a-z0-9]+$/.test(validationId)) return null;
  try {
    return await readJson(recipeValidationPath(root, recipeId, validationId));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function withRecipeLock(root, recipeId, options, callback) {
  const id = assertRecipeId(recipeId);
  const directory = path.join(root, id);
  await ensurePrivateDirectory(directory);
  const lockPath = path.join(directory, ".registry.lock");
  const nowMs = options.lockNow ?? Date.now;
  const delay = options.lockDelay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const staleMs = options.lockStaleMs ?? LOCK_STALE_MS;
  const owner = `${process.pid}:${randomUUID()}`;
  let handle = null;

  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      handle = await open(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (await reclaimStaleFileLock(lockPath, {
        staleMs,
        now: nowMs,
      })) continue;
      await delay(LOCK_WAIT_MS);
    }
  }
  if (!handle) throw new Error(`Timed out acquiring the Recipe registry lock for ${id}.`);

  try {
    await handle.writeFile(`${JSON.stringify({
      owner,
      pid: process.pid,
      created_at: new Date(nowMs()).toISOString(),
    })}\n`);
    await handle.sync();
    return await callback();
  } finally {
    await handle.close().catch(() => {});
    await releaseOwnedFileLock(lockPath, owner);
  }
}

export function recipeRegistryPath(root, recipeId) {
  return path.join(root, assertRecipeId(recipeId), "registry.json");
}

export function recipeVersionPath(root, recipeId, version) {
  assertVersion(version);
  return path.join(root, assertRecipeId(recipeId), "versions", `${version}.json`);
}

export function recipeValidationPath(root, recipeId, validationId) {
  if (!/^val_[a-z0-9]+$/.test(validationId)) throw new TypeError("Invalid validation_id.");
  return path.join(root, assertRecipeId(recipeId), "validations", `${validationId}.json`);
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function writeExclusiveJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  await chmod(filePath, 0o600);
}

async function writeAtomicJson(filePath, value) {
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await chmod(temporary, 0o600);
    await rename(temporary, filePath);
  } finally {
    await unlink(temporary).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
}

async function readJson(filePath) {
  const raw = await readFile(filePath, "utf8");
  if (raw.length > 2 * 1024 * 1024) throw new Error("Recipe artifact exceeds the size limit.");
  return JSON.parse(raw);
}

function assertRecipeId(value) {
  if (typeof value !== "string" || !RECIPE_ID.test(value)) {
    throw new TypeError("recipe_id must use lowercase letters, digits, and hyphens.");
  }
  return value;
}

function assertVersion(value) {
  if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
    throw new TypeError("recipe_version must be a positive integer.");
  }
}

function isoNow(now) {
  const value = now();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function requiredString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
  return value.trim();
}

function nullableString(value) {
  return typeof value === "string" && value !== "" ? value : null;
}

function digestJson(value) {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}
