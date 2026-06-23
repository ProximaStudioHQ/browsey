// Local profile / storage_state persistence.
//
// Browsey owns storage_state (cookies + localStorage) under
// ~/.browsey/profiles/<key>.json. Native agent-browser profile flags are broken
// in v0.25.4 (see .ystack/notes/local-agent-browser-spike.md), so the local
// adapter captures storage_state via `cookies get` + `storage local get`,
// persists it here, and reseeds via `cookies set` + `storage local set`.
//
// These are written RAW through the artifact store, NOT via writeEvidenceArtifact
// — its redaction destroys cookie values (it redacts any "value" key). The shape
// is Playwright's storage_state: { cookies: [...], origins: [...] }.

import {
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { profileFilePath, resolveArtifactStore } from "./artifacts.mjs";

export function emptyStorageState() {
  return { cookies: [], origins: [] };
}

export async function writeProfile(context = {}, profileKey, state) {
  const store = resolveArtifactStore(context);
  if (typeof store.writeProfile === "function") {
    return store.writeProfile(profileKey, state ?? emptyStorageState(), context);
  }

  const filePath = profileFilePath(context, profileKey);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(state ?? emptyStorageState(), null, 2)}\n`, "utf8");
  return { kind: "file", path: filePath, profile_key: profileKey };
}

export async function readProfile(context = {}, profileKey) {
  const store = resolveArtifactStore(context);
  if (typeof store.readProfile === "function") {
    return store.readProfile(profileKey, context);
  }

  const filePath = profileFilePath(context, profileKey);
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}
