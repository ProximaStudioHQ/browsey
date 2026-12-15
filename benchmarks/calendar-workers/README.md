# Reusing browsers for calendar lookups

How much time does it save to keep the same browser open while checking nine dates across three sites? Can the browser tell a genuinely empty day from one that still shows yesterday’s prices?

The [fixture](calendar.mjs) serves synthetic listings on a random loopback port. Each successful result has to match the site and date shown in the controls, the selection label, every time and price, and a final count. An empty day needs an explicit zero. A failed read returns no rows and no observation time. The consumer decides when to schedule the next refresh and how long to keep the last good data.

## Observations

We repeated each nine-lookup batch four times on one Apple silicon Mac, rotating the order. All 144 observations matched the fixture. Reusing a single browser reduced median batch time from 16.18 to 5.10 seconds compared with launching the same worker afresh for each lookup. A second browser reduced it to 3.66 seconds and roughly doubled the measured peak memory.

| Execution mode | Batch time | Lookups/min | Median completion | 95th percentile | Peak browser RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fresh CLI session per lookup | 22.97 s | 23.5 | 13.07 s | 23.21 s | 1,181 MiB |
| Fresh browser per lookup in one Node process | 16.18 s | 33.4 | 10.20 s | 16.21 s | 1,187 MiB |
| One reused browser | 5.10 s | 105.9 | 4.18 s | 4.80 s | 1,209 MiB |
| Two reused browsers, one lookup per site at a time | 3.66 s | 147.6 | 2.95 s | 3.33 s | 2,396 MiB |

Batch time, throughput and peak memory are medians of four batches. Completion times run from batch submission to a verified answer, including queueing. The 95th percentile is the 35th of 36 sorted times per mode. Batch time includes closing browsers. RSS sums resident memory of the Chrome processes and descendants sampled roughly every 200 ms. Shared memory may count more than once. A short peak can fall between samples.

The CLI opens a fresh session per lookup in a shared runtime. It polls the page map for the final rows and separately checks both live selections with a CSS query. The fixture keeps its result stable once complete. A site that changes between those two calls could produce inconsistent observations. The other modes read the completed rows and the selected values in one browser turn. The [selection test](selection.test.mjs) changes just the live site or date while leaving the labels correct. Both readers must reject each mismatch. They also reject repeated times even when the page reports the expected number of rows. The fixture has one price per time at a given site on a given date. Only the independent test knows the exact inventory. A site that consistently reports a plausible but incorrect price cannot be checked for accuracy from that page alone. Compare the second and third rows to isolate reuse. A live site might spend most of its time waiting on the network. These timings cover one fixture on one host.

The [recorded batches](measurements.jsonl) used the 1.9.0 source at `4ad55af`, macOS arm64, Node 24.22.2, Agent Browser 0.25.4 and local Chrome. Those timings precede the extra duplicate-time check. They replace a preliminary comparison in which the CLI checked only the printed selection. This experiment makes no requests to booking sites.

## Reproduce locally

Use a checkout with `npm ci` completed. Set `AGENT_BROWSER_EXECUTABLE_PATH` to the absolute path of the installed Chrome executable. The timing script uses a POSIX shell and `ps`.

```sh
node --test benchmarks/calendar-workers/calendar.test.mjs
BROWSEY_RUNTIME_E2E=1 node --test benchmarks/calendar-workers/selection.test.mjs
node benchmarks/calendar-workers/run.mjs
node benchmarks/calendar-workers/measure.mjs \
  cli fresh serial parallel fresh serial parallel cli \
  serial parallel cli fresh parallel cli fresh serial > /tmp/calendar-batches.jsonl
node benchmarks/calendar-workers/report.mjs /tmp/calendar-batches.jsonl
```

A separate test holds cleanup open after a rate limit response and requests the same date again. Both callers must receive the same result. A different date on that site has to wait. With the earlier implementation the second caller got a different result even though it joined the same request.

The timing script stops on the first incorrect observation. Run `node benchmarks/calendar-workers/report.mjs` without a path to recompute the table from the included records. Each line describes a completed batch. The [fault check](acceptance.mjs) separately exercises duplicate requests, cancellation of one subscriber, out-of-order completions, repeated prices that change on refresh, missing controls, wrong dates and sites, incomplete results, throttling, timeout and an abrupt crash of the isolated test browser during a pending read and recovery on a new page. A server counter checks that a prohibited POST never arrives. The [recorded results](acceptance.json) include expected failures. There are 26 required outcomes plus a backoff response when cleanup finishes before the one-second retry interval ends. In both cases the fixture verifies the actual time between requests. The process exits nonzero on an unexpected outcome.

The [pool](pool.mjs) accepts only the fixture's site and date values. Each worker owns one browser page and runs one lookup at a time. Two callers asking for the same site and day while a read is pending share it. Once it finishes the next caller starts a new read. Throttled sites wait for their retry interval. The browser runs under Browsey’s protocol read-only policy. Every result reports disabled console and network evidence. This example shares a browser within a single synthetic trust boundary. Separate user profiles and production sites need their own isolation and scheduling decisions.
