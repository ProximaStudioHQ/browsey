#!/usr/bin/env node

import { chromium } from 'playwright-core'

const command = process.argv[2] || 'report'
const browserURL = process.env.BROWSEY_BROWSER_CDP_URL || ''
const appURL = process.env.BROWSEY_BROWSER_APP_URL || ''
const upstreamURL = process.env.BROWSEY_BROWSER_UPSTREAM_URL || ''
const outputJson = process.argv.includes('--json')
const maxConsole = Number.parseInt(process.env.BROWSEY_BROWSER_INSPECT_MAX_CONSOLE || '80', 10)
const maxNetwork = Number.parseInt(process.env.BROWSEY_BROWSER_INSPECT_MAX_NETWORK || '120', 10)

if (!browserURL) {
  console.error('BROWSEY_BROWSER_CDP_URL is required')
  process.exit(1)
}

const OBSERVER_KEY = '__BROWSEY_BROWSER_OBSERVER__'

function scriptSource(maxConsoleEntries, maxNetworkEntries) {
  return `
(() => {
  const KEY = ${JSON.stringify(OBSERVER_KEY)};
  const MAX_CONSOLE = ${Number.isFinite(maxConsoleEntries) ? maxConsoleEntries : 80};
  const MAX_NETWORK = ${Number.isFinite(maxNetworkEntries) ? maxNetworkEntries : 120};
  const root = globalThis;

  const formatArg = (value) => {
    try {
      if (typeof value === 'string') return value;
      if (value instanceof Error) return value.stack || value.message || String(value);
      return JSON.stringify(value);
    } catch {
      try {
        return String(value);
      } catch {
        return '[unserializable]';
      }
    }
  };

  const formatArgs = (args) => Array.from(args || []).map(formatArg).join(' ');

  const ensureState = () => {
    if (!root[KEY]) {
      root[KEY] = {
        installedAt: new Date().toISOString(),
        console: [],
        network: [],
        sequence: 0,
      };
    }
    return root[KEY];
  };

  const pushBounded = (list, entry, limit) => {
    list.push(entry);
    if (list.length > limit) {
      list.splice(0, list.length - limit);
    }
  };

  const pushConsole = (level, text) => {
    const state = ensureState();
    pushBounded(state.console, {
      ts: new Date().toISOString(),
      level,
      text: String(text || ''),
    }, MAX_CONSOLE);
  };

  const pushNetwork = (entry) => {
    const state = ensureState();
    state.sequence += 1;
    pushBounded(state.network, {
      seq: state.sequence,
      ts: new Date().toISOString(),
      ...entry,
    }, MAX_NETWORK);
  };

  if (!root.__browseyBrowserObserverConsolePatched) {
    root.__browseyBrowserObserverConsolePatched = true;
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const original = console[level]?.bind(console);
      if (typeof original !== 'function') continue;
      console[level] = (...args) => {
        pushConsole(level, formatArgs(args));
        return original(...args);
      };
    }
  }

  if (!root.__browseyBrowserObserverWindowErrorsPatched) {
    root.__browseyBrowserObserverWindowErrorsPatched = true;
    root.addEventListener('error', (event) => {
      const text = [
        event.message,
        event.filename ? '@ ' + event.filename : '',
        Number.isFinite(event.lineno) ? ':' + event.lineno : '',
      ].filter(Boolean).join(' ');
      pushConsole('error', text || 'window error');
    });
    root.addEventListener('unhandledrejection', (event) => {
      pushConsole('error', 'unhandledrejection: ' + formatArg(event.reason));
    });
  }

  if (!root.__browseyBrowserObserverFetchPatched && typeof root.fetch === 'function') {
    root.__browseyBrowserObserverFetchPatched = true;
    const originalFetch = root.fetch.bind(root);
    root.fetch = async (...args) => {
      const request = args[0];
      const init = args[1] || {};
      const method = String(init.method || request?.method || 'GET').toUpperCase();
      const url = String(typeof request === 'string' ? request : request?.url || '');
      const started = performance.now();
      try {
        const response = await originalFetch(...args);
        pushNetwork({
          kind: 'fetch',
          method,
          url,
          status: response.status,
          ok: response.ok,
          duration_ms: Math.round(performance.now() - started),
        });
        return response;
      } catch (error) {
        pushNetwork({
          kind: 'fetch',
          method,
          url,
          error: formatArg(error),
          duration_ms: Math.round(performance.now() - started),
        });
        throw error;
      }
    };
  }

  if (!root.__browseyBrowserObserverXHRPatched && typeof root.XMLHttpRequest === 'function') {
    root.__browseyBrowserObserverXHRPatched = true;
    const OriginalXHR = root.XMLHttpRequest;
    root.XMLHttpRequest = function PatchedXHR() {
      const xhr = new OriginalXHR();
      let method = 'GET';
      let url = '';
      let started = 0;
      const originalOpen = xhr.open;
      xhr.open = function patchedOpen(...args) {
        method = String(args[0] || 'GET').toUpperCase();
        url = String(args[1] || '');
        return originalOpen.apply(xhr, args);
      };
      xhr.addEventListener('loadstart', () => {
        started = performance.now();
      });
      xhr.addEventListener('loadend', () => {
        pushNetwork({
          kind: 'xhr',
          method,
          url,
          status: xhr.status,
          ok: xhr.status >= 200 && xhr.status < 400,
          duration_ms: started ? Math.round(performance.now() - started) : null,
        });
      });
      xhr.addEventListener('error', () => {
        pushNetwork({
          kind: 'xhr',
          method,
          url,
          status: xhr.status || null,
          error: 'xhr error',
          duration_ms: started ? Math.round(performance.now() - started) : null,
        });
      });
      return xhr;
    };
    root.XMLHttpRequest.prototype = OriginalXHR.prototype;
  }

  if (!root.__browseyBrowserObserverHistoryPatched && root.history) {
    root.__browseyBrowserObserverHistoryPatched = true;
    const wrapHistory = (name) => {
      const original = root.history[name];
      if (typeof original !== 'function') return;
      root.history[name] = function patchedHistory(...args) {
        const result = original.apply(this, args);
        pushNetwork({
          kind: 'history',
          method: name,
          url: root.location.href,
          status: 0,
          ok: true,
        });
        return result;
      };
    };
    wrapHistory('pushState');
    wrapHistory('replaceState');
    root.addEventListener('popstate', () => {
      pushNetwork({
        kind: 'history',
        method: 'popstate',
        url: root.location.href,
        status: 0,
        ok: true,
      });
    });
  }

  ensureState();
})();
`
}

function normalizeURL(input) {
  try {
    if (!input) return null
    return new URL(input).toString()
  } catch {
    return null
  }
}

function choosePage(browser) {
  const app = normalizeURL(appURL)
  const upstream = normalizeURL(upstreamURL)
  const urls = [app, upstream].filter(Boolean)
  const pages = browser.contexts().flatMap((context) => context.pages())
  if (pages.length === 0) return null

  const matches = pages.filter((page) => {
    const current = page.url()
    return urls.some((base) => current.startsWith(base))
  })
  if (matches.length > 0) return matches[matches.length - 1]

  const nonBlank = pages.filter((page) => page.url() && page.url() !== 'about:blank')
  if (nonBlank.length > 0) return nonBlank[nonBlank.length - 1]
  return pages[pages.length - 1]
}

async function installObserver(page, reset = false) {
  const source = scriptSource(maxConsole, maxNetwork)
  await page.context().addInitScript(source)
  await page.evaluate(source)
  if (reset) {
    await resetObserver(page)
  }
}

async function resetObserver(page) {
  await page.evaluate((key) => {
    const state = globalThis[key]
    if (!state) return false
    state.console = []
    state.network = []
    state.sequence = 0
    state.resetAt = new Date().toISOString()
    return true
  }, OBSERVER_KEY)
}

async function reportObserver(page) {
  const report = await page.evaluate((key) => {
    const state = globalThis[key] || { console: [], network: [], installedAt: null }
    const normalize = (value) => (value || '').replace(/\s+/g, ' ').trim()
    const isVisible = (element) => {
      if (!(element instanceof Element)) return false
      if (element.hidden) return false
      if (element.getAttribute('aria-hidden') === 'true') return false
      const style = window.getComputedStyle(element)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
        return false
      }
      return element.getClientRects().length > 0
    }
    const visibleText = (element) => {
      if (!isVisible(element)) return ''
      return normalize(element.innerText || element.textContent || '')
    }
    const headings = Array.from(document.querySelectorAll('h1,h2,h3,[role="heading"]'))
      .map((node) => visibleText(node))
      .filter(Boolean)
      .slice(0, 12)
    const alerts = Array.from(document.querySelectorAll('[role="alert"],[aria-live="assertive"],[aria-live="polite"]'))
      .map((node) => visibleText(node))
      .filter(Boolean)
      .slice(0, 12)
    const transcriptNodes = (() => {
      const structured = Array.from(document.querySelectorAll('main [data-message-role], main [role="article"], main article'))
      if (structured.length > 0) {
        return structured
      }
      return Array.from(document.querySelectorAll('main p'))
    })()
    const transcript = transcriptNodes
      .map((node) => visibleText(node))
      .filter(Boolean)
      .slice(-20)

    const failingNetwork = (state.network || [])
      .filter((entry) => entry.error || (Number.isFinite(entry.status) && entry.status >= 400))
      .slice(-20)
    const consoleIssues = (state.console || [])
      .filter((entry) => ['error', 'warn'].includes(entry.level))
      .slice(-20)

    return {
      page: {
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        headings,
        alerts,
        visibleTextPreview: visibleText(document.querySelector('main') || document.body).slice(0, 1200),
        transcript,
      },
      observer: {
        installedAt: state.installedAt || null,
        resetAt: state.resetAt || null,
      },
      console: state.console || [],
      network: state.network || [],
      diagnosis: {
        failingNetwork,
        consoleIssues,
        hasFailures: failingNetwork.length > 0 || consoleIssues.length > 0 || alerts.length > 0,
      },
    }
  }, OBSERVER_KEY)
  return report
}

function printReport(report) {
  if (outputJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    return
  }

  const lines = []
  lines.push('page:')
  lines.push(`  url: ${report.page.url}`)
  lines.push(`  title: ${report.page.title || '(empty)'}`)
  lines.push(`  ready_state: ${report.page.readyState}`)
  if (report.page.headings.length > 0) {
    lines.push(`  headings: ${report.page.headings.join(' | ')}`)
  }
  if (report.page.alerts.length > 0) {
    lines.push(`  alerts: ${report.page.alerts.join(' | ')}`)
  }
  if (report.page.visibleTextPreview) {
    lines.push(`  preview: ${report.page.visibleTextPreview}`)
  }

  lines.push('')
  lines.push('diagnosis:')
  if (!report.diagnosis?.hasFailures) {
    lines.push('  no obvious console/network/browser failures captured')
  } else {
    if ((report.diagnosis.consoleIssues || []).length > 0) {
      lines.push('  console issues:')
      for (const entry of report.diagnosis.consoleIssues.slice(-10)) {
        lines.push(`    [${entry.level}] ${entry.text}`)
      }
    }
    if ((report.diagnosis.failingNetwork || []).length > 0) {
      lines.push('  failing network:')
      for (const entry of report.diagnosis.failingNetwork.slice(-10)) {
        const status = entry.status ?? '-'
        const suffix = entry.error ? ` error=${entry.error}` : ''
        lines.push(`    [${entry.kind}] ${entry.method || '-'} ${status} ${entry.url}${suffix}`)
      }
    }
    if ((report.page.alerts || []).length > 0) {
      lines.push(`  visible alerts: ${report.page.alerts.join(' | ')}`)
    }
  }

  lines.push('')
  lines.push('console:')
  if (report.console.length === 0) {
    lines.push('  (none)')
  } else {
    for (const entry of report.console.slice(-20)) {
      lines.push(`  [${entry.level}] ${entry.text}`)
    }
  }

  lines.push('')
  lines.push('network:')
  if (report.network.length === 0) {
    lines.push('  (none)')
  } else {
    for (const entry of report.network.slice(-30)) {
      const status = entry.status ?? '-'
      const suffix = entry.error ? ` error=${entry.error}` : ''
      lines.push(`  [${entry.kind}] ${entry.method || '-'} ${status} ${entry.url}${suffix}`)
    }
  }

  lines.push('')
  lines.push('transcript:')
  if ((report.page.transcript || []).length === 0) {
    lines.push('  (none)')
  } else {
    for (const line of report.page.transcript.slice(-10)) {
      lines.push(`  ${line}`)
    }
  }

  process.stdout.write(`${lines.join('\n')}\n`)
}

const browser = await chromium.connectOverCDP(browserURL)

try {
  const page = choosePage(browser)
  if (!page) {
    console.error('No browser page is available')
    process.exit(1)
  }

  if (command === 'install') {
    await installObserver(page, process.argv.includes('--reset'))
    process.stdout.write('observer installed\n')
    process.exit(0)
  }

  if (command === 'reset') {
    await installObserver(page, false)
    await resetObserver(page)
    process.stdout.write('observer reset\n')
    process.exit(0)
  }

  if (command !== 'report') {
    console.error(`Unknown command: ${command}`)
    process.exit(1)
  }

  await installObserver(page, false)
  const report = await reportObserver(page)
  printReport(report)
} finally {
  await browser.close()
}
