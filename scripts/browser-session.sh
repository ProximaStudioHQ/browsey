#!/bin/zsh
set -euo pipefail
unsetopt xtrace verbose 2>/dev/null || true
setopt typesetsilent 2>/dev/null || true

SCRIPT_DIR=${0:A:h}
ROOT_DIR=${SCRIPT_DIR:h}
ENV_FILE="$ROOT_DIR/browser-manager/local.env"
PROJECT_ROOT_OVERRIDE=${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-}
CONFIG_FILE_OVERRIDE=${YSTACK_FRONTEND_VERIFY_CONFIG_FILE:-}
PROJECT_CONFIG_HELPER="$SCRIPT_DIR/project-config.sh"
LOCAL_SESSION_SCRIPT="$SCRIPT_DIR/local-browser-session.mjs"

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
    --)
      shift
      break
      ;;
    *)
      break
      ;;
  esac
done

if [[ -f "$ENV_FILE" ]]; then
  set -a
  source "$ENV_FILE"
  set +a
fi

if typeset -f ystack_load_project_env >/dev/null 2>&1 && [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  ystack_load_project_env "$PROJECT_ROOT_OVERRIDE" "$CONFIG_FILE_OVERRIDE"
fi

HOST_IP=$(getent hosts host.docker.internal 2>/dev/null | awk '{print $1}' | head -n1 || true)
if [[ -z "$HOST_IP" ]]; then
  HOST_IP="host.docker.internal"
fi

MANAGER_URL=${YSTACK_BROWSER_MANAGER_URL:-http://$HOST_IP:${YSTACK_BROWSER_MANAGER_PORT:-7600}}
CURL_BIN=${CURL_BIN:-$(command -v curl || true)}
NODE_BIN=${NODE_BIN:-$(command -v node || true)}
REQUEST_STATUS=""
REQUEST_BODY=""
REQUEST_ERROR=""
REQUEST_TIMEOUT_SECONDS=${YSTACK_BROWSER_MANAGER_TIMEOUT_SECONDS:-15}
REQUEST_CONNECT_TIMEOUT_SECONDS=${YSTACK_BROWSER_MANAGER_CONNECT_TIMEOUT_SECONDS:-2}
DEFAULT_PROJECT=${YSTACK_BROWSER_DEFAULT_PROJECT:-}
DEFAULT_SESSION_ID=${YSTACK_BROWSER_DEFAULT_SESSION_ID:-$DEFAULT_PROJECT}
DEFAULT_APP_URL=${YSTACK_BROWSER_DEFAULT_APP_URL:-}
DEFAULT_UPSTREAM_URL=${YSTACK_BROWSER_DEFAULT_UPSTREAM_URL:-}
DEFAULT_HEADLESS=${YSTACK_BROWSER_HEADLESS:-}
BROWSER_SESSION_MODE=${YSTACK_BROWSER_SESSION_MODE:-auto}
ALLOW_HOST_MANAGER=${YSTACK_BROWSER_ALLOW_HOST_MANAGER:-0}

if [[ -z "$CURL_BIN" ]]; then
  print "curl is required for frontend-verification/scripts/browser-session.sh" >&2
  exit 1
fi

if [[ -z "$NODE_BIN" ]]; then
  print "node is required for frontend-verification/scripts/browser-session.sh" >&2
  exit 1
fi

usage() {
  print "Usage:"
  print "  browser-session.sh ensure [project] [--fresh]"
  print "  browser-session.sh mcp [project] [--fresh]"
  print "  browser-session.sh health"
  print "  browser-session.sh status [session_id]"
  print "  browser-session.sh reset [session_id] [--wipe-profile]"
  print "  browser-session.sh stop [session_id]"
  print "  browser-session.sh projects"
  print "  browser-session.sh sessions"
  print "  browser-session.sh open-url <url> [session_id]"
}

resolve_local_browser_binary() {
  local candidate
  local -a claude_browser_candidates

  if [[ -n "${YSTACK_BROWSER_LOCAL_BINARY:-}" && -x "${YSTACK_BROWSER_LOCAL_BINARY}" ]]; then
    print -r -- "${YSTACK_BROWSER_LOCAL_BINARY}"
    return 0
  fi

  candidate=$(NODE_PATH="$ROOT_DIR/node_modules" "$NODE_BIN" -e 'try { const { chromium } = require("playwright-core"); process.stdout.write(chromium.executablePath() || ""); } catch {}' 2>/dev/null || true)
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    print -r -- "$candidate"
    return 0
  fi

  claude_browser_candidates=("$HOME"/.claude/tools/browsers/chromium-*/chrome-linux/chrome(N))
  for candidate in "${claude_browser_candidates[@]}"; do
    if [[ -x "$candidate" ]]; then
      print -r -- "$candidate"
      return 0
    fi
  done

  for candidate in \
    /usr/bin/chromium-browser \
    /usr/bin/chromium \
    /usr/bin/google-chrome \
    /usr/bin/google-chrome-stable
  do
    if [[ -x "$candidate" ]]; then
      print -r -- "$candidate"
      return 0
    fi
  done

  return 1
}

using_local_session_mode() {
  case "${BROWSER_SESSION_MODE:l}" in
    local)
      return 0
      ;;
    manager|remote|host)
      return 1
      ;;
  esac

  if [[ "$(uname -s 2>/dev/null)" != "Linux" ]]; then
    return 1
  fi

  [[ -x "$LOCAL_SESSION_SCRIPT" ]] || return 1
  resolve_local_browser_binary >/dev/null 2>&1
}

host_manager_allowed() {
  case "${ALLOW_HOST_MANAGER:l}" in
    1|true|yes|on)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

cleanup_remote_host_session() {
  local session_id=${DEFAULT_SESSION_ID:-$DEFAULT_PROJECT}

  [[ -n "$session_id" ]] || return 0
  [[ -n "${YSTACK_BROWSER_MANAGER_TOKEN:-}" ]] || return 0

  "$CURL_BIN" \
    --connect-timeout 1 \
    --max-time 3 \
    -sS \
    -X DELETE \
    -H "Authorization: Bearer ${YSTACK_BROWSER_MANAGER_TOKEN}" \
    "$MANAGER_URL/sessions/$session_id" >/dev/null 2>&1 || true
}

request() {
  local method=$1
  local path=$2
  local body=${3-}
  request_capture "$method" "$path" "$body"
  if [[ "$REQUEST_STATUS" == <-> && "$REQUEST_STATUS" -ge 200 && "$REQUEST_STATUS" -lt 300 ]]; then
    print -r -- "$REQUEST_BODY"
    return 0
  fi
  if [[ -n "$REQUEST_BODY" ]]; then
    print -r -- "$REQUEST_BODY" >&2
  elif [[ -n "$REQUEST_ERROR" ]]; then
    print "Browser manager request failed for $path via $MANAGER_URL: $REQUEST_ERROR" >&2
  fi
  return 1
}

request_capture() {
  local method=$1
  local path=$2
  local body=${3-}
  local -a curl_args
  local response
  local curl_exit_code

  REQUEST_STATUS=""
  REQUEST_BODY=""
  REQUEST_ERROR=""

  curl_args=(--connect-timeout "$REQUEST_CONNECT_TIMEOUT_SECONDS" --max-time "$REQUEST_TIMEOUT_SECONDS" -sS -X "$method" -H "Content-Type: application/json")
  if [[ -n "${YSTACK_BROWSER_MANAGER_TOKEN:-}" ]]; then
    curl_args+=(-H "Authorization: Bearer $YSTACK_BROWSER_MANAGER_TOKEN")
  fi
  if [[ -n "$body" ]]; then
    curl_args+=(-d "$body")
  fi
  response=$("$CURL_BIN" "${curl_args[@]}" -w $'\n%{http_code}' "$MANAGER_URL$path" 2>&1)
  curl_exit_code=$?
  if (( curl_exit_code != 0 )); then
    REQUEST_ERROR=$response
    return 0
  fi
  REQUEST_STATUS=${response##*$'\n'}
  if [[ "$response" == *$'\n'* ]]; then
    REQUEST_BODY=${response%$'\n'*}
  else
    REQUEST_BODY=""
  fi
}

json_field() {
  local field=$1
  "$NODE_BIN" -e 'const field = process.argv[1]; let raw = ""; process.stdin.on("data", (chunk) => raw += chunk); process.stdin.on("end", () => { const parsed = JSON.parse(raw); const value = parsed[field]; if (value === undefined || value === null) process.exit(1); process.stdout.write(String(value)); });' "$field"
}

json_bool_literal() {
  local value=${1:-}
  case "${value:l}" in
    1|true|yes|on)
      print "true"
      ;;
    0|false|no|off)
      print "false"
      ;;
    *)
      print "null"
      ;;
  esac
}

default_project() {
  if [[ -n "$DEFAULT_PROJECT" ]]; then
    print "$DEFAULT_PROJECT"
    return 0
  fi
  print ""
}

default_session_id() {
  if [[ -n "$DEFAULT_SESSION_ID" ]]; then
    print "$DEFAULT_SESSION_ID"
    return 0
  fi
  default_project
}

recoverable_ensure_error() {
  [[ "$REQUEST_BODY" == *"Chrome DevTools endpoint did not start on port"* ]]
}

recoverable_ensure_failure() {
  recoverable_ensure_error || [[ -n "$REQUEST_ERROR" ]]
}

probe_debug_port() {
  local port=$1
  "$CURL_BIN" --max-time 2 -sS "http://$HOST_IP:$port/json/version" 2>/dev/null || true
}

recover_orphaned_session_payload() {
  local project=${1:-$DEFAULT_PROJECT}
  local app_url=${2:-$DEFAULT_APP_URL}
  local upstream_url=${3:-$DEFAULT_UPSTREAM_URL}

  if [[ -z "$project" ]]; then
    return 1
  fi

  local port
  for port in {9222..9299}; do
    local response
    response=$(probe_debug_port "$port")
    if [[ -z "$response" || "$response" != *"webSocketDebuggerUrl"* ]]; then
      continue
    fi

    "$NODE_BIN" -e '
const [port, project, appUrl, upstreamUrl, hostIp] = process.argv.slice(1)
process.stdout.write(JSON.stringify({
  session_id: project,
  project,
  display_name: project,
  app_url: appUrl || null,
  upstream_url: upstreamUrl || null,
  browser_url: `http://${hostIp}:${port}`,
  browser_url_local: `http://127.0.0.1:${port}`,
  debug_port: Number(port),
  profile_dir: null,
  pid: null,
  status: "running",
  verification_spec: null,
  created_at: null,
  updated_at: null
}, null, 2))
' "$port" "$project" "$app_url" "$upstream_url" "$HOST_IP"
    return 0
  done

  return 1
}

if [[ $# -lt 1 ]]; then
  usage
  exit 1
fi

command=$1
shift

if using_local_session_mode; then
  local_browser_binary=$(resolve_local_browser_binary)
  export YSTACK_BROWSER_LOCAL_BINARY="$local_browser_binary"
  case "$command" in
    ensure|reset|stop)
      cleanup_remote_host_session
      ;;
  esac
  exec "$NODE_BIN" "$LOCAL_SESSION_SCRIPT" "$command" "$@"
fi

case "${BROWSER_SESSION_MODE:l}" in
  manager|remote|host)
    if [[ "$(uname -s 2>/dev/null)" == "Linux" ]] && ! host_manager_allowed; then
      print "Host browser-manager mode is disabled by default on Linux/Codex. Use local mode or set YSTACK_BROWSER_ALLOW_HOST_MANAGER=1 if you explicitly need the host path." >&2
      exit 1
    fi
    ;;
esac

case "$command" in
  ensure)
    project=$(default_project)
    if [[ $# -ge 1 && "${1-}" != "--fresh" ]]; then
      project=$1
      shift
    fi
    if [[ -z "$project" ]]; then
      usage
      exit 1
    fi
    fresh=false
    if [[ "${1-}" == "--fresh" ]]; then
      fresh=true
    fi
    if [[ "$fresh" != true ]]; then
      if recovered_payload=$(recover_orphaned_session_payload "$project" "$DEFAULT_APP_URL" "$DEFAULT_UPSTREAM_URL" 2>/dev/null); then
        print -r -- "$recovered_payload"
        exit 0
      fi
    fi
    local headless_literal
    headless_literal=$(json_bool_literal "$DEFAULT_HEADLESS")
    request_capture POST /sessions/ensure "{\"project\":\"$project\",\"fresh\":$fresh,\"headless\":$headless_literal}"
    if [[ "$REQUEST_STATUS" == <-> && "$REQUEST_STATUS" -ge 200 && "$REQUEST_STATUS" -lt 300 ]]; then
      print -r -- "$REQUEST_BODY"
      exit 0
    fi
    if recoverable_ensure_failure; then
      recover_orphaned_session_payload "$project" "$DEFAULT_APP_URL" "$DEFAULT_UPSTREAM_URL"
      exit $?
    fi
    if [[ -n "$REQUEST_BODY" ]]; then
      print -r -- "$REQUEST_BODY" >&2
    elif [[ -n "$REQUEST_ERROR" ]]; then
      print "Browser session ensure failed via $MANAGER_URL: $REQUEST_ERROR" >&2
    fi
    exit 1
    ;;
  mcp)
    project=$(default_project)
    if [[ $# -ge 1 && "${1-}" != "--fresh" ]]; then
      project=$1
      shift
    fi
    if [[ -z "$project" ]]; then
      usage
      exit 1
    fi
    fresh=false
    if [[ "${1-}" == "--fresh" ]]; then
      fresh=true
    fi
    if [[ "$fresh" == true ]]; then
      response=$("$0" ensure "$project" --fresh)
    else
      response=$("$0" ensure "$project")
    fi
    browser_url=$(printf '%s' "$response" | json_field browser_url)
    print "npx -y chrome-devtools-mcp@latest --browser-url=$browser_url"
    ;;
  health)
    request GET /health
    ;;
  status)
    session_id=${1:-$(default_session_id)}
    if [[ -z "$session_id" ]]; then
      usage
      exit 1
    fi
    request GET "/sessions/$session_id"
    ;;
  reset)
    session_id=$(default_session_id)
    if [[ $# -ge 1 && "${1-}" != "--wipe-profile" ]]; then
      session_id=$1
      shift
    fi
    if [[ -z "$session_id" ]]; then
      usage
      exit 1
    fi
    wipe_profile=false
    if [[ "${1-}" == "--wipe-profile" ]]; then
      wipe_profile=true
    fi
    request POST /sessions/reset "{\"session_id\":\"$session_id\",\"wipe_profile\":$wipe_profile}"
    ;;
  stop)
    session_id=${1:-$(default_session_id)}
    if [[ -z "$session_id" ]]; then
      usage
      exit 1
    fi
    request DELETE "/sessions/$session_id"
    ;;
  projects)
    request GET /projects
    ;;
  sessions)
    request GET /sessions
    ;;
  open-url)
    if [[ $# -lt 1 ]]; then
      usage
      exit 1
    fi
    if [[ "$1" == http* || "$1" == /* ]]; then
      url=$1
      session_id=${2:-$(default_session_id)}
    else
      session_id=$1
      url=${2:-}
    fi
    if [[ -z "$session_id" || -z "$url" ]]; then
      usage
      exit 1
    fi
    request POST /sessions/open-url "{\"session_id\":\"$session_id\",\"url\":\"$url\"}"
    ;;
  *)
    usage
    exit 1
    ;;
esac
