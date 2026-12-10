import assert from "node:assert/strict";
import test from "node:test";

import { detectChallenge } from "../../src/core/challenge.mjs";
import { LABEL } from "../../src/core/labels.mjs";

// Observed on https://downdetector.com/ (2026-11-17): the whole viewport was the
// Cloudflare Turnstile interstitial.
const CLOUDFLARE_INTERSTITIAL =
  "Widget containing a Cloudflare security challenge\nVerifying...\n" +
  "Cloudflare, opens in a new tab\nCloudflare\nPrivacy, opens in a new tab\nPrivacy\n•\n" +
  "Help, opens in a new tab\nHelp";

test("a Cloudflare interstitial is a captcha_required challenge", () => {
  const challenge = detectChallenge({ text: CLOUDFLARE_INTERSTITIAL });
  assert.equal(challenge.label, LABEL.CAPTCHA_REQUIRED);
  assert.match(challenge.description, /Cloudflare/);
});

test("classic Cloudflare 'Just a moment' and 'Verify you are human' pages are challenges", () => {
  for (const text of [
    "Just a moment...\nEnable JavaScript and cookies to continue",
    "www.example.com\nVerify you are human by completing the action below.\n" +
      "www.example.com needs to review the security of your connection before proceeding.",
    "Checking your browser before accessing example.com.",
  ]) {
    assert.equal(detectChallenge({ text })?.label, LABEL.CAPTCHA_REQUIRED, text);
  }
});

test("ordinary pages, including long pages that mention the phrases, are not challenges", () => {
  assert.equal(detectChallenge({ text: "Welcome\nSign in\nPassword" }), null);
  assert.equal(detectChallenge({ text: "" }), null);
  assert.equal(detectChallenge(null), null);
  const article =
    "How Cloudflare's 'Just a moment...' page works. " + "Lorem ipsum dolor sit amet. ".repeat(80);
  assert.equal(detectChallenge({ text: article }), null);
});

test("an action-mode page map with no visible text is checked through its content items", () => {
  const pageMap = {
    text: "",
    content: [
      { role: "iframe", text: "Widget containing a Cloudflare security challenge", visible: null },
      { role: "checkbox", text: "Verify you are human", visible: null },
    ],
  };
  assert.equal(detectChallenge(pageMap)?.label, LABEL.CAPTCHA_REQUIRED);
});
