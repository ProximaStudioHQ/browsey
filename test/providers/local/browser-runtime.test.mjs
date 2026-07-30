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

test("skips a Linux shared-cache candidate on darwin", async () => {
  const checked = [];
  const result = await resolveLocalBrowserEnvironment({
    env: { KEEP: "yes" },
    platform: "darwin",
    canExecute: async (value) => {
      checked.push(value);
      return true;
    },
    loadPlaywright: async () => ({
      chromium: { executablePath: () => "" },
    }),
    discoverBrowserPaths: async () => [
      "/shared/chromium-1217/chrome-linux/chrome",
      "/shared/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ],
  });

  assert.equal(result.source, "shared");
  assert.equal(
    result.executable_path,
    "/shared/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  );
  assert.deepEqual(checked, [result.executable_path]);
});

test("skips macOS shared-cache candidates on linux and preserves Agent Browser discovery", async () => {
  const env = { KEEP: "yes" };
  const checked = [];
  const result = await resolveLocalBrowserEnvironment({
    env,
    platform: "linux",
    canExecute: async (value) => {
      checked.push(value);
      return true;
    },
    loadPlaywright: async () => ({
      chromium: { executablePath: () => "" },
    }),
    discoverBrowserPaths: async () => [
      "/shared/chromium-1217/chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    ],
  });

  assert.equal(result.source, "agent-browser");
  assert.equal(result.env, env);
  assert.deepEqual(checked, []);
});

test("skips a wrong-platform Playwright path before shared discovery", async () => {
  const checked = [];
  const shared = "/shared/chromium-1217/chrome-mac/Chromium.app/Contents/MacOS/Chromium";
  const result = await resolveLocalBrowserEnvironment({
    env: {},
    platform: "darwin",
    canExecute: async (value) => {
      checked.push(value);
      return true;
    },
    loadPlaywright: async () => ({
      chromium: {
        executablePath: () => "/cache/chromium-1217/chrome-linux/chrome",
      },
    }),
    discoverBrowserPaths: async () => [shared],
  });

  assert.equal(result.source, "shared");
  assert.equal(result.executable_path, shared);
  assert.deepEqual(checked, [shared]);
});

test("fails a known wrong-platform explicit override without falling back", async () => {
  let loadedPlaywright = false;
  let discoveredShared = false;
  const explicit = "/cache/chromium-1217/chrome-linux/chrome";
  const result = await resolveLocalBrowserEnvironment({
    env: { AGENT_BROWSER_EXECUTABLE_PATH: explicit },
    platform: "darwin",
    canExecute: async () => {
      throw new Error("wrong-platform explicit paths must not be executed");
    },
    loadPlaywright: async () => {
      loadedPlaywright = true;
      return {};
    },
    discoverBrowserPaths: async () => {
      discoveredShared = true;
      return [];
    },
  });

  assert.equal(result.source, "environment");
  assert.equal(result.executable_path, explicit);
  assert.equal(result.executable, false);
  assert.match(result.error, /configured for linux.*current platform is darwin/i);
  assert.equal(loadedPlaywright, false);
  assert.equal(discoveredShared, false);
});

test("uses the cache segment nearest the executable when parent names look platform-specific", async () => {
  const executable =
    "/Volumes/chrome-linux/cache/chromium-1217/chrome-mac-arm64/" +
    "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  const result = await resolveLocalBrowserEnvironment({
    env: { AGENT_BROWSER_EXECUTABLE_PATH: executable },
    platform: "darwin",
    canExecute: async (value) => value === executable,
  });

  assert.equal(result.source, "environment");
  assert.equal(result.executable, true);
  assert.equal(result.error, null);
});
