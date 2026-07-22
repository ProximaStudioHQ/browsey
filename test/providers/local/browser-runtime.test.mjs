import assert from "node:assert/strict";
import test from "node:test";

import { resolveLocalBrowserEnvironment } from "../../../src/providers/local/browser-runtime.mjs";

test("uses an executable explicitly configured for agent-browser", async () => {
  const env = { AGENT_BROWSER_EXECUTABLE_PATH: "/custom/chrome" };
  const result = await resolveLocalBrowserEnvironment({
    env,
    canExecute: async (value) => value === "/custom/chrome",
  });

  assert.equal(result.source, "environment");
  assert.equal(result.executable, true);
  assert.equal(result.env, env);
});

test("falls back to an installed Playwright Chromium and injects its path", async () => {
  const result = await resolveLocalBrowserEnvironment({
    env: { KEEP: "yes" },
    canExecute: async (value) => value === "/cache/chromium",
    loadPlaywright: async () => ({
      chromium: { executablePath: () => "/cache/chromium" },
    }),
  });

  assert.equal(result.source, "playwright");
  assert.equal(result.env.KEEP, "yes");
  assert.equal(result.env.AGENT_BROWSER_EXECUTABLE_PATH, "/cache/chromium");
});

test("preserves agent-browser discovery when Playwright Chromium is unavailable", async () => {
  const env = { KEEP: "yes" };
  const result = await resolveLocalBrowserEnvironment({
    env,
    canExecute: async () => false,
    loadPlaywright: async () => ({
      chromium: { executablePath: () => "/missing/chromium" },
    }),
    discoverBrowserPaths: async () => [],
  });

  assert.equal(result.source, "agent-browser");
  assert.equal(result.env, env);
  assert.equal(result.error, null);
});

test("reuses a shared Browsey/agent browser when the Playwright cache path is absent", async () => {
  const result = await resolveLocalBrowserEnvironment({
    env: { KEEP: "yes" },
    canExecute: async (value) => value === "/shared/chromium",
    loadPlaywright: async () => ({
      chromium: { executablePath: () => "/missing/chromium" },
    }),
    discoverBrowserPaths: async () => ["/shared/chromium"],
  });

  assert.equal(result.source, "shared");
  assert.equal(result.env.AGENT_BROWSER_EXECUTABLE_PATH, "/shared/chromium");
});
