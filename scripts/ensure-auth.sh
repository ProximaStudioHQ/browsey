#!/bin/zsh
set -euo pipefail
unsetopt xtrace verbose 2>/dev/null || true
setopt typesetsilent 2>/dev/null || true

SCRIPT_DIR=${0:A:h}
STACK_ROOT=${SCRIPT_DIR:h}
PROJECT_ROOT_OVERRIDE=${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-}
CONFIG_FILE_OVERRIDE=${YSTACK_FRONTEND_VERIFY_CONFIG_FILE:-}
PROJECT_CONFIG_HELPER="$SCRIPT_DIR/project-config.sh"

VERIFY_WRAPPER=${YSTACK_VERIFY_AUTH_VERIFY_WRAPPER:-}
BROWSER_SESSION_WRAPPER=${YSTACK_VERIFY_AUTH_BROWSER_SESSION_WRAPPER:-}
AUTH_PROVIDER=${YSTACK_VERIFY_AUTH_PROVIDER:-}
AUTH_ENV_FILE=${YSTACK_VERIFY_AUTH_ENV_FILE:-}
AUTH_ROUTE=${YSTACK_VERIFY_AUTH_URL:-/}
SIGNED_IN_SELECTOR=${YSTACK_VERIFY_AUTH_SIGNED_IN_SELECTOR:-}
AUTH_TIMEOUT_SECONDS=${YSTACK_VERIFY_AUTH_TIMEOUT_SECONDS:-45}
NODE_BIN=${NODE_BIN:-$(command -v node || true)}

if [[ -f "$PROJECT_CONFIG_HELPER" ]]; then
  source "$PROJECT_CONFIG_HELPER"
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project-root)
      if [[ $# -lt 2 ]]; then
        print "--project-root requires a value" >&2
        exit 1
      fi
      PROJECT_ROOT_OVERRIDE=$2
      shift 2
      ;;
    --config-file)
      if [[ $# -lt 2 ]]; then
        print "--config-file requires a value" >&2
        exit 1
      fi
      CONFIG_FILE_OVERRIDE=$2
      shift 2
      ;;
    --provider)
      if [[ $# -lt 2 ]]; then
        print "--provider requires a value" >&2
        exit 1
      fi
      AUTH_PROVIDER=$2
      shift 2
      ;;
    --auth-file)
      if [[ $# -lt 2 ]]; then
        print "--auth-file requires a value" >&2
        exit 1
      fi
      AUTH_ENV_FILE=$2
      shift 2
      ;;
    --route)
      if [[ $# -lt 2 ]]; then
        print "--route requires a value" >&2
        exit 1
      fi
      AUTH_ROUTE=$2
      shift 2
      ;;
    --signed-in-selector)
      if [[ $# -lt 2 ]]; then
        print "--signed-in-selector requires a value" >&2
        exit 1
      fi
      SIGNED_IN_SELECTOR=$2
      shift 2
      ;;
    --timeout-seconds)
      if [[ $# -lt 2 ]]; then
        print "--timeout-seconds requires a value" >&2
        exit 1
      fi
      AUTH_TIMEOUT_SECONDS=$2
      shift 2
      ;;
    --no-open)
      NO_OPEN=true
      shift
      ;;
    --force)
      FORCE=true
      shift
      ;;
    -h|--help)
      SHOW_HELP=true
      shift
      ;;
    *)
      print "Unknown option: $1" >&2
      SHOW_HELP=true
      shift
      ;;
  esac
done

if typeset -f ystack_load_project_env >/dev/null 2>&1 && [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  ystack_load_project_env "$PROJECT_ROOT_OVERRIDE" "$CONFIG_FILE_OVERRIDE"
fi

VERIFY_WRAPPER=${VERIFY_WRAPPER:-${PROJECT_ROOT_OVERRIDE:+$PROJECT_ROOT_OVERRIDE/scripts/verify-browser.sh}}
AUTH_PROVIDER=${YSTACK_VERIFY_AUTH_PROVIDER:-$AUTH_PROVIDER}
AUTH_PROVIDER=${AUTH_PROVIDER:-none}
AUTH_ENV_FILE=${YSTACK_VERIFY_AUTH_ENV_FILE:-$AUTH_ENV_FILE}
if [[ -z "$AUTH_ENV_FILE" && -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  project_id=${PROJECT_ID:-${YSTACK_PROJECT_ID:-$(basename "$PROJECT_ROOT_OVERRIDE")}}
  AUTH_ENV_FILE="$HOME/.ystack/verification/projects/$project_id/$AUTH_PROVIDER.local.env"
fi
AUTH_ROUTE=${YSTACK_VERIFY_AUTH_URL:-$AUTH_ROUTE}
SIGNED_IN_SELECTOR=${YSTACK_VERIFY_AUTH_SIGNED_IN_SELECTOR:-$SIGNED_IN_SELECTOR}
AUTH_TIMEOUT_SECONDS=${YSTACK_VERIFY_AUTH_TIMEOUT_SECONDS:-$AUTH_TIMEOUT_SECONDS}

NO_OPEN=${NO_OPEN:-false}
FORCE=${FORCE:-false}
SHOW_HELP=${SHOW_HELP:-false}

usage() {
  print "Usage:"
  print "  frontend-verification/scripts/ensure-auth.sh [--project-root <path>] [--provider <provider>] [--route <path-or-url>] [--no-open] [--force]"
  print ""
  print "Environment:"
  print "  YSTACK_VERIFY_AUTH_PROVIDER=clerk"
  print "  YSTACK_VERIFY_AUTH_ENV_FILE=/abs/path/to/provider.local.env"
  print "  YSTACK_VERIFY_AUTH_SIGNED_IN_SELECTOR='button[aria-label=\"Open user menu\"], textarea'"
  print "  YSTACK_VERIFY_AUTH_URL=/"
}

if [[ "$SHOW_HELP" == true ]]; then
  usage
  exit 0
fi

if [[ -z "$PROJECT_ROOT_OVERRIDE" || ! -d "$PROJECT_ROOT_OVERRIDE" ]]; then
  print "ensure-auth.sh requires --project-root or YSTACK_FRONTEND_VERIFY_PROJECT_ROOT" >&2
  exit 1
fi

if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  print "Auth helper requires node" >&2
  exit 1
fi

if [[ -n "$BROWSER_SESSION_WRAPPER" && ! -x "$BROWSER_SESSION_WRAPPER" ]]; then
  print "Auth helper browser-session wrapper is not executable: $BROWSER_SESSION_WRAPPER" >&2
  exit 1
fi

if [[ -z "$BROWSER_SESSION_WRAPPER" && ! -x "$STACK_ROOT/scripts/browser-session.sh" ]]; then
  print "Auth helper requires the shared browser-session script" >&2
  exit 1
fi

if [[ "$NO_OPEN" != true && ( -z "$VERIFY_WRAPPER" || ! -x "$VERIFY_WRAPPER" ) ]]; then
  print "Auth helper requires an executable verify-browser wrapper unless --no-open is used" >&2
  exit 1
fi

if [[ -z "$SIGNED_IN_SELECTOR" ]]; then
  print "YSTACK_VERIFY_AUTH_SIGNED_IN_SELECTOR must be set for ensure-auth.sh" >&2
  exit 1
fi

auth_source_env() {
  local file_path=$1
  if [[ -z "$file_path" || ! -f "$file_path" ]]; then
    print "Auth env file not found: $file_path" >&2
    return 1
  fi

  set -a
  source "$file_path"
  set +a
}

js_string() {
  node -e 'process.stdout.write(JSON.stringify(process.argv[1] ?? ""))' "${1-}"
}

verify_browser_command() {
  "$VERIFY_WRAPPER" "$@"
}

browser_session_command() {
  if [[ -n "$BROWSER_SESSION_WRAPPER" ]]; then
    "$BROWSER_SESSION_WRAPPER" "$@"
  else
    "$STACK_ROOT/scripts/browser-session.sh" --project-root "$PROJECT_ROOT_OVERRIDE" "$@"
  fi
}

current_browser_url() {
  local session_json
  session_json=$(browser_session_command status 2>/dev/null || true)
  if [[ -z "$session_json" ]]; then
    return 1
  fi

  printf '%s' "$session_json" | "$NODE_BIN" -e '
let raw = "";
process.stdin.on("data", (chunk) => raw += chunk);
process.stdin.on("end", () => {
  const payload = JSON.parse(raw);
  const url = payload.browser_url_local || payload.browser_url || "";
  if (!url) process.exit(1);
  process.stdout.write(String(url));
});
'
}

playwright_auth_action() {
  local action=$1
  local payload_json=${2:-'{}'}
  local browser_url
  browser_url=$(current_browser_url) || return 1

  NODE_PATH="$STACK_ROOT/node_modules" "$NODE_BIN" -e '
const { chromium } = require("playwright-core");
const [browserUrl, action, payloadRaw] = process.argv.slice(1);
const payload = payloadRaw ? JSON.parse(payloadRaw) : {};

async function run() {
  const browser = await chromium.connectOverCDP(browserUrl);
  try {
    const context = browser.contexts()[0] || await browser.newContext();
    const page = context.pages()[0] || await context.newPage();
    await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});

    let result;

    if (action === "fill") {
      const locator = page.locator(payload.selector);
      const count = await locator.count();
      result = false;
      for (let index = 0; index < count; index += 1) {
        const candidate = locator.nth(index);
        if (!(await candidate.isVisible().catch(() => false))) continue;
        await candidate.fill(payload.value);
        result = true;
        break;
      }
    } else if (action === "click_visible_text") {
      result = false;
      for (const selector of ["button", "a"]) {
        const locator = page.locator(selector);
        const count = await locator.count();
        for (let index = 0; index < count; index += 1) {
          const candidate = locator.nth(index);
          if (!(await candidate.isVisible().catch(() => false))) continue;
          const text = ((await candidate.textContent().catch(() => "")) || "").trim();
          const label = ((await candidate.getAttribute("aria-label").catch(() => "")) || "").trim();
          const regex = new RegExp(payload.pattern, "i");
          if (!regex.test(text) && !regex.test(label)) continue;
          await candidate.click();
          result = true;
          break;
        }
        if (result) break;
      }
    } else {
      result = await page.evaluate(({ action, payload }) => {
      const isVisible = (el) => {
        if (!el) return false;
        if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
        return el.getClientRects().length > 0;
      };

      if (action === "selector_visible") {
        return [...document.querySelectorAll(payload.selector)].some(isVisible);
      }

      if (action === "clerk_state") {
        const bodyText = (document.body?.innerText || "").replace(/\\s+/g, " ").trim();
        return {
          signed_in: [...document.querySelectorAll(payload.signedInSelector)].some(isVisible),
          email: Boolean([...document.querySelectorAll("input[name=\"identifier\"], input[type=\"email\"], input[aria-label=\"Email address\"]")].find(isVisible)),
          password: Boolean([...document.querySelectorAll("input[name=\"password\"], input[type=\"password\"], input[aria-label=\"Password\"]")].find(isVisible)),
          challenge: /verify you are human/i.test(bodyText),
          identifier_not_found: /identifier not found|couldn.t find your account/i.test(bodyText),
          url: window.location.href,
          title: document.querySelector("h1")?.textContent?.trim() || ""
        };
      }

      throw new Error(`Unsupported auth action: ${action}`);
    }, { action, payload });
    }

    process.stdout.write(JSON.stringify(result));
  } finally {
    await browser.close();
  }
}

run().catch((error) => {
  console.error(String(error));
  process.exit(1);
});
' "$browser_url" "$action" "$payload_json"
}

selector_visible() {
  local selector=$1
  local result
  result=$(playwright_auth_action selector_visible "{\"selector\":$(js_string "$selector")}" 2>/dev/null || true)
  [[ "$result" == true ]]
}

wait_for_selector() {
  local selector=$1
  local timeout_seconds=${2:-15}
  local deadline=$((SECONDS + timeout_seconds))

  while (( SECONDS < deadline )); do
    if selector_visible "$selector"; then
      return 0
    fi
    sleep 1
  done

  return 1
}

click_visible_text() {
  local pattern=$1
  local result
  result=$(playwright_auth_action click_visible_text "{\"pattern\":$(js_string "$pattern")}" 2>/dev/null || true)
  [[ "$result" == true ]]
}

fill_selector() {
  local selector=$1
  local value=$2
  playwright_auth_action fill "{\"selector\":$(js_string "$selector"),\"value\":$(js_string "$value")}" >/dev/null
}

clerk_state() {
  playwright_auth_action clerk_state "{\"signedInSelector\":$(js_string "$SIGNED_IN_SELECTOR")}"
}

ensure_clerk_signed_in() {
  auth_source_env "$AUTH_ENV_FILE"

  if [[ -z "${E2E_CLERK_USER_EMAIL:-}" || -z "${E2E_CLERK_USER_PASSWORD:-}" ]]; then
    print "clerk auth requires E2E_CLERK_USER_EMAIL and E2E_CLERK_USER_PASSWORD in $AUTH_ENV_FILE" >&2
    return 1
  fi

  if [[ "$NO_OPEN" != true ]]; then
    verify_browser_command open --url "$AUTH_ROUTE" >/dev/null
  fi

  if [[ "$FORCE" != true ]] && selector_visible "$SIGNED_IN_SELECTOR"; then
    print "already signed in"
    return 0
  fi

  local deadline=$((SECONDS + AUTH_TIMEOUT_SECONDS))
  local last_state=""

  while (( SECONDS < deadline )); do
    local state
    state=$(clerk_state 2>/dev/null || true)
    if [[ -z "$state" ]]; then
      sleep 1
      continue
    fi

    local signed_in email password challenge identifier_not_found title
    signed_in=$(printf '%s' "$state" | node -e 'let raw=""; process.stdin.on("data",(c)=>raw+=c); process.stdin.on("end",()=>{const p=JSON.parse(raw); process.stdout.write(String(Boolean(p.signed_in)));});')
    email=$(printf '%s' "$state" | node -e 'let raw=""; process.stdin.on("data",(c)=>raw+=c); process.stdin.on("end",()=>{const p=JSON.parse(raw); process.stdout.write(String(Boolean(p.email)));});')
    password=$(printf '%s' "$state" | node -e 'let raw=""; process.stdin.on("data",(c)=>raw+=c); process.stdin.on("end",()=>{const p=JSON.parse(raw); process.stdout.write(String(Boolean(p.password)));});')
    challenge=$(printf '%s' "$state" | node -e 'let raw=""; process.stdin.on("data",(c)=>raw+=c); process.stdin.on("end",()=>{const p=JSON.parse(raw); process.stdout.write(String(Boolean(p.challenge)));});')
    identifier_not_found=$(printf '%s' "$state" | node -e 'let raw=""; process.stdin.on("data",(c)=>raw+=c); process.stdin.on("end",()=>{const p=JSON.parse(raw); process.stdout.write(String(Boolean(p.identifier_not_found)));});')
    title=$(printf '%s' "$state" | node -e 'let raw=""; process.stdin.on("data",(c)=>raw+=c); process.stdin.on("end",()=>{const p=JSON.parse(raw); process.stdout.write(String(p.title || ""));});')

    if [[ "$signed_in" == true ]]; then
      print "signed in"
      return 0
    fi

    if [[ "$challenge" == true ]]; then
      print "clerk sign-in blocked by human verification challenge" >&2
      print "$state" >&2
      return 1
    fi

    if [[ "$identifier_not_found" == true ]]; then
      print "clerk sign-in failed: account not found for configured test email" >&2
      print "$state" >&2
      return 1
    fi

    if [[ "$email" == true ]]; then
      if [[ "$last_state" != "email" ]]; then
        fill_selector 'input[name="identifier"], input[type="email"], input[aria-label="Email address"]' "$E2E_CLERK_USER_EMAIL"
        click_visible_text '^continue$' >/dev/null 2>&1 || true
        last_state="email"
        sleep 1
        continue
      fi
    elif [[ "$password" == true ]]; then
      if [[ "$last_state" != "password" ]]; then
        fill_selector 'input[name="password"], input[type="password"], input[aria-label="Password"]' "$E2E_CLERK_USER_PASSWORD"
        click_visible_text '^continue$' >/dev/null 2>&1 || true
        last_state="password"
        sleep 1
        continue
      fi
    else
      click_visible_text '^sign[\\s_-]*in$' >/dev/null 2>&1 || true
      click_visible_text '^sign in$' >/dev/null 2>&1 || true
      last_state="trigger:${title}"
    fi

    sleep 1
  done

  print "timed out waiting for clerk sign-in to complete" >&2
  clerk_state >&2 || true
  return 1
}

case "${AUTH_PROVIDER:l}" in
  none|"")
    print "auth provider not configured; nothing to do"
    ;;
  clerk)
    ensure_clerk_signed_in
    ;;
  *)
    print "unsupported auth provider: $AUTH_PROVIDER" >&2
    exit 1
    ;;
esac
