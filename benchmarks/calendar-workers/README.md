# Reusing browsers for calendar lookups

How much time does it save to keep the same browser open while checking nine dates across three sites? Can the browser tell a genuinely empty day from one that still shows yesterday’s prices?

The [fixture](calendar.mjs) serves synthetic listings on a random loopback port. Each successful result has to match the site and date shown in the controls, the selection label, every time and price, and a final count. An empty day needs an explicit zero. A failed read returns no rows and no observation time. The consumer decides when to schedule the next refresh and how long to keep the last good data.

## Observations

We repeated each nine-lookup batch four times on one Apple silicon Mac, rotating the order. All 144 observations matched the fixture. Reusing a single browser reduced median batch time from 15.81 to 5.09 seconds compared with launching the same worker afresh for each lookup. A second browser reduced it to 3.58 seconds and roughly doubled the measured peak memory.

| Execution mode | Batch time | Lookups/min | Median completion | 95th percentile | Peak browser RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fresh CLI session per lookup | 19.43 s | 27.8 | 11.40 s | 19.61 s | 1,185 MiB |
| Fresh browser per lookup in one Node process | 15.81 s | 34.2 | 9.84 s | 15.89 s | 1,190 MiB |
| One reused browser | 5.09 s | 106.1 | 4.17 s | 4.78 s | 1,212 MiB |
| Two reused browsers, one lookup per site at a time | 3.58 s | 151.1 | 2.83 s | 3.23 s | 2,400 MiB |

Batch time, throughput and peak memory are medians of four batches. Completion times run from batch submission to a verified answer, including queueing. The 95th percentile is the 35th of 36 sorted times per mode. Batch time includes closing browsers. RSS sums resident memory of the Chrome processes and descendants sampled roughly every 200 ms. Shared memory may count more than once. A short peak can fall between samples.

The CLI opens a fresh session per lookup in a shared runtime and polls the page map. The other modes use the same in-process reader with a fixed DOM inspection. Compare the second and third rows to isolate reuse. A live site might spend most of its time waiting on the network. These timings cover one fixture on one host.

The [recorded batches](measurements.jsonl) used the private 1.9.0 source at `dd54963`, macOS arm64, Node 24.22.2, Agent Browser 0.25.4 and local Chrome. The fault checks below also run on the updated implementation, which rechecks the completion text in the same browser turn as the controls. This is a development experiment. It makes no requests to booking sites.

## Reproduce locally

Use a checkout with `npm ci` completed. Set `AGENT_BROWSER_EXECUTABLE_PATH` to the absolute path of the installed Chrome executable. The timing script uses a POSIX shell and `ps`.

```sh
node --test benchmarks/calendar-workers/calendar.test.mjs
node benchmarks/calendar-workers/run.mjs
node benchmarks/calendar-workers/measure.mjs \
  cli fresh serial parallel fresh serial parallel cli \
  serial parallel cli fresh parallel cli fresh serial
```

A separate test holds cleanup open after a rate limit response and requests the same date again. Both callers must receive the same result. A different date on that site has to wait. With the earlier implementation the second caller got a different result even though it joined the same request.

The timing script stops on the first incorrect observation. Each line describes a completed batch. The [fault check](acceptance.mjs) separately exercises duplicate requests, cancellation of one subscriber, out-of-order completions, repeated prices that change on refresh, missing controls, wrong dates and sites, incomplete results, throttling, timeout and a controlled browser shutdown. A server counter checks that a prohibited POST never arrives. The [recorded results](acceptance.json) include expected failures. There are 26 required outcomes plus a backoff response when cleanup finishes before the one-second retry interval ends. In both cases the fixture verifies the actual time between requests. The process exits nonzero on an unexpected outcome.

The [pool](pool.mjs) accepts only the fixture's site and date values. Each worker owns one browser page and runs one lookup at a time. Two callers asking for the same site and day while a read is pending share it. Once it finishes the next caller starts a new read. Throttled sites wait for their retry interval. The browser runs under Browsey’s protocol read-only policy. Every result reports disabled console and network evidence. This example shares a browser within a single synthetic trust boundary. Separate user profiles and production sites need their own isolation and scheduling decisions.
