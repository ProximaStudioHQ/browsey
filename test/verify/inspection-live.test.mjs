import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../../bin/browsey", import.meta.url));
const live = process.env.BROWSEY_LOCAL_E2E === "1" ? false : "set BROWSEY_LOCAL_E2E=1 for real Chromium";

test("static inspection catches occlusion, clipping, overflow and unnamed controls and flushes large piped JSON", { skip: live }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let agent;
  const server = createServer((req, res) => {
    agent = req.headers["user-agent"];
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Layout</title><link rel="icon" href="data:,">
      <style>#under,#over{position:absolute;left:0;top:0;width:100px;height:40px;font-size:12px}</style>
      <button id="under"></button><div id="over"></div><p style="width:800px">Wide content</p>
      <div style="height:8px;overflow:hidden"><p id="clip">Cut off</p></div><output id="device"></output>
      <script>document.querySelector('#device').textContent = [innerWidth,devicePixelRatio,navigator.maxTouchPoints>0,matchMedia('(prefers-reduced-motion:reduce)').matches].join(',')</script>
    </html>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const file = path.join(root, "inspection.suite.json");
  await writeFile(file, JSON.stringify({
    target: "http://127.0.0.1:" + server.address().port,
    viewport: { width: 400, height: 800 },
    emulation: { reducedMotion: "reduce", deviceScaleFactor: 2, hasTouch: true, userAgent: "BrowseyFixture" },
    steps: [{ expect: [
      { element_text: { selector: "#device", equals: "400,2,true,true" } },
      { computed_style: { selector: "#under", property: "position", equals: "absolute" } },
      { hit_target: { selector: "#under" } }, { not_clipped: { selector: "#clip" } },
      { font_size_at_least: { selector: "#under", min_px: 16 } },
      { no_overlap: { selector: "#under", other: "#over" } }, "viewport_fit", "accessibility",
    ] }],
    expect: Array.from({ length: 500 }, () => ({ url_contains: "127.0.0.1" })),
  }));
  const run = await promisify(execFile)(cli, ["verify", file, "--json"], {
    env: { ...process.env, BROWSEY_ARTIFACT_ROOT: root }, timeout: 60000,
  }).catch(error => error);
  assert.equal(run.code, 1);
  assert.ok(run.stdout.length > 65536);
  const result = JSON.parse(run.stdout);
  assert.equal(agent, "BrowseyFixture");
  assert.equal(result.cleanup.ok, true);
  const checks = result.steps[0].assertions;
  assert.deepEqual(checks.map(check => check.ok), [true, true, false, false, false, false, false, false], JSON.stringify(checks));
  assert.ok(checks.at(-1).details.rules.includes("unnamed-button"));
});

test("exact text requires visible content and a visible embedding frame", { skip: live }, async t => {
  const { runAdhoc } = await import("browsey/verify");
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>Status</title><link rel="icon" href="data:,">
      <p id="dim" style="opacity:.5">Saved</p>
      <div id="cleared"></div><span id="empty"></span><span id="gone" hidden></span>
      <p id="overflow" style="height:0">Saved</p>
      <p id="transparent" style="opacity:0">Saved</p>
      <div style="opacity:0"><p id="child">Saved</p>
        <iframe id="clear" srcdoc="<b>Saved</b>"></iframe></div>
      <div style="transform:scale(0)"><p id="scaled">Saved</p></div>
      <iframe id="hidden" style="visibility:hidden" srcdoc="<b>Saved</b>"></iframe>
      <iframe id="small" style="transform:scale(0)" srcdoc="<b>Saved</b>"></iframe>
      <iframe id="shown" srcdoc="<b>Saved</b><i style='opacity:0'>Saved</i>"></iframe>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const text = (selector, frame) => ({ element_text: { selector, equals: "Saved", ...(frame && { frame }) } });
  const accepted = [
    text("#dim"), text("#overflow"), text("b", "#shown"),
    { element_text: { selector: "#cleared", equals: "" } },
    { element_text: { selector: "#empty", equals: "" } },
    { element_count: { frame: "#hidden", selector: "b", equals: 1 } },
  ];
  const hidden = [
    { element_text: { selector: "#gone", equals: "" } },
    text("#transparent"), text("#child"), text("#scaled"),
    text("b", "#clear"), text("b", "#hidden"), text("b", "#small"), text("i", "#shown"),
  ];
  const result = await runAdhoc({
    target: "http://127.0.0.1:" + server.address().port,
    steps: [{ expect: [...accepted, ...hidden] }],
  });
  const checks = result.steps[0].assertions;
  assert.equal(checks.length, accepted.length + hidden.length);
  assert.ok(checks.slice(0, accepted.length).every(check => check.ok), JSON.stringify(checks));
  for (const check of checks.slice(accepted.length)) {
    assert.equal(check.ok, false, JSON.stringify(check));
    assert.equal(check.details.observed, "hidden");
  }
  assert.equal(result.cleanup.ok, true);
});

test("element_text rejects invisible words inside a visible message without editing its text", { skip: live }, async t => {
  const { runAdhoc } = await import("browsey/verify");
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>Messages</title><link rel="icon" href="data:,">
      <p id="deep"><span style="opacity:0"><b>Saved</b></span></p>
      <p id="mixed"><span style="opacity:0">Not </span>Saved</p>
      <p id="clear"><span style="color:transparent">Saved</span></p>
      <p id="fill"><span style="-webkit-text-fill-color:transparent">Saved</span></p>
      <p id="filter"><span style="filter:opacity(0)"><b>Saved</b></span></p>
      <p id="modern"><span style="color:oklch(60% .15 20 / 0)">Saved</span></p>
      <p id="gradient" style="background:linear-gradient(red,blue);background-clip:text;color:transparent"><b>Saved</b></p>
      <p id="dim"><span style="opacity:.5">Record</span><br><b>saved</b></p>
      <p id="override" style="color:transparent"><span style="color:red">Saved</span></p>
      <p id="excluded"><i hidden style="opacity:0">Old</i><i style="opacity:0"> </i>Saved</p>
      <details id="folded"><summary>Saved</summary><i style="opacity:0">Draft</i></details>
      <p id="icon"><i style="opacity:0">&#8203;</i>Saved</p>
      <p id="contents"><span style="display:contents">Sa</span>ved</p>
      <iframe id="preview" srcdoc="<p><b style='opacity:0'>Saved</b></p>"></iframe>
      <div id="open"><b>Saved</b></div><div id="slot"><b>Saved</b></div><div id="inherited">Saved</div>
      <button id="save">Save</button><p id="notice"><b style="opacity:0">Saved</b></p>
      <script>
        const wrap = (id, style) => {
          const root = document.querySelector(id).attachShadow({ mode: "open" });
          root.innerHTML = '<span style="' + style + '"><slot></slot></span>';
        };
        wrap("#open", "opacity:.7");
        wrap("#slot", "opacity:0");
        wrap("#inherited", "color:transparent");
        document.querySelector("#save").onclick = () => {
          setTimeout(() => { document.querySelector("#notice b").style.opacity = "1"; }, 800);
        };
      </script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const text = (selector, equals = "Saved") => ({ element_text: { selector, equals } });
  const accepted = [
    text("#dim", "Record\nsaved"), text("#override"), text("#excluded"), text("#contents"),
    text("#folded"), text("#icon", "\u200bSaved"), text("#open"),
    { computed_style: { selector: "#notice b", property: "opacity", equals: "1" } },
  ];
  const hidden = [
    text("#deep"), text("#clear"), text("#fill"), text("#filter"), text("#modern"),
    text("#mixed", "Not Saved"), text("#mixed"), text("#slot"), text("#inherited"),
    { element_text: { frame: "#preview", selector: "p", equals: "Saved" } },
  ];
  const result = await runAdhoc({
    target: "http://127.0.0.1:" + server.address().port,
    steps: [
      { click: "#save", within_ms: 4000, expect: text("#notice") },
      { expect: [...accepted, ...hidden, text("#gradient")] },
    ],
  });
  assert.equal(result.steps[0].ok, true, JSON.stringify(result.steps[0].assertions));
  const checks = result.steps[1].assertions;
  assert.equal(checks.length, accepted.length + hidden.length + 1);
  assert.ok(checks.slice(0, accepted.length).every(check => check.ok), JSON.stringify(checks));
  for (const check of checks.slice(accepted.length, -1)) {
    assert.equal(check.ok, false, JSON.stringify(check));
    assert.equal(check.details.observed, "hidden");
    assert.doesNotMatch(JSON.stringify(check), /Not Saved/);
  }
  assert.equal(checks.at(-1).ok, false);
  assert.equal(checks.at(-1).details.reason, "text_paint");
  assert.match(checks.at(-1).message, /screenshot_matches/);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.cleanup.ok, true);
});

test("layout checks distinguish escaped controls, clipped controls and collapsed boxes", { skip: live }, async t => {
  const { runAdhoc } = await import("browsey/verify");
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>Layout</title><link rel="icon" href="data:,">
      <style>
        body { margin: 0 }
        section { height: 40px; overflow: hidden }
        button { top: 80px; width: 60px; height: 24px }
      </style>
      <section>
        <button id="fixed" style="position:fixed;left:10px">Save</button>
        <button id="abs" style="position:absolute;left:100px">Save</button>
        <div style="position:fixed;top:80px;left:200px"><button id="nested">Save</button></div>
      </section>
      <section style="margin-top:100px;transform:translate(0)">
        <button id="fixedClip" style="position:fixed">Save</button>
      </section>
      <section style="position:relative"><button id="absClip" style="position:absolute">Save</button></section>
      <section><button id="flowClip" style="margin-top:80px">Save</button></section>
      <div id="panel" style="height:0;overflow:hidden">Details</div>
      <div id="rail" style="width:0;height:10px"></div>
      <div id="hidden" hidden>Details</div>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const unclipped = selector => ({ not_clipped: { selector } });
  const accepted = [
    ...["#fixed", "#abs", "#nested"].flatMap(selector => [{ hit_target: { selector } }, unclipped(selector)]),
    { element_box: { selector: "#panel", height: 0 } },
    { element_box: { selector: "#rail", width: 0 } },
  ];
  const rejected = [
    unclipped("#fixedClip"), unclipped("#absClip"), unclipped("#flowClip"),
    { element_box: { selector: "#panel", height: 20 } },
    { element_box: { selector: "#hidden", height: 0 } },
    { element_box: { selector: "#missing", height: 0 } },
    { in_viewport: { selector: "#panel" } },
  ];
  const result = await runAdhoc({
    target: "http://127.0.0.1:" + server.address().port,
    viewport: { width: 640, height: 480 },
    steps: [{ expect: [...accepted, ...rejected] }],
  });
  const checks = result.steps[0].assertions;
  assert.equal(checks.length, accepted.length + rejected.length);
  checks.forEach((check, index) => assert.equal(check.ok, index < accepted.length, JSON.stringify(check)));
  assert.equal(result.cleanup.ok, true);
});

test("named links, summaries, frame reads, accessible renames and resizing use real browser state", { skip: live }, async t => {
  const { runAdhoc } = await import("browsey/verify");
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>Product</title><link rel="icon" href="data:,">
      <a href="/product" onmouseenter="this.dataset.hovered='yes'">Product</a>
      <details><summary>Notebook options</summary><p>Paper size</p></details>
      <iframe id="editor" srcdoc="<p class='saved'>Draft</p>"></iframe>
      <button aria-label="Next" onclick="this.setAttribute('aria-label','Previous')">N</button>
      <button id="hold" onpointerdown="this.dataset.state='pressed'" onpointerup="this.dataset.state='released'">Hold</button>
      <output id="width"></output><script>onresize=()=>document.querySelector('#width').textContent=innerWidth</script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await runAdhoc({
    target: "http://127.0.0.1:" + server.address().port,
    viewport: { width: 900, height: 600 },
    steps: [
      { expect: [{ element_text: { frame: "#editor", selector: ".saved", equals: "Draft" } }, { visible: "Product" }] },
      { find: ["role", "link", "hover", "--name", "Product"],
        expect: { attribute_equals: { selector: "a", attribute: "data-hovered", equals: "yes" } } },
      { click: "summary", expect: [{ element_count: { selector: "details[open]", equals: 1 } }, { visible: "Paper size" }] },
      { action: { type: "click", target: { role: "button", name: "Next" } },
        postcondition: { kind: "text_visible", text: "Previous" }, timeout_ms: 8000 },
      { command: ["mouse", "down", "--target", "#hold"],
        expect: { attribute_equals: { selector: "#hold", attribute: "data-state", equals: "pressed" } } },
      { command: ["mouse", "up"],
        expect: { attribute_equals: { selector: "#hold", attribute: "data-state", equals: "released" } } },
      { set: ["viewport", "550", "720"], within_ms: 500,
        expect: [{ element_text: { selector: "#width", equals: "550" } }, { element_count: { selector: "details[open]", equals: 1 } }] },
    ],
    expect: ["no_failed_requests", "no_console_errors"],
  });
  assert.equal(result.ok, true, JSON.stringify([result.summary, result.steps.map(s => [s.receipt?.label, s.assertions])]));
  const expanded = i => result.steps[i].observation_receipt.page_map.content.find(entry => entry.role === "disclosuretriangle").expanded;
  assert.equal(expanded(0), false);
  assert.equal(expanded(2), true);
});

test("a row can fit the viewport and still grow from 40 to 67 pixels", { skip: live }, async t => {
  const { runAdhoc } = await import("browsey/verify");
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>Posts</title><link rel="icon" href="data:,">
      <div class="list-item selected" style="height:${req.url === "/broken" ? 67 : 40}px">Morning</div>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const steps = [{ expect: [
    "viewport_fit",
    { element_box: { selector: ".list-item.selected", height: 40 } },
  ] }];
  for (const [route, height] of [["working", 40], ["broken", 67]]) {
    const target = `http://127.0.0.1:${server.address().port}/${route}`;
    const result = await runAdhoc({ target, steps });
    assert.equal(result.cleanup.ok, true);
    assert.equal(result.coverage.complete, true);
    const [fit, row] = result.steps[0].assertions;
    assert.equal(fit.ok, true);
    assert.equal(row.ok, height === 40);
    assert.deepEqual(row.details.observed, { height });
    assert.equal(result.ok, height === 40);
  }
});

test("a delayed frame can finish loading but a missing frame cannot prove absence", { skip: live }, async t => {
  const { runAdhoc } = await import("browsey/verify");
  let opens = 0;
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/editor") {
      opens++;
      return res.end("<h1>Draft</h1>");
    }
    res.end(`<!doctype html><title>Editor</title><link rel="icon" href="data:,">
      <button id="open">Open</button><script>
      document.querySelector("#open").onclick = () => setTimeout(() => {
        const frame = document.createElement("iframe");
        frame.id = "editor";
        document.body.append(frame);
        setTimeout(() => { frame.src = "/editor"; }, 200);
      }, 700);</script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const result = await runAdhoc({
    target: `http://127.0.0.1:${server.address().port}/`,
    steps: [
      { click: "#open", within_ms: 5000, expect: { element_text: { frame: "#editor", selector: "h1", equals: "Draft" } } },
      { within_ms: 150, expect: { element_count: { frame: "#missing", selector: "h1", equals: 0 } } },
    ],
  });
  assert.equal(result.steps[0].ok, true, JSON.stringify(result.steps[0].assertions));
  assert.equal(opens, 1);
  assert.equal(result.steps[1].assertions[0].details.capability, "frame_document");
  assert.equal(result.steps[1].ok, false);
  assert.equal(result.ok, false);
  assert.equal(result.cleanup.ok, true);
});
