# How the Haiku pilot works

The experiment asks two questions about a single React blog. How much of the requested app did Claude Code deliver? What would the checks it left in the repository catch on the next change?

## Shared assignment

We adapted tasks 1–10 of [ByteDance Web-Bench React](https://github.com/bytedance/web-bench/tree/7b31ca2b786eef120dd49ce63dd03d0c0006046d/projects/react). Each setup started from the same `src-init` files. A new Claude Code session received the exact descriptions of each batch, the requirements so far, and the [same project instructions](harness/study.py). The project files, including tests, carried forward. We grouped the tasks into three batches to observe maintenance across changes.

| Through task | New user actions | Cumulative upstream checks |
| --- | --- | ---: |
| 5 | Choose a post and open, close and reopen a form | 12 |
| 8 | Create and delete posts, prevent duplicate titles and update counts | 21 |
| 10 | Edit posts and filter the list | 29 |

We used Claude Code 2.1.341, `claude-haiku-5-5` at medium effort, in restricted safe mode. Local file tools, `npm run build` and `npm run verify` were available in each isolated project. No external MCP servers, new dependency installs by the agent or feedback from the grader. All projects had Node 24.22.2, React 18.3.1, TypeScript 5.9.3 and a running Vite 7.3.8 server. The single verification entry point was `node verify.mjs`, with the app address supplied in `BASE_URL`. Each round had a 12-minute safety limit and a $0.80 list-price budget. The cost column sums Claude Code's reported model usage, including retries and tool results, before rounding. It excludes preflight, setup, browser compute, human time and grading. These figures are list-price equivalents for subscription use.

- **Stock** had the starter app and built-in tools. This is a restricted baseline without an added browser library.
- **Playwright** added Playwright 1.64.0, Chromium and a short usage guide.
- **Browsey optional** added Browsey at `11de68e19c615f85092cd93c908ece3b93001f29` and its skill to that Playwright setup. Haiku chose how to test.
- **Browsey requested** was a supplemental run added after the optional agent initially chose Playwright. It [explicitly asked](harness/directed.py) Haiku to save and run Browsey suites. It retained access to Playwright.

## Independent scoring

**App behavior.** We kept the test files out of the agent workspaces. Every checkpoint ran the original Web-Bench Playwright specifications and upstream helper unedited. The local harness provided the server, Chromium and [runner settings](harness/verifier/playwright.config.js), with two workers and no retries. This is a custom pilot, outside the official Web-Bench leaderboard. The reference app passed 29/29. Task 9 asks for “Edit Form” and the [test](https://github.com/bytedance/web-bench/blob/7b31ca2b786eef120dd49ce63dd03d0c0006046d/projects/react/test/task-9.spec.js) expects “Edit Blog”. We retained that test as written.

**Protection the agent left behind.** We froze the source and the agent's own tests. One at a time, we applied [the same fault rules](harness/defects.py) to disposable copies. Examples include 67-pixel rows where the requirement is 40, a click that no longer closes the form, and a list count that stays at two after creating a third post. We also tried a body class and data attribute, and a comment and whitespace change. ByteDance's checks confirmed all ten faults and remained green on both controls in its own reference app.

A fault is eligible only if the corresponding independent test passed before the change and failed afterward. A saved check gets credit only if the original verification command passed on the unmodified build, then failed for the relevant reason on the changed build. The final checkpoint uses two independent invocations per variant, including the original and controls. Earlier checkpoints use one and are exploratory. No agent handled these replays. A missing or unreliable verification command cannot claim coverage. Raw exit codes are in [results.json](results.json). A red exit is a candidate detection until its failure log is reviewed.

## Reading the evidence

The [results](results.json) are keyed by setup and last completed task. The number of attempts is per batch. Model cost accumulates across batches. The field `playwright_import` records whether the runner itself contains the word “playwright”. Some runners delegated to a separate file, so use the [per-tool output](diagnostics.json) to determine which checks actually ran. The `trips` and `valid` lists are local to each implementation. Taking the intersection of all final `valid` lists gives cases 1–5, 7, 8 and 10.

The diagnostic grader made six post-body lookups visible-only and accepted either edit heading. With that grader, the broken submit action left the new row absent and the broken edit action timed out while waiting for the hidden title input to become editable. We kept the original test statuses in the comparison. The separate Browsey-only diagnostic for the optional project allowed 150 seconds per invocation. It retained the original suite files and omitted the agent's wrapper.

The [harness](harness) is a record of the local run. It assumed a pinned Web-Bench checkout in `web-bench/`, a preinstalled Vite starter in `base/`, the CLI tarball in `ref/`, an isolated copy of the upstream tests and dependencies in `verifier/`, and a local Chromium headless shell at Playwright revision 1248. The raw agent sessions and generated workspaces remain in a separate private archive. The [offline check](harness/check_results.py) uses only the included evidence and Python's standard library.

## Scope

There is one implementation per setup. The tasks are related, and two agents may choose different architectures. Eight faults target browser behavior via HTML, events or CSS. The other two change source text. This design intentionally emphasizes browser-visible regressions and underrepresents defects in state logic or backend code. The two harmless edits are small. The pilot cannot establish a typical detection rate, total engineering savings, or how other models would perform. A combined runner must be inspected to distinguish Browsey from Playwright.

[Initial protocol](harness/protocol.md) · [Project runner](harness/study.py) · [Replay grader](harness/grade.py) · [Raw score extraction](harness/summarize.py)
