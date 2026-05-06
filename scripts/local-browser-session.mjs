#!/usr/bin/env node

import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { chromium } from 'playwright-core'

const args = process.argv.slice(2)
const command = args[0]
const commandArgs = args.slice(1)

const defaultProject =
  process.env.BROWSEY_BROWSER_DEFAULT_PROJECT ||
  process.env.BROWSEY_BROWSER_PROJECT ||
  ''
const defaultSessionId = process.env.BROWSEY_BROWSER_DEFAULT_SESSION_ID || defaultProject
const defaultAppUrl =
  process.env.BROWSEY_BROWSER_LOCAL_APP_URL ||
  process.env.BROWSEY_RUNTIME_PROBE_frontend_local_URL ||
  process.env.BROWSEY_BROWSER_DEFAULT_APP_URL ||
  process.env.BROWSEY_BROWSER_DEFAULT_UPSTREAM_URL ||
  'http://127.0.0.1:3000'
const defaultUpstreamUrl =
  process.env.BROWSEY_RUNTIME_PROBE_frontend_local_URL ||
  process.env.BROWSEY_BROWSER_DEFAULT_UPSTREAM_URL ||
  defaultAppUrl
const defaultHeadless = parseBooleanEnv(process.env.BROWSEY_BROWSER_HEADLESS, true)
const stateRoot = process.env.BROWSEY_BROWSER_LOCAL_SESSION_ROOT || path.join(os.tmpdir(), 'browsey-browser-sessions')
const sessionRoot = path.join(stateRoot, 'sessions')
const profileRoot = path.join(stateRoot, 'profiles')
const debugPortStart = Number(process.env.BROWSEY_BROWSER_LOCAL_DEBUG_PORT_START || 9222)
const debugPortEnd = Number(process.env.BROWSEY_BROWSER_LOCAL_DEBUG_PORT_END || 9299)

await fs.mkdir(sessionRoot, { recursive: true })
await fs.mkdir(profileRoot, { recursive: true })

if (!command) {
  usage()
  process.exit(1)
}

try {
  switch (command) {
    case 'ensure':
      await handleEnsure(commandArgs)
      break
    case 'mcp':
      await handleMcp(commandArgs)
      break
    case 'health':
      json(200, { ok: true, service: 'browsey-browser-session-local', mode: 'local' })
      break
    case 'status':
      await handleStatus(commandArgs)
      break
    case 'reset':
      await handleReset(commandArgs)
      break
    case 'stop':
      await handleStop(commandArgs)
      break
    case 'projects':
      json(200, {
        projects: defaultProject
          ? [{
              slug: defaultProject,
              display_name: defaultProject,
              app_url: defaultAppUrl,
              upstream_url: defaultUpstreamUrl,
              verification_spec: null,
            }]
          : [],
      })
      break
    case 'sessions':
      await handleSessions()
      break
    case 'open-url':
      await handleOpenUrl(commandArgs)
      break
    default:
      usage()
      process.exit(1)
  }
} catch (error) {
  const status = error?.status || 1
  const payload = {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  }
  process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`)
  process.exit(status)
}

async function handleEnsure(argv) {
  let project = defaultProject
  let fresh = false

  if (argv[0] && argv[0] !== '--fresh') {
    project = argv[0]
  }
  if (argv.includes('--fresh')) {
    fresh = true
  }

  if (!project) {
    usage()
    process.exit(1)
  }

  const sessionId = defaultSessionId || project
  const payload = await ensureSession({ project, sessionId, fresh })
  json(200, payload)
}

async function handleMcp(argv) {
  let project = defaultProject
  let fresh = false

  if (argv[0] && argv[0] !== '--fresh') {
    project = argv[0]
  }
  if (argv.includes('--fresh')) {
    fresh = true
  }

  if (!project) {
    usage()
    process.exit(1)
  }

  const sessionId = defaultSessionId || project
  const payload = await ensureSession({ project, sessionId, fresh })
  process.stdout.write(`npx -y chrome-devtools-mcp@latest --browser-url=${payload.browser_url_local}\n`)
}

async function handleStatus(argv) {
  const sessionId = argv[0] || defaultSessionId
  if (!sessionId) {
    usage()
    process.exit(1)
  }

  const state = await readSession(sessionId)
  if (!state) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: `Unknown session: ${sessionId}` }, null, 2)}\n`)
    process.exit(1)
  }

  json(200, await toSessionPayload(state))
}

async function handleReset(argv) {
  let sessionId = defaultSessionId
  let wipeProfile = false

  if (argv[0] && argv[0] !== '--wipe-profile') {
    sessionId = argv[0]
  }
  if (argv.includes('--wipe-profile')) {
    wipeProfile = true
  }

  if (!sessionId) {
    usage()
    process.exit(1)
  }

  await stopSession(sessionId, { wipeProfile, keepStateFile: false })
  const payload = await ensureSession({
    project: defaultProject || sessionId,
    sessionId,
    fresh: true,
  })
  json(200, payload)
}

async function handleStop(argv) {
  const sessionId = argv[0] || defaultSessionId
  if (!sessionId) {
    usage()
    process.exit(1)
  }

  await stopSession(sessionId, { wipeProfile: false, keepStateFile: false })
  json(200, { ok: true, session_id: sessionId, status: 'stopped', mode: 'local' })
}

async function handleSessions() {
  const entries = await fs.readdir(sessionRoot, { withFileTypes: true })
  const sessions = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      continue
    }
    const sessionId = entry.name.replace(/\.json$/, '')
    const state = await readSession(sessionId)
    if (state) {
      sessions.push(await toSessionPayload(state))
    }
  }
  sessions.sort((left, right) => left.session_id.localeCompare(right.session_id))
  json(200, { sessions })
}

async function handleOpenUrl(argv) {
  if (argv.length < 1) {
    usage()
    process.exit(1)
  }

  let url = ''
  let sessionId = defaultSessionId
  if (argv[0].startsWith('http') || argv[0].startsWith('/')) {
    url = argv[0]
    sessionId = argv[1] || defaultSessionId
  } else {
    sessionId = argv[0]
    url = argv[1] || ''
  }

  if (!sessionId || !url) {
    usage()
    process.exit(1)
  }

  const state = await readSession(sessionId)
  if (!state) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: `Unknown session: ${sessionId}` }, null, 2)}\n`)
    process.exit(1)
  }

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${state.debug_port}`)
  try {
    const context = browser.contexts()[0] || await browser.newContext()
    const page = context.pages()[0] || await context.newPage()
    const targetUrl = new URL(url, state.app_url || defaultAppUrl).toString()
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15000 })
  } finally {
    await browser.close()
  }

  json(200, await toSessionPayload(state))
}

async function ensureSession({ project, sessionId, fresh }) {
  const appUrl = defaultAppUrl
  const upstreamUrl = defaultUpstreamUrl
  let state = await readSession(sessionId)

  if (
    state &&
    !fresh &&
    state.app_url === appUrl &&
    Boolean(state.headless) === defaultHeadless &&
    await isSessionAlive(state)
  ) {
    return toSessionPayload(state)
  }

  if (state) {
    await stopSession(sessionId, { keepStateFile: true, wipeProfile: false })
  }

  const profileDir = path.join(profileRoot, sessionId)
  await fs.mkdir(profileDir, { recursive: true })

  const createdAt = state?.created_at || new Date().toISOString()
  const preferredPort =
    state?.debug_port && !await isPortFree(state.debug_port)
      ? state.debug_port
      : undefined

  try {
    state = await launchSession({
      project,
      sessionId,
      appUrl,
      upstreamUrl,
      profileDir,
      createdAt,
      preferredPort,
    })
    await writeSession(state)
    return toSessionPayload(state)
  } catch (error) {
    await fs.rm(profileDir, { recursive: true, force: true })
    await fs.mkdir(profileDir, { recursive: true })
    state = await launchSession({
      project,
      sessionId,
      appUrl,
      upstreamUrl,
      profileDir,
      createdAt,
    })
    await writeSession(state)
    return toSessionPayload(state)
  }
}

async function launchSession({
  project,
  sessionId,
  appUrl,
  upstreamUrl,
  profileDir,
  createdAt,
  preferredPort,
}) {
  const debugPort = preferredPort && !await isPortFree(preferredPort)
    ? preferredPort
    : await findFreePort(debugPortStart, debugPortEnd)

  const browserBinary = await resolveBrowserBinary()
  const browserArgs = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--remote-debugging-port=' + debugPort,
    '--user-data-dir=' + profileDir,
    ...(defaultHeadless ? ['--headless=new', '--hide-scrollbars', '--mute-audio'] : []),
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    appUrl || 'about:blank',
  ]

  const child = spawn(browserBinary, browserArgs, {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()

  try {
    await waitForDevtools(debugPort, 15000)
  } catch (error) {
    terminatePid(child.pid)
    throw error
  }

  return {
    session_id: sessionId,
    project,
    app_url: appUrl,
    upstream_url: upstreamUrl,
    debug_port: debugPort,
    profile_dir: profileDir,
    pid: child.pid,
    browser_binary: browserBinary,
    headless: defaultHeadless,
    mode: 'local',
    created_at: createdAt,
    updated_at: new Date().toISOString(),
  }
}

async function stopSession(sessionId, options = {}) {
  const state = await readSession(sessionId)
  const profileDir = state?.profile_dir || path.join(profileRoot, sessionId)

  if (state?.pid && pidAlive(state.pid)) {
    terminatePid(state.pid)
    await delay(500)
    if (pidAlive(state.pid)) {
      terminatePid(state.pid, 'SIGKILL')
    }
  }

  await terminateProfileProcesses(profileDir)

  if (options.wipeProfile) {
    await fs.rm(profileDir, { recursive: true, force: true })
  }

  if (!options.keepStateFile) {
    await fs.rm(sessionFilePath(sessionId), { force: true })
  }
}

async function readSession(sessionId) {
  try {
    const raw = await fs.readFile(sessionFilePath(sessionId), 'utf8')
    return JSON.parse(raw)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

async function writeSession(state) {
  state.updated_at = new Date().toISOString()
  await fs.writeFile(sessionFilePath(state.session_id), JSON.stringify(state, null, 2))
}

function sessionFilePath(sessionId) {
  return path.join(sessionRoot, `${sessionId}.json`)
}

async function toSessionPayload(state) {
  const running = await isSessionAlive(state)
  return {
    session_id: state.session_id,
    project: state.project,
    display_name: state.project,
    app_url: state.app_url || null,
    upstream_url: state.upstream_url || null,
    browser_url: `http://127.0.0.1:${state.debug_port}`,
    browser_url_local: `http://127.0.0.1:${state.debug_port}`,
    debug_port: state.debug_port,
    profile_dir: state.profile_dir,
    pid: state.pid,
    headless: Boolean(state.headless),
    mode: 'local',
    status: running ? 'running' : 'stale',
    verification_spec: null,
    created_at: state.created_at || null,
    updated_at: state.updated_at || null,
  }
}

async function resolveBrowserBinary() {
  const claudeBrowserCandidates = await findClaudeBrowserCandidates()
  const candidates = [
    process.env.BROWSEY_BROWSER_LOCAL_BINARY,
    safePlaywrightExecutablePath(),
    ...claudeBrowserCandidates,
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ]

  for (const candidate of candidates) {
    if (!candidate) {
      continue
    }
    try {
      await fs.access(candidate)
      return candidate
    } catch {}
  }

  throw new Error('Could not find a local Chromium or Chrome binary for headless verification')
}

function safePlaywrightExecutablePath() {
  try {
    return chromium.executablePath()
  } catch {
    return ''
  }
}

async function findClaudeBrowserCandidates() {
  const browserRoot = path.join(os.homedir(), '.claude', 'tools', 'browsers')

  try {
    const entries = await fs.readdir(browserRoot, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('chromium-'))
      .map((entry) => path.join(browserRoot, entry.name, 'chrome-linux', 'chrome'))
  } catch {
    return []
  }
}

async function isSessionAlive(state) {
  if (!state?.debug_port) {
    return false
  }
  return devtoolsReachable(state.debug_port)
}

async function waitForDevtools(port, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await devtoolsReachable(port)) {
      return
    }
    await delay(250)
  }
  throw new Error(`Local Chromium DevTools endpoint did not start on port ${port}`)
}

async function devtoolsReachable(port) {
  try {
    await httpGet(`http://127.0.0.1:${port}/json/version`)
    return true
  } catch {
    return false
  }
}

async function findFreePort(start, end) {
  for (let port = start; port <= end; port += 1) {
    if (await isPortFree(port)) {
      return port
    }
  }
  throw new Error(`No free port available between ${start} and ${end}`)
}

async function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true))
    })
  })
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function terminatePid(pid, signal = 'SIGTERM') {
  try {
    process.kill(-pid, signal)
    return
  } catch {}
  try {
    process.kill(pid, signal)
  } catch {}
}

function parseBooleanEnv(value, fallback) {
  if (typeof value !== 'string' || !value.trim()) {
    return Boolean(fallback)
  }

  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false
  }
  return Boolean(fallback)
}

async function httpGet(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) {
          resolve(Buffer.concat(chunks).toString('utf8'))
          return
        }
        reject(new Error(`Request failed with status ${response.statusCode}`))
      })
    })
    request.on('error', reject)
  })
}

function json(status, payload) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  if (status < 200 || status >= 300) {
    process.exit(1)
  }
}

async function terminateProfileProcesses(profileDir) {
  if (!profileDir) {
    return
  }

  const pids = await findProfilePids(profileDir)
  if (pids.length === 0) {
    return
  }

  for (const pid of pids) {
    terminatePid(pid)
  }
  await delay(500)

  const remaining = await findProfilePids(profileDir)
  for (const pid of remaining) {
    terminatePid(pid, 'SIGKILL')
  }
}

async function findProfilePids(profileDir) {
  try {
    const stdout = await execFileText('ps', ['-eo', 'pid=,command='])
    const needle = `--user-data-dir=${profileDir}`
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => line.includes(needle))
      .map((line) => Number.parseInt(line.split(/\s+/, 1)[0], 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0)
      .filter((pid, index, list) => list.indexOf(pid) === index)
  } catch {
    return []
  }
}

function execFileText(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'utf8', maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) {
        reject(error)
        return
      }
      resolve(stdout)
    })
  })
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function usage() {
  process.stderr.write(`Usage:
  local-browser-session.mjs ensure [project] [--fresh]
  local-browser-session.mjs mcp [project] [--fresh]
  local-browser-session.mjs health
  local-browser-session.mjs status [session_id]
  local-browser-session.mjs reset [session_id] [--wipe-profile]
  local-browser-session.mjs stop [session_id]
  local-browser-session.mjs projects
  local-browser-session.mjs sessions
  local-browser-session.mjs open-url <url> [session_id]
`)
}
