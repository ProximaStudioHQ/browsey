import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { validatePageAssertion, evaluatePageAssertion } from "../../src/verify/page-assertions.mjs";

test("page checks validate arguments and keep caller data out of executable selectors", () => {
  for (const invalid of [
    { kind: "accessibility", script: "work()" },
    { kind: "element_count", selector: "text=Save", equals: 0 },
    { kind: "element_disabled", selector: "button >> nth=0" },
    { kind: "element_box", selector: "main" },
    { kind: "element_box", selector: "main", tolerance_px: -1, x: 3 },
    { kind: "screenshot_matches", baseline: "../outside.png" },
    { kind: "screenshot_matches", baseline: "gold.png", threshold: 2 },
  ]) assert.throws(() => validatePageAssertion(invalid), TypeError);
  assert.doesNotThrow(() => validatePageAssertion({ kind: "element_count", selector: 'form[data-id="issue"] > button:not(:disabled)', equals: 1 }));
});

test("PNG comparison checks size and both tolerances, and cannot read an escaped baseline", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-baseline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const suite = path.join(root, "suite");
  await mkdir(suite);
  const image = async red => sharp({ create: { width: 2, height: 1, channels: 4, background: { r: red, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
  await writeFile(path.join(suite, "reviewed.png"), await image(10));
  await writeFile(path.join(root, "outside.png"), await image(11));
  await symlink(path.join(root, "outside.png"), path.join(suite, "escape.png"));
  const page = { evaluate: async () => ({ width: 2, height: 1 }), screenshot: () => image(11) };
  const compare = (extra, targetPage = page) => evaluatePageAssertion(targetPage, { kind: "screenshot_matches", baseline: "reviewed.png", ...extra }, { baselineRoot: suite });
  assert.equal((await compare({})).details.observed_ratio, 1);
  assert.equal((await compare({ threshold: 1 / 255 })).ok, true);
  assert.equal((await compare({ max_diff_ratio: 1 })).ok, true);
  assert.equal((await compare({ baseline: "escape.png" })).ok, false);
  assert.equal((await compare({ baseline: "absent.png" })).ok, false);
  assert.equal((await compare({}, { evaluate: async () => ({ width: 3, height: 1 }) })).ok, false);
  assert.deepEqual((await readdir(suite)).sort(), ["escape.png", "reviewed.png"]);
});
