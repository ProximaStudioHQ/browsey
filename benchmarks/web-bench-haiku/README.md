# What did Haiku’s tests catch after the blog changed?

December 11, 2026 · One React app per setup · Claude Haiku 5.5, medium effort · Browsey `11de68e`

These results describe a build from before the 1.9.0 release candidate. To inspect the same toolkit source in this repository, use commit `1a89bfa11bfb871a37d4931921a5e5a548499848`.

We gave Claude Code ten [ByteDance Web-Bench assignments](https://github.com/bytedance/web-bench/tree/7b31ca2b786eef120dd49ce63dd03d0c0006046d/projects/react) in three rounds and asked it to leave automated tests behind. Then we froze the tests, broke one thing at a time and ran them again without an agent. The bugs were ours. Haiku never saw them or the upstream tests.

**The clearest result was reuse.** When asked to use Browsey, Haiku saved two test suites, grew the set to four, then six. After adding editing and search, it ran all four earlier suites unchanged. The six Browsey suites caught nine of ten planted bugs twice each. The Playwright checks in that same project caught all ten. This was a supplemental run with an explicit instruction to use Browsey.

<picture>
  <source media="(max-width: 700px)" srcset="../../docs/images/benchmark-mobile.svg">
  <img width="100%" src="../../docs/images/benchmark.svg" alt="Claude Code alone caught two of eight shared bugs. The requested Browsey suites caught seven. The agent saved two, then four, then six Browsey suites.">
</picture>

**Why 7/8 in this chart?** We can compare eight bugs across projects. The baseline tests caught two. The requested Browsey suites caught seven. They missed a change in row height. Playwright caught all eight, so the combined command also scored eight. The [case breakdown](../../README.md#what-did-the-tests-catch) and [method](method.md) explain the exclusions.

## One failure you can inspect

The blog starts with two posts. We froze the header count at two, then ran Haiku's [existing delete test](suites/blog-delete.suite.json). The click worked. Only “Morning” remained. The counter still read **2**. Browsey returned `element_text`, expected `"1"`, observed `"2"`, plus this screenshot. The magenta block masks the search field in the captured evidence.

![The header shows 2 even though the list contains only Morning](counter.png)

| After this round | New Browsey suites | Previous suites unchanged | Total |
| --- | --- | ---: | ---: |
| Read posts and open the form | [Selection](suites/blog-selection.suite.json), [form open and close](suites/create-blog-modal.suite.json) | — | 2 |
| Add and delete posts | [Submit](suites/blog-form-submit.suite.json), [delete](suites/blog-delete.suite.json) | 2/2 | 4 |
| Edit and search | [Edit](suites/blog-edit.suite.json), [search](suites/blog-search.suite.json) | 4/4 | 6 |

We compared file hashes and matched them to [execution receipts](retention.json) on the working app. The first runner printed only a count, so we checked those two hashes in a separate clean replay. Both final replays returned all six hashes. This establishes reuse of the files. The agent still spent tokens reading, writing and running tests during development.

## Did giving Haiku Browsey improve the result?

**We saw no additional bugs caught over Playwright.** Each row below measures the complete test command the agent wrote, including any other tools it used. Stock had the shared app and Node tooling. The other setups added browser tools. Only the last row specifically required Browsey.

| Setup | Original Web-Bench checks passed | Bugs caught out of 8 comparable cases | False alarms in 4 runs | Model cost for all three rounds | Two clean replay times |
| --- | ---: | ---: | ---: | ---: | ---: |
| Stock Claude Code | 23/29 | 2/8 | 0/4 | $0.1312 | 0.88s, 1.00s |
| Playwright | 23/29 | 8/8 | 0/4 | $0.1150 | 4.21s, 3.87s |
| Playwright + optional Browsey | 28/29 | 8/8 | 0/4 | $0.1151 | 27.94s, 27.55s |
| Playwright + requested Browsey, supplemental | 28/29 | 8/8 | 0/4 | $0.2184 | 43.59s, 42.92s |

The agent chose Playwright first when Browsey was optional. It later added one Browsey suite, then two more. All four projects could replay their saved tests with **zero model calls**. Model cost is Claude Code's list-price estimate. Replay times include different amounts of work on different implementations, with other grading jobs running concurrently. We found no evidence of lower model spend or faster replay from adding Browsey here.

**Why eight comparable bugs?** Stock and Playwright already failed the upstream checks for creating and editing a post before we broke those actions. We excluded those two cases from everyone's comparison. Every Browsey project passed the relevant ten checks before mutation, so all ten could be evaluated within those projects. The four harmless runs per setup cover two small edits twice each.

**Why 23 versus 28?** Five upstream checks matched both visible post text and a hidden text area in two implementations. One more expected “Edit Blog” where task 9 requested “Edit Form”. In a separate [diagnostic copy](harness/diagnose.py), we restricted those text matches to visible elements and accepted either heading. All four apps then passed 29/29 and the broken create and edit actions failed their targeted checks. The table retains the original scores. The apparent gap gives little reason to conclude that Browsey improved the implementation.

## Which failures came from Browsey?

We read each tool's output separately. In the requested run Browsey ran first. Its saved suites produced the following results on both invocations. Playwright caught every case in both combined projects, including the one layout bug Browsey missed.

| Planted bug | Browsey evidence in the requested run |
| --- | --- |
| Greeting changed | The form closed but the [expected greeting was missing](greeting.png). |
| Rows grew from 40 to 67 pixels | **Missed.** No saved suite checked row height. |
| Travel showed the wrong detail | The [selected post said “I love cycling!”](detail.png) instead of “I love traveling!” |
| Close stopped working | One modal remained visible where zero were expected. |
| Form-open count stuck | Expected two opens, observed one. |
| Submit stopped working | The duplicate-title warning never appeared after Save. |
| Post count stuck | The list lost one post but the header still showed two. |
| Delete stopped working | Two items remained and Travel stayed selected. |
| Edit stopped working | The expected edit dialog never appeared. |
| Search ignored typing | Filtering for “trav” still showed two rows. |

In the **optional** run, the agent put a 40-second limit on Browsey. Seven of 20 broken replays hit that limit. We credited no timeout by itself. Playwright had already produced specific failures. In a separate single pass with a longer deadline, those three Browsey suites flagged 7/10, missing the greeting, row height and search. [One recorded failure](travel.png) shows the wrong Travel detail.

## How far the evidence goes

This is a small adaptation of a public task set. There was one project per setup. Most faults were introduced at the browser level, so browser tests had a large advantage over stock's component and state tests. We did not test how much work it takes to update a suite after a major redesign. To measure maintenance savings, the next study should give each setup the same sequence of application revisions and measure the cost to restore coverage after each change.

[Method and limits](method.md) · [Recorded scores and failure excerpts](results.json) · [Tool-specific evidence and modified grader](diagnostics.json) · [Original protocol](harness/protocol.md)

To check the saved numbers and suite hashes locally, run `uv run --offline --no-project python harness/check_results.py` from this directory. This reads the evidence files without launching an agent or a browser. The other harness scripts document the original local environment and require the separate workspaces described in the method.

