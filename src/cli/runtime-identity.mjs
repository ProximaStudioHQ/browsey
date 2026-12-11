import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const RUNTIME_OWNER_SCHEMA_VERSION = 1;

// Capture executable-package identity once, while this process is starting.
// A running daemon must keep reporting the build it loaded even if a later
// install replaces files beneath it.
export const RUNTIME_BUILD_IDENTITY = captureRuntimeBuildIdentity();

export function runtimeConfigurationIdentity(provider, env = process.env) {
  const providerEntries = provider === "local"
    ? [
        ["AGENT_BROWSER_EXECUTABLE_PATH", normalizedPathSetting(env.AGENT_BROWSER_EXECUTABLE_PATH)],
        ["PLAYWRIGHT_BROWSERS_PATH", normalizedPathSetting(env.PLAYWRIGHT_BROWSERS_PATH)],
      ]
    : provider === "steel"
      ? [
          ["STEEL_API_KEY", String(env.STEEL_API_KEY ?? "")],
          ["STEEL_USE_PROXY", normalizedBooleanSetting(env.STEEL_USE_PROXY)],
          ["STEEL_SOLVE_CAPTCHA", normalizedBooleanSetting(env.STEEL_SOLVE_CAPTCHA)],
        ]
      : null;
  if (!providerEntries) {
    throw new TypeError(`Unknown runtime configuration provider: ${provider}.`);
  }
  const entries = [
    ["BROWSEY_ARTIFACT_ROOT", normalizedPathSetting(env.BROWSEY_ARTIFACT_ROOT)],
    ["BROWSEY_SESSION_IDLE_MS", normalizedNumericSetting(env.BROWSEY_SESSION_IDLE_MS)],
    ["BROWSEY_SESSION_HARD_MS", normalizedNumericSetting(env.BROWSEY_SESSION_HARD_MS)],
    ["BROWSEY_SESSION_MAX_IDLE_MS", normalizedNumericSetting(env.BROWSEY_SESSION_MAX_IDLE_MS)],
    ["BROWSEY_SESSION_MAX_HARD_MS", normalizedNumericSetting(env.BROWSEY_SESSION_MAX_HARD_MS)],
    ["BROWSEY_SESSION_REAP_MS", normalizedNumericSetting(env.BROWSEY_SESSION_REAP_MS)],
    ["BROWSEY_SESSION_STOP_MS", normalizedNumericSetting(env.BROWSEY_SESSION_STOP_MS)],
    ...providerEntries,
  ];

  const hash = createHash("sha256");
  hash.update("browsey-runtime-configuration-v1\0");
  hash.update(provider);
  hash.update("\0");
  for (const [name, value] of entries) {
    hash.update(name);
    hash.update("\0");
    hash.update(String(value.length));
    hash.update("\0");
    hash.update(value);
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

export function runtimeOwnerRecord(pid, ownerToken) {
  if (!Number.isInteger(pid) || pid <= 0 || !validOwnerToken(ownerToken)) {
    throw new TypeError("Invalid Browsey runtime owner record.");
  }
  return {
    schema_version: RUNTIME_OWNER_SCHEMA_VERSION,
    pid,
    owner_token: ownerToken,
  };
}

export function parseRuntimeOwnerRecord(raw) {
  try {
    const value = JSON.parse(String(raw));
    if (
      value?.schema_version !== RUNTIME_OWNER_SCHEMA_VERSION ||
      !Number.isInteger(value.pid) || value.pid <= 0 ||
      !validOwnerToken(value.owner_token)
    ) return null;
    return runtimeOwnerRecord(value.pid, value.owner_token);
  } catch {
    return null;
  }
}

export function validOwnerToken(value) {
  return typeof value === "string" && value.length >= 8 && value.length <= 256;
}

function normalizedPathSetting(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizedBooleanSetting(value) {
  return value === "1" || value === "true" ? "true" : "false";
}

function normalizedNumericSetting(value) {
  return typeof value === "string" ? value.trim() : "";
}

function captureRuntimeBuildIdentity() {
  const files = [
    path.join(PACKAGE_ROOT, "bin", "browsey"),
    path.join(PACKAGE_ROOT, "package.json"),
    ...collectSourceFiles(path.join(PACKAGE_ROOT, "src")),
  ].sort();
  const hash = createHash("sha256");
  for (const filePath of files) {
    const relative = path.relative(PACKAGE_ROOT, filePath);
    const contents = readFileSync(filePath);
    hash.update(relative);
    hash.update("\0");
    hash.update(String(contents.length));
    hash.update("\0");
    hash.update(contents);
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

function collectSourceFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectSourceFiles(entryPath));
    else if (entry.isFile() && entry.name.endsWith(".mjs")) files.push(entryPath);
  }
  return files;
}
