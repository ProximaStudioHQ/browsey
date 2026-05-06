#!/usr/bin/env node

import { chromium } from "playwright-core";

const SUPPORTED_ROLES = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "textbox",
  "combobox",
  "option",
  "tab",
  "menuitem",
  "heading",
  "switch",
]);

function parseArgs(argv) {
  const args = argv.slice(2);
  const command = args.shift();
  const options = {
    selector: "",
    name: "",
    role: "",
    value: "",
    key: "",
    text: "",
    url: "",
    timeoutMs: 4000,
  };

  while (args.length > 0) {
    const token = args.shift();
    const [flag, inlineValue] = token.includes("=") ? token.split(/=(.*)/s, 2) : [token, null];
    switch (flag) {
      case "--selector":
        options.selector = inlineValue ?? args.shift() ?? "";
        break;
      case "--name":
        options.name = inlineValue ?? args.shift() ?? "";
        break;
      case "--role":
        options.role = inlineValue ?? args.shift() ?? "";
        break;
      case "--value":
        options.value = inlineValue ?? args.shift() ?? "";
        break;
      case "--timeout-ms":
        options.timeoutMs = Number(inlineValue ?? args.shift() ?? "4000");
        break;
      case "--key":
        options.key = inlineValue ?? args.shift() ?? "";
        break;
      case "--text":
        options.text = inlineValue ?? args.shift() ?? "";
        break;
      case "--url":
        options.url = inlineValue ?? args.shift() ?? "";
        break;
      default:
        throw new Error(`Unknown option: ${token}`);
    }
  }

  if (!command) {
    throw new Error("Missing command");
  }

  return { command, options };
}

function normalize(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function envList(...keys) {
  return keys.map((key) => process.env[key]).filter(Boolean);
}

function pageScore(page, preferredPrefixes) {
  const url = page.url();
  let score = 0;

  if (!url || url === "about:blank") {
    score -= 10;
  }

  preferredPrefixes.forEach((prefix, index) => {
    if (url.startsWith(prefix)) {
      score += 100 - index;
    }
  });

  return score;
}

async function selectPage(browser) {
  const preferredPrefixes = envList(
    "BROWSEY_PLAYWRIGHT_TARGET_URL",
    "BROWSEY_PLAYWRIGHT_APP_URL",
    "BROWSEY_PLAYWRIGHT_UPSTREAM_URL",
  );
  const bringToFront = process.env.BROWSEY_PLAYWRIGHT_BRING_TO_FRONT === "1";

  const pages = browser.contexts().flatMap((context) => context.pages());
  if (pages.length === 0) {
    throw new Error("No pages are open in the managed browser session");
  }

  const ranked = pages
    .map((page, index) => ({ page, index, score: pageScore(page, preferredPrefixes) }))
    .sort((left, right) => right.score - left.score || right.index - left.index);

  const selected = ranked[0]?.page;
  if (!selected) {
    throw new Error("Unable to select a browser page");
  }

  if (bringToFront) {
    await selected.bringToFront().catch(() => {});
  }
  await selected.waitForLoadState("domcontentloaded", { timeout: 2000 }).catch(() => {});
  return selected;
}

async function firstLocator(candidates) {
  for (const locator of candidates) {
    try {
      const count = await locator.count();
      if (count > 0) {
        for (let index = 0; index < count; index += 1) {
          const candidate = locator.nth(index);
          if (await candidate.isVisible().catch(() => false)) {
            return candidate;
          }
        }
        return locator.first();
      }
    } catch {
      // ignore bad locator branches
    }
  }
  return null;
}

async function resolveLocator(page, options) {
  if (options.selector) {
    return firstLocator([page.locator(options.selector)]);
  }

  const name = normalize(options.name);
  const role = normalize(options.role);
  const candidates = [];

  if (name && role && SUPPORTED_ROLES.has(role)) {
    candidates.push(page.getByRole(role, { name, exact: true }));
    candidates.push(page.getByRole(role, { name }));
  }

  if (name) {
    candidates.push(page.getByLabel(name, { exact: true }));
    candidates.push(page.getByLabel(name));
    candidates.push(page.locator(`[aria-label=${JSON.stringify(name)}]`));
    candidates.push(page.getByText(name, { exact: true }));
    candidates.push(page.getByText(name));
  }

  const locator = await firstLocator(candidates);
  if (!locator) {
    throw new Error(`Unable to resolve locator for name="${name}" role="${role}"`);
  }

  return locator;
}

async function clickLocator(locator, timeoutMs) {
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  try {
    await locator.click({ timeout: timeoutMs });
    return;
  } catch (error) {
    await locator.click({ timeout: Math.min(timeoutMs, 1500), force: true }).catch(() => {
      throw error;
    });
  }
}

async function run() {
  const cdpUrl = process.env.BROWSEY_PLAYWRIGHT_CDP_URL;
  if (!cdpUrl) {
    throw new Error("BROWSEY_PLAYWRIGHT_CDP_URL is required");
  }

  const { command, options } = parseArgs(process.argv);
  const browser = await chromium.connectOverCDP(cdpUrl);

  try {
    const page = await selectPage(browser);
    const locatorCommands = new Set([
      "click",
      "focus",
      "fill",
      "type",
      "press",
      "wait-for-visible",
      "wait-for-gone",
      "text",
    ]);
    const locator = locatorCommands.has(command) ? await resolveLocator(page, options) : null;

    switch (command) {
      case "click":
        await clickLocator(locator, options.timeoutMs);
        break;
      case "focus":
        await locator.scrollIntoViewIfNeeded().catch(() => {});
        await locator.focus({ timeout: options.timeoutMs });
        break;
      case "fill":
        await locator.scrollIntoViewIfNeeded().catch(() => {});
        await locator.fill(options.value, { timeout: options.timeoutMs });
        break;
      case "type":
        await locator.scrollIntoViewIfNeeded().catch(() => {});
        await locator.click({ timeout: options.timeoutMs });
        await locator.type(options.value, { timeout: options.timeoutMs });
        break;
      case "press":
        if (!options.key) {
          throw new Error("press requires --key");
        }
        await locator.scrollIntoViewIfNeeded().catch(() => {});
        await locator.press(options.key, { timeout: options.timeoutMs });
        break;
      case "reload":
        await page.reload({ waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        break;
      case "wait-for-visible":
        await locator.waitFor({ state: "visible", timeout: options.timeoutMs });
        break;
      case "wait-for-gone":
        await locator.waitFor({ state: "hidden", timeout: options.timeoutMs });
        break;
      case "wait-for-text":
        if (!options.text) {
          throw new Error("wait-for-text requires --text");
        }
        await page.waitForFunction(
          (text) => Boolean(document.body && (document.body.innerText || "").includes(text)),
          options.text,
          { timeout: options.timeoutMs },
        );
        break;
      case "wait-for-url":
        if (!options.url) {
          throw new Error("wait-for-url requires --url");
        }
        await page.waitForURL((url) => url.href.includes(options.url), { timeout: options.timeoutMs });
        break;
      case "text": {
        const text = await locator.innerText({ timeout: options.timeoutMs }).catch(async () =>
          locator.textContent({ timeout: options.timeoutMs }),
        );
        process.stdout.write(`${JSON.stringify({
          ok: true,
          command,
          url: page.url(),
          title: await page.title().catch(() => ""),
          selector: options.selector || null,
          name: options.name || null,
          role: options.role || null,
          text: text ?? "",
        })}\n`);
        return;
      }
      default:
        throw new Error(`Unsupported command: ${command}`);
    }

    const payload = {
      ok: true,
      command,
      url: page.url(),
      title: await page.title().catch(() => ""),
      selector: options.selector || null,
      name: options.name || null,
      role: options.role || null,
    };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } finally {
    await browser.close().catch(() => {});
  }
}

run().catch((error) => {
  const payload = {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  process.exit(1);
});
