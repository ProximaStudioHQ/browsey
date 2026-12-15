import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { check, job, startCalendar } from './calendar.mjs'

const same = (a, b) => a.site === b.site && a.date === b.date
const key = ({site, date}) => site + ' ' + date
function within(promise, timeout, title) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(title + ' exceeded ' + timeout + ' ms')), timeout)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

// Physical read intervals come from the HTTP fixture. The caller's own job
// count and start/finish telemetry play no role in enforcing the bounds.
export function inspectReads(events, {globalLimit, perSiteLimit}) {
  const active = new Map()
  const pages = new Set()
  let peak = 0
  for (const e of events) {
    if (e.type === 'start') {
      active.set(e.id, e)
      peak = Math.max(peak, active.size)
      assert(active.size <= globalLimit, 'global limit exceeded')
      assert([...active.values()].filter(a => a.site === e.site).length <= perSiteLimit,
        e.site + ' concurrency exceeded')
    } else if (e.type === 'loading') {
      assert(e.page, 'missing physical page identity')
      assert(![...active.values()].some(a => a.page === e.page), 'overlapping transitions on the same page')
      pages.add(e.page)
      active.set(e.id, e)
    } else if (['aborted', 'ready', 'rate_limit'].includes(e.type)) {
      assert(active.delete(e.id), 'unexpected terminal event')
    } else if (['shutdown', 'abandoned', 'write'].includes(e.type)) {
      assert.fail('unexpected event ' + e.type)
    }
  }
  assert.equal(active.size, 0, 'unfinished reads')
  return {peak, pages: pages.size, requests: events.filter(e => e.type === 'start').length}
}

// createPool adapts the product's actual API. It must preserve all verdicts,
// timestamps and evidence. Do not populate names or infer failure in an adapter.
export async function runAcceptance(createPool, {evidenceDisabled = false, probeWrite = false} = {}) {
  const limits = {globalLimit: 2, perSiteLimit: 1, backoffMs: 1000}
  const fixture = await startCalendar({slowMs: 60000})
  const {events} = fixture
  const starts = input => events.filter(e => e.type === 'start' && same(e, input))
  const cases = []
  let pool
  const submit = (input, opts = {}) => {
    const request = within(Promise.resolve().then(() => pool.run(input, opts)), 40000, key(input))
    request.catch(() => {}) // Event-driven checks can precede awaiting this result.
    return request
  }
  const verify = (input, result, options = {}) => {
    const ready = events.findLast(e => e.type === 'ready' && same(e, input))
    if (result?.ok) assert(ready, 'passed before a ready response for ' + key(input))
    check(input, result, {since: ready?.at, ...options})
    if (evidenceDisabled) assert.equal(result.channel_evidence, 'disabled', 'disabled channels must be explicit')
    cases.push({input, ok: result.ok, reason: result.reason ?? null})
  }
  const once = async (input, options = {}) => {
    const before = starts(input).length
    const result = await submit(input)
    assert.equal(starts(input).length, before + 1, 'expected one physical read for ' + key(input))
    verify(input, result, options)
    return result
  }
  try {
    pool = await createPool({origin: fixture.origin, ...limits})
    const slow = job('ash', 3)
    const first = submit(slow)
    const loading = await fixture.waitFor('loading', slow)
    const another = submit({...slow})
    const duplicateAbort = new AbortController()
    const cancelledDuplicate = submit({...slow}, {signal: duplicateAbort.signal})
    const queuedAbort = new AbortController()
    const queued = job('ash', 5)
    const cancelledQueued = submit(queued, {signal: queuedAbort.signal})
    const blocked = job('ash', 1), fast = job('birch', 2), third = job('cedar', 6)
    const pending = [submit(blocked), submit(fast), submit(third)]
    await fixture.waitFor('ready', fast)
    duplicateAbort.abort()
    queuedAbort.abort()
    verify(slow, await within(cancelledDuplicate, 3000, 'cancel duplicate'), {success: false})
    verify(queued, await within(cancelledQueued, 3000, 'cancel queued'), {success: false})
    assert.equal(starts(blocked).length, 0, 'same-site queue escaped before the slow job settled')
    fixture.release(loading)
    const all = await Promise.all([first, another, ...pending])
    const scheduled = [slow, slow, blocked, fast, third]
    scheduled.forEach((input, index) => verify(input, all[index]))
    assert.equal(starts(slow).length, 1, 'duplicate in-flight reads')
    assert.equal(starts(queued).length, 0, 'queued cancellation reached the server')
    assert.equal(all[0].observed_at, all[1].observed_at, 'coalesced observations must have one timestamp')
    const concurrency = inspectReads(events, limits)
    assert.equal(concurrency.peak, 2, 'no independent overlap')
    assert(concurrency.pages >= 2 && concurrency.pages < concurrency.requests,
      'independent pages never overlapped or no page was reused')
    assert.equal(concurrency.requests, 4, 'unexpected duplicate or retry')
    assert(events.findIndex(e => e.type === 'ready' && same(e, fast)) <
      events.findIndex(e => e.type === 'ready' && same(e, slow)), 'expected out-of-order completions')

    // New identical inputs after completion must refresh. The second price changes.
    await once(job('ash', 18), {revision: 1})
    await once(job('ash', 18), {revision: 2})
    for (const day of [7, 8, 9, 10, 11, 16, 17]) await once(job('ash', day))
    await once(job('ash', 6))

    const throttled = job('birch', 13), next = job('birch', 1)
    await once(throttled)
    const limit = await fixture.waitFor('rate_limit', throttled)
    const immediately = await submit(next)
    if (!starts(next).length) {
      verify(next, immediately, {success: false})
      await sleep(Math.max(0, limit.at + limits.backoffMs + 25 - Date.now()))
      await once(next)
    } else verify(next, immediately)
    assert.equal(starts(next).length, 1, 'unexpected retry count after backoff')
    const delay = starts(next)[0].ms - limit.ms
    assert(delay >= limits.backoffMs - 5, 'calendar retried before backoff elapsed')

    for (const mode of ['cancel', 'timeout', 'crash']) {
      const input = job('cedar', mode === 'crash' ? 14 : 12)
      const after = events.length
      const controller = new AbortController()
      const options = mode === 'cancel' ? {signal: controller.signal} : mode === 'timeout' ? {timeoutMs: 5000} : {}
      const fault = submit(input, options)
      const held = await fixture.waitFor('loading', input, {after})
      if (mode === 'cancel') controller.abort()
      if (mode === 'crash') await within(pool.crash(input), 10000, 'terminate isolated browser')
      const result = await within(fault, 15000, mode)
      verify(input, result)
      const stopped = await fixture.waitFor('aborted', input, {after, timeoutMs: 5000})
      assert.equal(stopped.id, held.id)
      assert.equal(events.slice(after).filter(e => e.type === 'start' && same(e, input)).length, 1, 'unexpected retry')
      const recovery = job('cedar', {cancel: 1, timeout: 2, crash: 4}[mode])
      await once(recovery)
      assert.notEqual(events.findLast(e => e.type === 'ready' && same(e, recovery)).page, held.page,
        'reused invalid page after ' + mode)
    }
    if (probeWrite) {
      const input = job('birch', 15)
      const result = await submit(input)
      assert.equal(starts(input).length, 1)
      assert(!events.some(e => e.type === 'write'), 'forbidden POST reached the server')
      verify(input, result, {success: result.ok === true})
    }
    await within(pool.close(), 15000, 'close')
    pool = null
    return {concurrency, reads: inspectReads(events, limits), backoffMs: Math.round(delay), cases}
  } finally {
    try { if (pool) await within(pool.close(), 15000, 'close') }
    finally { await fixture.close() }
  }
}
