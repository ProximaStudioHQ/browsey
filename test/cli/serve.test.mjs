import assert from "node:assert/strict";
import test from "node:test";

import { runServeCli } from "../../src/cli/serve.mjs";

// A fake createServer that records the options it was built with and a fake
// server that resolves listen() without binding a real socket — so serve's
// wiring is tested end-to-end WITHOUT ever opening a port.
function fakeServerFactory() {
  const captured = { opts: null, listenPort: null, listenHost: null };
  const factory = (opts) => {
    captured.opts = opts;
    let boundPort = 0;
    return {
      listen(port, host, cb) {
        boundPort = port;
        captured.listenPort = port;
        captured.listenHost = host;
        if (typeof cb === "function") cb();
      },
      address() {
        return { port: boundPort };
      },
      once() {},
      removeListener() {},
      close(cb) {
        if (typeof cb === "function") cb();
      },
    };
  };
  return { factory, captured };
}

function createCapture() {
  const out = [];
  const err = [];
  return {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    outText: () => out.join(""),
    errText: () => err.join(""),
  };
}

const fakeClient = () => ({ capabilities: () => ({ provider: "fake" }) });

test("serve --help prints usage and exits 0", async () => {
  const cap = createCapture();
  const code = await runServeCli(["--help"], { stdout: cap.stdout, stderr: cap.stderr, env: {} });
  assert.equal(code, 0);
  assert.match(cap.outText(), /browsey serve/);
  assert.match(cap.outText(), /--insecure/);
});

test("serve refuses to start without BROWSEY_API_KEY and no --insecure", async () => {
  const cap = createCapture();
  const code = await runServeCli([], {
    createClient: () => fakeClient(),
    env: {},
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 2, "config error exits 2");
  assert.match(cap.errText(), /apiKey|insecure/i);
});

test("serve starts with BROWSEY_API_KEY and threads apiKey/insecure to the server", async () => {
  const { factory, captured } = fakeServerFactory();
  const cap = createCapture();
  const result = await runServeCli([], {
    createClient: () => fakeClient(),
    createServer: factory,
    env: { BROWSEY_API_KEY: "secret" },
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(typeof result, "object", "running case returns { server }");
  assert.ok(result.server, "server handle returned");
  assert.equal(captured.opts.apiKey, "secret");
  assert.equal(captured.opts.insecure, false);
  assert.equal(captured.opts.brain, undefined, "no brain without BROWSEY_BRAIN_* env");
  assert.equal(captured.listenHost, "127.0.0.1", "loopback default host");
  assert.equal(captured.listenPort, 3000, "default port");
  assert.match(cap.outText(), /listening on http:\/\/127\.0\.0\.1:3000/);
});

test("serve wires the brain when BROWSEY_BRAIN_API_KEY and BROWSEY_BRAIN_MODEL are set", async () => {
  const { factory, captured } = fakeServerFactory();
  const cap = createCapture();
  await runServeCli([], {
    createClient: () => fakeClient(),
    createServer: factory,
    env: {
      BROWSEY_API_KEY: "secret",
      BROWSEY_BRAIN_API_KEY: "sk-test",
      BROWSEY_BRAIN_MODEL: "openai/gpt-4o",
    },
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(typeof captured.opts.brain, "function", "brain wired from BROWSEY_BRAIN_* env");
  assert.match(cap.outText(), /brain: openai-compatible \(openai\/gpt-4o\)/);
});

test("serve wires the brain from OPENROUTER_API_KEY as a fallback credential", async () => {
  const { factory, captured } = fakeServerFactory();
  const cap = createCapture();
  await runServeCli([], {
    createClient: () => fakeClient(),
    createServer: factory,
    env: {
      BROWSEY_API_KEY: "secret",
      OPENROUTER_API_KEY: "sk-router",
      BROWSEY_BRAIN_MODEL: "anthropic/claude-3.5-sonnet",
    },
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(typeof captured.opts.brain, "function", "brain wired from OPENROUTER_API_KEY fallback");
});

test("serve wires no brain when a credential is set without BROWSEY_BRAIN_MODEL", async () => {
  const { factory, captured } = fakeServerFactory();
  const cap = createCapture();
  await runServeCli([], {
    createClient: () => fakeClient(),
    createServer: factory,
    env: { BROWSEY_API_KEY: "secret", BROWSEY_BRAIN_API_KEY: "sk-test" },
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(captured.opts.brain, undefined, "both key and model are required to wire a brain");
});

test("serve --insecure starts keyless and passes provider through", async () => {
  const { factory, captured } = fakeServerFactory();
  let clientOpts = null;
  const cap = createCapture();
  const result = await runServeCli(["--insecure", "--provider", "steel"], {
    createClient: (opts) => {
      clientOpts = opts;
      return fakeClient();
    },
    createServer: factory,
    env: {},
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.ok(result.server);
  assert.equal(captured.opts.insecure, true);
  assert.equal(captured.opts.apiKey, undefined);
  assert.equal(clientOpts.provider, "steel", "provider threaded into createClient");
});

test("serve honors --port and --host", async () => {
  const { factory, captured } = fakeServerFactory();
  const cap = createCapture();
  await runServeCli(["--port", "8080", "--host", "0.0.0.0"], {
    createClient: () => fakeClient(),
    createServer: factory,
    env: { BROWSEY_API_KEY: "secret" },
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(captured.listenPort, 8080);
  assert.equal(captured.listenHost, "0.0.0.0");
});

test("serve defaults its port from env PORT", async () => {
  const { factory, captured } = fakeServerFactory();
  const cap = createCapture();
  await runServeCli([], {
    createClient: () => fakeClient(),
    createServer: factory,
    env: { BROWSEY_API_KEY: "secret", PORT: "4321" },
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(captured.listenPort, 4321);
});

test("serve rejects an unknown flag with exit 2", async () => {
  const cap = createCapture();
  const code = await runServeCli(["--bogus"], {
    createClient: () => fakeClient(),
    env: { BROWSEY_API_KEY: "secret" },
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 2);
  assert.match(cap.errText(), /Unknown argument|Usage/i);
});

test("serve rejects an invalid --port with exit 2", async () => {
  const cap = createCapture();
  const code = await runServeCli(["--port", "abc"], {
    createClient: () => fakeClient(),
    env: { BROWSEY_API_KEY: "secret" },
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 2);
  assert.match(cap.errText(), /port/i);
});
