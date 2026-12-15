import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

const sites = ['ash', 'birch', 'cedar']
const days = Array.from({length: 18}, (_, i) => '2027-01-' + String(i + 1).padStart(2, '0'))
export const job = (site, day) => {
  assert(sites.includes(site) && Number.isInteger(day) && days[day - 1], 'Unknown fixture input')
  return Object.freeze({site, date: days[day - 1]})
}

// One repeated in-flight input. Submit as one batch for coalescing or use the
// deduplicated list in all three timing arms and count successful physical reads.
export const jobs = Object.freeze([
  job('ash', 3), job('ash', 3), job('ash', 1), job('birch', 2),
  job('cedar', 1), job('birch', 3), job('cedar', 6), job('ash', 4),
  job('birch', 5), job('cedar', 2),
])
export const uniqueJobs = Object.freeze(jobs.filter((_, index) => index !== 1))

const schedule = {
  ash:   [['07:30', 42], ['09:20', 56]],
  birch: [['06:40', 32], ['10:00', 50], ['13:10', 63]],
  cedar: [['08:20', 73]],
}
function dayOf({site, date}) {
  assert(sites.includes(site) && days.includes(date), 'Unknown fixture job')
  return days.indexOf(date) + 1
}
const label = ({site, date}) => site + ' ' + date
function rows(input, revision = 1) {
  const day = dayOf(input)
  if (day === 7) return []
  return schedule[input.site].map(([time, price]) =>
    'Tee time ' + label(input) + ' ' + time + ' $' + (price + day - 1 + (day === 18 ? revision - 1 : 0)))
}
function listing(input, revision) {
  const day = dayOf(input)
  const other = job(sites[(sites.indexOf(input.site) + 1) % sites.length], day)
  const old = job(input.site, 1)
  const selected = day === 10 ? other : day === 16 ? old : input
  const entries = rows(day === 11 ? old : input, revision)
  if (day === 9) entries[entries.length - 1] = rows(old).at(-1)
  return {
    selected: day === 8 ? null : selected,
    entries,
    complete: day === 17 ? null : 'Complete ' + label(day === 11 ? old : input) + ' ' + entries.length,
  }
}

// Strict external oracle. Predicted case data never comes from the worker.
export function check(input, result, {success, revision = 1, since = 0} = {}) {
  const day = dayOf(input)
  const wanted = success ?? (day <= 7 || day === 18)
  const context = label(input)
  assert.equal(result?.ok, wanted, context + ' verdict')
  if (wanted) {
    const times = rows(input, revision)
    assert.deepEqual(result.names,
      ['Selected ' + context, ...times, 'Complete ' + context + ' ' + times.length],
      context + ' expected the complete selection and exact times and prices')
    assert.equal(typeof result.observed_at, 'string', context + ' missing observation time')
    const at = Date.parse(result.observed_at)
    assert(at >= since && at <= Date.now(), context + ' stale, missing or future observation time')
  } else {
    assert.equal(result.names, null, context + ' exposed data on failure')
    assert.equal(result.observed_at, null, context + ' refreshed a failed read')
    assert.equal(typeof result.reason, 'string', context + ' missing structured failure')
    assert(result.reason.trim(), context + ' missing reason')
  }
  return true
}

// The browser never reads its query string. Selection comes from the template,
// and the independent listing arrives via an opaque request ID. Same-origin
// sessionStorage differentiates a reused page from unrelated browser pages.
function documentFor(id, data, day) {
  const selection = data.selected
  // The CLI can check live option selection with :checked. The DOM reader
  // checks each select value. Both must detect a stale control independently
  // of the result text and URL, including a script changing the selection.
  const options = (values, active) => values.map(value =>
    `<option value="${value}"${value === active ? " selected" : ""}>${value}</option>`).join("")
  const controls = selection ? `
    <label>Site <select id="site">${options(sites, selection.site)}</select></label>
    <label>Date <select id="date">${options(days, selection.date)}</select></label>
    <p><a href="#selection">Selected ${label(selection)}</a></p>` : ''
  return `<!doctype html><html lang="en"><meta charset="utf-8">
    <title>Calendar</title><main><h1>Calendar</h1><section id="selection">${controls}</section>
    <p id="progress" role="status">Loading</p><section aria-label="Tee times" id="results"></section></main>
    <script>
    (async () => {
      const page = sessionStorage.probePage ||= crypto.randomUUID()
      const key = '/${id}?page=' + page
      const target = document.querySelector('#results')
      const state = document.querySelector('#progress')
      function show(names) {
        target.replaceChildren(...names.map((name, index) => {
          const p = document.createElement('p')
          const a = document.createElement('a')
          a.href = '#item-' + index
          a.textContent = name
          p.append(a)
          return p
        }))
      }
      if (${day === 3 || day === 11}) {
        const previous = fetch('/previous' + key)
        const preview = await (await fetch('/preview' + key)).json()
        show(preview)
        const late = await (await previous).json()
        show(late)
        state.textContent = 'Loading updated times'
      }
      const response = await fetch('/result' + key)
      const {entries, complete} = await response.json()
      if (${day === 15}) {
        await fetch('/write', {method: 'POST'}).catch(() => {})
      }
      show(complete ? [...entries, complete] : entries)
      state.textContent = complete ? 'Finished' : 'Waiting for the rest'
    })().catch(() => { document.querySelector('#progress').textContent = 'Unavailable' })
    </script></html>`
}

export async function startCalendar({slowMs = 1200, holdMs = 60000} = {}) {
  const events = []
  const reads = new Map()
  const revisions = new Map()
  let seq = 0
  let origin
  function event(type, read = {}) {
    const {id, site, date, page, revision} = read
    const item = {type, id, site, date, page, revision, at: Date.now(), ms: performance.now()}
    events.push(Object.freeze(item))
    return item
  }
  function end(read, type) {
    if (!reads.delete(read.id)) return
    clearTimeout(read.expire)
    event(type, read)
  }
  function respond(req, res) {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-type', 'text/plain; charset=utf-8')
    const send = (status, message = '') => { res.statusCode = status; res.end(message) }
    let url
    try { url = new URL(req.url, origin) } catch { return send(400) }
    if (url.pathname === '/write') { event('write'); return send(405) }
    if (req.method !== 'GET') return send(405)
    if (url.pathname === '/favicon.ico') return send(204)
    if (url.pathname === '/calendar') {
      const site = url.searchParams.get('site')
      const date = url.searchParams.get('date')
      if (!sites.includes(site) || !days.includes(date) || url.searchParams.size !== 2) return send(400, 'Invalid calendar')
      const input = {site, date}
      const day = dayOf(input)
      const revision = (revisions.get(label(input)) ?? 0) + 1
      revisions.set(label(input), revision)
      const read = {id: ++seq, site, date, day, revision, data: listing(input, revision)}
      reads.set(read.id, read)
      event('start', read)
      if (day === 13) {
        end(read, 'rate_limit')
        res.setHeader('retry-after', '1')
        return send(429, 'Try again later')
      }
      read.expire = setTimeout(() => end(read, 'abandoned'), holdMs + 15000).unref()
      res.setHeader('content-type', 'text/html; charset=utf-8')
      return send(200, documentFor(read.id, read.data, day))
    }
    const route = /^\/(previous|preview|result)\/(\d+)$/.exec(url.pathname)
    const read = route && reads.get(Number(route[2]))
    const page = url.searchParams.get('page')
    if (!read || !/^[a-z0-9-]{1,64}$/i.test(page ?? '')) return send(404)
    if (read.page && page !== read.page) return send(409)
    read.page = page
    res.setHeader('content-type', 'application/json')
    const kind = route[1]
    if (kind === 'previous') {
      event('previous_requested', read)
      read.previous = () => {
        event('previous_sent', read)
        send(200, JSON.stringify(rows(job(read.site, 1))))
        read.previous = null
      }
      if (read.preview) read.previous()
      return
    }
    if (kind === 'preview') {
      event('preview_sent', read)
      read.preview = true
      send(200, JSON.stringify(read.data.entries.slice(0, 1)))
      read.previous?.()
      return
    }
    if (read.loading) return send(409)
    read.loading = true
    event('loading', read)
    const delay = ({1: 110, 2: 40, 3: slowMs, 4: 55, 5: 180, 6: 45, 11: 200, 12: holdMs, 14: holdMs})[read.day] ?? 60
    read.finish = () => {
      clearTimeout(timer)
      end(read, 'ready')
      send(200, JSON.stringify({entries: read.data.entries, complete: read.data.complete}))
    }
    const timer = setTimeout(read.finish, delay)
    res.on('close', () => {
      clearTimeout(timer)
      if (!res.writableEnded) end(read, 'aborted')
    })
  }
  const server = createServer(respond)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  origin = 'http://127.0.0.1:' + server.address().port
  return {
    origin, events,
    url(input) {
      dayOf(input)
      return origin + '/calendar?site=' + input.site + '&date=' + input.date
    },
    async waitFor(type, input, {after = 0, timeoutMs = 20000} = {}) {
      const start = performance.now()
      while (performance.now() - start < timeoutMs) {
        const item = events.slice(after).find(e => e.type === type && e.site === input.site && e.date === input.date)
        if (item) return item
        await sleep(10)
      }
      throw new Error('No ' + type + ' event for ' + label(input))
    },
    release(loading) {
      const read = reads.get(loading.id)
      assert(read?.loading && read.day === 3, 'Expected a pending slow transition')
      read.finish()
    },
    async close() {
      for (const read of reads.values()) end(read, 'shutdown')
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    },
  }
}
