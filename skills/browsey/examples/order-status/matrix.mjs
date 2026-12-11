// A project-owned lifecycle example. Each viewport gets a fresh server and
// independent pending order. Running a suite again must not reuse a real order.
import { readFile } from "node:fs/promises";
import { runAdhoc } from "browsey/verify";
import { startOrderFixture } from "./server.mjs";

const suite = JSON.parse(await readFile(new URL("./order.suite.json", import.meta.url), "utf8"));
const sizes = [{ width: 390, height: 844 }, { width: 1280, height: 720 }];
for (const viewport of sizes) {
  const fixture = await startOrderFixture();
  try {
    const result = await runAdhoc({ ...suite, target: fixture.url, viewport });
    if (!result.ok) process.exitCode = 1;
    for (const step of result.steps.filter(row => row.checkpoint)) {
      const map = step.observation_receipt?.page_map;
      // The fixture has no private data. For real projects use reviewed,
      // non-sensitive labels only. Don't diff transient browser ref numbers.
      const complete = map?.truncated === false && map.content_complete === true;
      const controls = complete ? map.elements.map(el => [el.role, el.label]) : null;
      const key = viewport.width + "x" + viewport.height + "/" + step.checkpoint;
      console.log(JSON.stringify({
        key, ok: step.ok, suite_ok: result.ok, coverage: result.coverage.complete,
        cleanup: result.cleanup.ok, image: (step.image ?? step.failure?.screenshot)?.ref?.path,
        details: (step.failure ?? result.failure)?.details?.ref?.path, controls,
      }));
    }
    if (!result.ok) {
      const step = result.steps.find(row => row.failure);
      console.error(JSON.stringify({ viewport, summary: result.summary, start: result.start_failure?.label,
        details: (step?.failure ?? result.failure)?.details?.ref?.path }));
    }
  } finally {
    await fixture.close();
  }
}
