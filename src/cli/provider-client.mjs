// Shared provider-client wiring for the Browsey CLIs (`verify`, `serve`, ...).
//
// `createProviderClient({ headed, provider })` builds a BrowseyClient over the
// requested browser runtime — "local" (default) drives local Chromium, "steel"
// drives a hosted Steel session (reading STEEL_API_KEY / STEEL_USE_PROXY /
// STEEL_SOLVE_CAPTCHA from the environment). One source of truth so every CLI
// selects a provider the same way rather than drifting apart.

import process from "node:process";

import { createBrowsey } from "../browsey.mjs";
import { createLocalAdapter } from "../providers/local/index.mjs";
import { createSteelAdapter } from "../providers/steel/index.mjs";

/** @param {{ headed?: boolean, provider?: string, env?: NodeJS.ProcessEnv }} [options] */
export function createProviderClient({ headed, provider, env = process.env } = {}) {
  if (provider === "steel") {
    const apiKey = env.STEEL_API_KEY;
    if (!apiKey) {
      throw new Error("Provider 'steel' requires STEEL_API_KEY in the environment.");
    }
    const useProxy = isEnvTrue(env.STEEL_USE_PROXY);
    const solveCaptcha = isEnvTrue(env.STEEL_SOLVE_CAPTCHA);
    return createBrowsey({ adapter: createSteelAdapter({ apiKey, useProxy, solveCaptcha }) });
  }
  return createBrowsey({ adapter: createLocalAdapter({ headed, env }) });
}

export function isEnvTrue(value) {
  return value === "1" || value === "true";
}
