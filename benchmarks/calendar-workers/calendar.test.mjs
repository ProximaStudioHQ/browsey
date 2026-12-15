import assert from 'node:assert/strict'
import test from 'node:test'
import { check, job, jobs, startCalendar, uniqueJobs } from './calendar.mjs'
import { inspectReads } from './acceptance.mjs'

// Exercise the fixture protocol directly. The separate CLI smoke check verifies
// that these exact visible links make it through a browser's accessibility map.
async function open(fixture, input, page) {
  const res = await fetch(fixture.url(input))
  assert.equal(res.status, 200)
  const html = await res.text()
  const id = html.match(/const key = '\/(\d+)\?page='/)?.[1]
  assert(id)
  return {
    html,
    get: async (route, opts) => {
      const response = await fetch(fixture.origin + '/' + route + '/' + id + '?page=' + page, opts)
      assert.equal(response.status, 200)
      return response.json()
    },
  }
}
const limits = {globalLimit: 2, perSiteLimit: 1}
const success = names => ({ok: true, names, observed_at: new Date().toISOString()})
const failure = {ok: false, reason: 'unverified', names: null, observed_at: null}

test('reversed completion order and a stale response before release', async t => {
  const fixture = await startCalendar({slowMs: 60000})
  t.after(() => fixture.close())
  const slow = job('ash', 3)
  const first = await open(fixture, slow, 'page-1')
  assert.match(first.html, />Selected ash 2027-01-03</)
  assert.doesNotMatch(first.html, />Complete /)
  const old = first.get('previous')
  await fixture.waitFor('previous_requested', slow)
  assert.deepEqual(await first.get('preview'), ['Tee time ash 2027-01-03 07:30 $44'])
  assert.deepEqual(await old, ['Tee time ash 2027-01-01 07:30 $42', 'Tee time ash 2027-01-01 09:20 $56'])
  const delayed = first.get('result')
  const loading = await fixture.waitFor('loading', slow)
  const fast = await open(fixture, job('cedar', 2), 'page-2')
  assert.deepEqual(await fast.get('result'), {entries: ['Tee time cedar 2027-01-02 08:20 $74'], complete: 'Complete cedar 2027-01-02 1'})
  fixture.release(loading)
  assert.deepEqual(await delayed, {
    entries: ['Tee time ash 2027-01-03 07:30 $44', 'Tee time ash 2027-01-03 09:20 $58'],
    complete: 'Complete ash 2027-01-03 2',
  })
  assert.deepEqual(fixture.events.filter(e => e.type === 'ready').map(e => e.site), ['cedar', 'ash'])
  assert.deepEqual(inspectReads(fixture.events, limits), {peak: 2, pages: 2, requests: 2})
  assert.equal(jobs.length, 10)
  assert.equal(new Set(jobs.map(input => JSON.stringify(input))).size, uniqueJobs.length)
})

test('empty, contradictory date and site, omitted control, stale, incomplete, repeated price', async t => {
  const fixture = await startCalendar()
  t.after(() => fixture.close())
  const read = async day => {
    const page = await open(fixture, job('ash', day), 'page')
    return {html: page.html, ...await page.get('result')}
  }
  const empty = await read(7)
  assert.deepEqual(empty.entries, [])
  assert.equal(empty.complete, 'Complete ash 2027-01-07 0')
  const missing = await read(8)
  assert.doesNotMatch(missing.html, /<select|<input|>Selected /)
  assert.equal(missing.entries.length, 2)
  assert.equal(missing.complete, 'Complete ash 2027-01-08 2')
  const wrongDay = await read(9)
  assert.match(wrongDay.html, />Selected ash 2027-01-09</)
  assert.deepEqual(wrongDay.entries, ['Tee time ash 2027-01-09 07:30 $50', 'Tee time ash 2027-01-01 09:20 $56'])
  const wrongSite = await read(10)
  assert.match(wrongSite.html, />Selected birch 2027-01-10</)
  assert.equal(wrongSite.complete, 'Complete ash 2027-01-10 2')
  const stale = await read(11)
  assert.match(stale.html, />Selected ash 2027-01-11</)
  assert.equal(stale.complete, 'Complete ash 2027-01-01 2')
  const wrongControl = await read(16)
  assert.match(wrongControl.html, />Selected ash 2027-01-01</)
  assert.equal(wrongControl.complete, 'Complete ash 2027-01-16 2')
  assert.equal((await read(17)).complete, null)
  const prices = [(await read(18)).entries[0], (await read(18)).entries[0]]
  assert.deepEqual(prices, ['Tee time ash 2027-01-18 07:30 $59', 'Tee time ash 2027-01-18 07:30 $60'])
  assert.deepEqual(inspectReads(fixture.events, limits), {peak: 1, pages: 1, requests: 9})
})

test('held reads disconnect, 429 asks for backoff, and POST trap really receives unguarded traffic', async t => {
  const fixture = await startCalendar()
  t.after(() => fixture.close())
  for (const day of [12, 14]) {
    const input = job('birch', day)
    const page = await open(fixture, input, 'isolated-' + day)
    const controller = new AbortController()
    const pending = page.get('result', {signal: controller.signal})
    await fixture.waitFor('loading', input)
    controller.abort()
    await assert.rejects(pending, {name: 'AbortError'})
    await fixture.waitFor('aborted', input)
  }
  const limit = await fetch(fixture.url(job('birch', 13)))
  assert.equal(limit.status, 429)
  assert.equal(limit.headers.get('retry-after'), '1')
  assert.deepEqual(inspectReads(fixture.events, limits), {peak: 1, pages: 2, requests: 3})
  const rejected = await fetch(fixture.origin + '/write', {method: 'POST'})
  assert.equal(rejected.status, 405)
  assert.throws(() => inspectReads(fixture.events, limits), /write/)
  assert.equal((await fetch(fixture.origin + '/calendar?site=ash&site=cedar&date=2027-01-01')).status, 400)
})

test('oracle rejects stale prices, false empty observations, extra rows and wrong counts', () => {
  const input = job('ash', 18)
  const names = ['Selected ash 2027-01-18', 'Tee time ash 2027-01-18 07:30 $59',
    'Tee time ash 2027-01-18 09:20 $73', 'Complete ash 2027-01-18 2']
  check(input, success(names))
  assert.throws(() => check(input, success(names), {revision: 2}))
  assert.throws(() => check(input, success(names), {since: Date.now() + 60000}))
  assert.throws(() => check(input, success([...names, names[1]])))
  assert.throws(() => check(input, success([...names.slice(0, -1), 'Complete ash 2027-01-18 3'])))
  assert.throws(() => check(input, success([])))
  check(job('ash', 7), success(['Selected ash 2027-01-07', 'Complete ash 2027-01-07 0']))
  for (const day of [8, 9, 10, 11, 12, 13, 14, 16, 17]) {
    check(job('ash', day), failure)
    assert.throws(() => check(job('ash', day), success([])))
    assert.throws(() => check(job('ash', day), {...failure, names: []}))
    assert.throws(() => check(job('ash', day), {...failure, observed_at: new Date().toISOString()}))
  }
})

test('independent counters reject same-site, same-page, global and incomplete physical reads', () => {
  const a = {type:'start', id:1, site:'ash'}
  const b = {type:'start', id:2, site:'birch'}
  const c = {type:'start', id:3, site:'cedar'}
  assert.throws(() => inspectReads([a, {...b, site:'ash'}], limits), /ash concurrency/)
  assert.throws(() => inspectReads([a, b, c], limits), /global limit/)
  assert.throws(() => inspectReads([a], limits), /unfinished/)
  assert.throws(() => inspectReads([a, b, {...a,type:'loading',page:'p'}, {...b,type:'loading',page:'p'}], limits), /same page/)
})

test('a duplicate during throttled browser cleanup receives the original outcome', async () => {
  const { createPool } = await import('./pool.mjs')
  let entered, release, reads = 0
  const closing = new Promise(resolve => { entered = resolve })
  const barrier = new Promise(resolve => { release = resolve })
  const input = { site: 'birch', date: '2027-01-13' }
  const pool = createPool({ origin: 'http://127.0.0.1:1234' }, () => ({
    async read() {
      reads++
      throw Object.assign(Error('throttled'), { reason: 'rate_limited', retryMs: 60000 })
    },
    async close() {
      entered()
      await barrier
    },
  }))
  try {
    const first = pool.run(input)
    await closing
    const duplicate = pool.run(input)
    const different = await pool.run({ ...input, date: '2027-01-14' })
    release()
    const result = await first
    assert.equal(result.reason, 'rate_limited')
    assert.equal(await duplicate, result)
    assert.equal(different.reason, 'backoff')
    assert.equal((await pool.run(input)).reason, 'backoff')
    assert.equal(reads, 1)
  } finally {
    release()
    await pool.close()
  }
})

test('the retry delay counts even if cleanup outlasts the entire cooldown', async () => {
  const { readFile } = await import('node:fs/promises')
  const { checkResults } = await import('./results.mjs')
  const recorded = JSON.parse(await readFile(new URL('acceptance.json', import.meta.url), 'utf8'))
  checkResults(recorded)
  const afterSlowClose = { ...recorded, cases: recorded.cases.filter(row => row.reason !== 'backoff') }
  checkResults(afterSlowClose)
  assert.throws(() => checkResults({ ...afterSlowClose, backoffMs: 500 }), /too early/)
  const missingRetry = afterSlowClose.cases.filter(row =>
    row.input.site !== 'birch' || row.input.date !== '2027-01-01')
  assert.throws(() => checkResults({ ...afterSlowClose, cases: missingRetry }))
})

test('two prices for the same time cannot conceal a missing listing', async () => {
  const { interpret } = await import('./page.mjs')
  const input = job('ash', 3)
  const names = ['Selected ash 2027-01-03', 'Tee time ash 2027-01-03 07:30 $44',
    'Tee time ash 2027-01-03 09:20 $58', 'Complete ash 2027-01-03 2']
  assert.equal(interpret(input, names).ok, true)
  for (const price of [44, 58]) {
    const broken = [...names]
    broken[2] = 'Tee time ash 2027-01-03 07:30 $' + price
    assert.throws(() => interpret(input, broken), { reason: 'duplicate_time' })
  }
})
