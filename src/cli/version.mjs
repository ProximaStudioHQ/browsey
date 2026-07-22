import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function browseyVersion() {
  const parsed = readPackage();
  if (typeof parsed.version !== "string" || parsed.version.trim() === "") {
    throw new Error("Browsey package version is missing.");
  }
  return parsed.version;
}

export function supportedAgentBrowserVersion() {
  const version = readPackage().dependencies?.["agent-browser"];
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error("Browsey must pin an exact supported agent-browser version.");
  }
  return version;
}

function readPackage() {
  return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.stdout.write(`browsey ${browseyVersion()}\n`);
}
