# Frontend verification

A suite declares an observable result for a change. For example, an approval can show a success message even when the server rejected it. A meaningful test checks the request, the rendered order status and the browser's ability to observe both.

1. `cli/verify.mjs` resolves the suite, its baseline directory and any explicitly trusted host predicates. `suite.mjs` validates JSON before a browser starts. `adhoc.mjs` uses the same parser and runner.
2. `runner.mjs` owns one session. It marks the event stream, calls the existing typed action or command once, and evaluates all expectations for that step. Suite checks use the final page and the complete event stream. A failed prerequisite skips dependent steps. [Cleanup](cleanup.mjs) allows 31 seconds per stop attempt and 5 seconds to close the observer. Retry a settled failure once. A timed-out stop may still be running, so report it without starting a second stop.
3. `observation.mjs` connects to the provider's blank page. `native-observer.mjs` records HTTP and console facts before target navigation. A mark scopes a step, while the full-session snapshot also contains startup and between-step events. Listener loss, overflow and unfinished work are evidence failures. One case is allowed: a request may still be running when a step ends, if the step makes no claim about requests. The step lists it, and it must have finished by the final window.
4. `checks.mjs` routes assertions to the existing page-map evaluator, an exact page inspection, a network predicate or a trusted project function. `visual.mjs` reads reviewed PNGs and returns measured differences. A suite is allowed to submit a test form. Recipe replay has its own restricted acquisition policy.
5. `diagnostics.mjs` stores bounded details and a masked screenshot on failure. Keep raw field values, headers, response bodies and provider connection details out of receipts and artifacts. Include the observation scope whenever absence is asserted.

[Suite authoring workflow](../../skills/browsey/references/authoring.md) · [Real CLI regression](../../test/verify/order-live.test.mjs)
