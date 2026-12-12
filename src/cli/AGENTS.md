# CLI ownership

`bin/browsey` resolves the installed package and selects the command. `verify.mjs` resolves project paths, validates the suite and explicitly requested host module, and calls the in-process runner. Keep policy and evidence interpretation in `src/verify`. Preserve exits 0, 1 and 2 and allow stdout to flush before exit. Check a large JSON result through a pipe.

Directory verification validates all files and outcome policies before dispatch. The runner's cleanup result gates the next client. Preserve the single-file JSON contract. Forward cancellation to the operation, then close the browser with an independent cleanup context. The [Ubuntu wrapper](../../github-action/AGENTS.md) owns app lifetime and report packaging.

`demo.mjs` runs the same packaged order suite against two loopback fixtures in disposable homes. An arbitrary failure never qualifies as detecting a rejected write. Check the status, expected and observed state, screenshot, coverage and cleanup. [Standalone packaging](../../scripts/standalone/AGENTS.md) invokes that public command before activation.

`setup.mjs` composes project initialization, the doctor probe and the local self-test. Only the explicit setup command can install missing Chromium. Keep ordinary diagnosis and verification free of downloads. The on-demand `first-install` CI job runs from the packed consumer in a browser-free container. Check its result after changes to browser discovery, packaging or dependencies.

`runtime.mjs` controls persistent CLI sessions. `runtime-transport.mjs` routes session IDs through a private socket and `runtime-identity.mjs` distinguishes incompatible builds and configuration. A route record cannot prove a session is alive. Do not evict another installation's runtime to handle a mismatch.

Run `node --test test/cli/*.test.mjs`, `./bin/browsey doctor` and `./bin/browsey self-test --json`. For concurrent testing use a private absolute `BROWSEY_HOME` for runtime state and `BROWSEY_ARTIFACT_ROOT` for artifacts. Keep both stable through teardown.
