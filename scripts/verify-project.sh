#!/bin/zsh
set -euo pipefail
unsetopt xtrace verbose 2>/dev/null || true
setopt typesetsilent 2>/dev/null || true

SCRIPT_DIR=${0:A:h}
STACK_ROOT=${SCRIPT_DIR:h}
PROJECT_ROOT_OVERRIDE=${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-}
CONFIG_FILE_OVERRIDE=${YSTACK_FRONTEND_VERIFY_CONFIG_FILE:-}
PROJECT_CONFIG_HELPER="$SCRIPT_DIR/project-config.sh"

BROWSER_SESSION_WRAPPER=${YSTACK_VERIFY_BROWSER_SESSION_WRAPPER:-}
AGENT_BROWSER_WRAPPER=${YSTACK_VERIFY_AGENT_BROWSER_WRAPPER:-}
RUNTIME_MANAGER=${YSTACK_VERIFY_RUNTIME_MANAGER:-}
BROWSER_INSPECT_SCRIPT="$STACK_ROOT/scripts/browser-inspect.sh"
AGENT_BROWSER_IDLE_TIMEOUT=${YSTACK_VERIFY_AGENT_IDLE_TIMEOUT_MS:-90000}
DEFAULT_URL=${YSTACK_VERIFY_DEFAULT_URL:-}
BROWSER_SESSION_SCRIPT="$STACK_ROOT/scripts/browser-session.sh"
AGENT_BROWSER_SCRIPT="$STACK_ROOT/scripts/agent-browser-project.sh"
RUNTIME_SCRIPT="$STACK_ROOT/scripts/runtime-services.sh"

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

if typeset -f ystack_load_project_env >/dev/null 2>&1 && [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  ystack_load_project_env "$PROJECT_ROOT_OVERRIDE" "$CONFIG_FILE_OVERRIDE"
fi

DEFAULT_URL=${YSTACK_VERIFY_DEFAULT_URL:-$DEFAULT_URL}
LOCK_NAME=${YSTACK_VERIFY_LOCK_NAME:-${YSTACK_BROWSER_DEFAULT_SESSION_ID:-${YSTACK_BROWSER_DEFAULT_PROJECT:-verify}}}
LOCK_FILE="${TMPDIR:-/tmp}/ystack-browser-session-${LOCK_NAME}.lock"

HOST_IP=$(getent hosts host.docker.internal 2>/dev/null | awk '{print $1}' | head -n1 || true)
if [[ -z "$HOST_IP" ]]; then
  HOST_IP="host.docker.internal"
fi

usage() {
  print "Usage:"
  print "  frontend-verification/scripts/verify-project.sh doctor"
  print "  frontend-verification/scripts/verify-project.sh cleanup"
  print "  frontend-verification/scripts/verify-project.sh teardown"
  print "  frontend-verification/scripts/verify-project.sh inspect [--json]"
  print "  frontend-verification/scripts/verify-project.sh preflight [--url <path-or-url>] [--viewport <desktop|mobile|WIDTHxHEIGHT>] [--reuse-session]"
  print "  frontend-verification/scripts/verify-project.sh open [--url <path-or-url>] [--viewport <desktop|mobile|WIDTHxHEIGHT>] [--reuse-session]"
}

status_line() {
  if [[ "${YSTACK_VERIFY_QUIET:-0}" == "1" ]]; then
    return 0
  fi
  print "[yverify] $*" >&2
}

acquire_lock() {
  local timeout_seconds=${1:-25}
  exec {LOCK_FD}> "$LOCK_FILE"
  if flock -w "$timeout_seconds" "$LOCK_FD"; then
    trap release_lock EXIT INT TERM
    return 0
  fi

  print "Another verify-project run is already using this browser session" >&2
  return 1
}

release_lock() {
  if [[ -n "${LOCK_FD:-}" ]]; then
    flock -u "$LOCK_FD" >/dev/null 2>&1 || true
    unset LOCK_FD
  fi
}

require_cmd() {
  local cmd=$1
  if ! command -v "$cmd" >/dev/null 2>&1; then
    print "$cmd is required for verify-project.sh" >&2
    exit 1
  fi
}

require_file_if_set() {
  local file_path=$1
  local label=$2
  if [[ -n "$file_path" && ! -x "$file_path" ]]; then
    print "$label not found or not executable: $file_path" >&2
    exit 1
  fi
}

json_field() {
  local field=$1
  node -e 'const field = process.argv[1]; let raw = ""; process.stdin.on("data", (c) => raw += c); process.stdin.on("end", () => { const parsed = JSON.parse(raw); const value = parsed[field]; if (value === undefined || value === null) process.exit(1); process.stdout.write(String(value)); });' "$field"
}

json_has_field() {
  local field=$1
  node -e 'const field = process.argv[1]; let raw = ""; process.stdin.on("data", (c) => raw += c); process.stdin.on("end", () => { const parsed = JSON.parse(raw); process.exit(Object.prototype.hasOwnProperty.call(parsed, field) ? 0 : 1); });' "$field"
}

health_probe_url() {
  local session_json=$1
  printf '%s' "$session_json" | node -e '
let raw = "";
process.stdin.on("data", (c) => raw += c);
process.stdin.on("end", () => {
  const parsed = JSON.parse(raw);
  const mode = parsed.mode || "";
  const source = parsed.app_url || parsed.upstream_url || "http://localhost:4101";
  if (mode === "local") {
    process.stdout.write(source);
    return;
  }
  const url = new URL(source);
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
    url.hostname = "host.docker.internal";
  }
  process.stdout.write(url.toString());
});
'
}

browser_local_env_path() {
  if [[ -n "${YSTACK_BROWSER_LOCAL_ENV_FILE:-}" ]]; then
    print -r -- "$YSTACK_BROWSER_LOCAL_ENV_FILE"
    return 0
  fi

  if [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
    print -r -- "$PROJECT_ROOT_OVERRIDE/.ystack/verification/browser-manager.local.env"
  fi
}

resolve_target_url() {
  local base_url=$1
  local target_override=${2:-}

  if [[ -z "$target_override" ]]; then
    if [[ -n "$DEFAULT_URL" ]]; then
      target_override=$DEFAULT_URL
    else
      print "$base_url"
      return 0
    fi
  fi

  node -e '
const [baseUrl, targetOverride] = process.argv.slice(1)
const resolved = new URL(targetOverride, baseUrl)
process.stdout.write(resolved.toString())
' "$base_url" "$target_override"
}

cleanup_agent_browser() {
  AGENT_BROWSER_IDLE_TIMEOUT_MS=$AGENT_BROWSER_IDLE_TIMEOUT agent_browser_command close --all >/dev/null 2>&1 || true

  local daemon_pids
  daemon_pids=$(ps -eo pid=,command= | awk '/agent-browser/ && !/awk/ {print $1}' || true)
  if [[ -n "${daemon_pids// /}" ]]; then
    print "$daemon_pids" | xargs -r kill -TERM >/dev/null 2>&1 || true
    sleep 1
    local lingering_pids=""
    for pid in ${(f)daemon_pids}; do
      [[ -n "$pid" ]] || continue
      if kill -0 "$pid" >/dev/null 2>&1; then
        lingering_pids+="$pid"$'\n'
      fi
    done
    if [[ -n "${lingering_pids// /}" ]]; then
      print "$lingering_pids" | xargs -r kill -KILL >/dev/null 2>&1 || true
    fi
  fi
}

cleanup_managed_session() {
  browser_session_command stop >/dev/null 2>&1 || true
}

cleanup_runtime() {
  if runtime_manager_configured; then
    runtime_manager_command stop >/dev/null 2>&1 || true
  fi
}

ensure_runtime() {
  if runtime_manager_configured; then
    runtime_manager_command ensure
  fi
}

print_runtime_status() {
  if runtime_manager_configured; then
    runtime_manager_command status || true
  else
    print "runtime manager not configured"
  fi
}

wait_for_app() {
  local url=$1
  local timeout_seconds=${2:-60}
  local deadline=$((SECONDS + timeout_seconds))
  local last_http_code=""

  while (( SECONDS < deadline )); do
    local http_code
    http_code=$(curl --max-time 5 -sS -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)
    last_http_code=$http_code
    if [[ "$http_code" == <-> && "$http_code" -ge 200 && "$http_code" -lt 400 ]]; then
      return 0
    fi
    sleep 1
  done

  if [[ -n "$last_http_code" ]]; then
    print "App did not become healthy at $url within ${timeout_seconds}s (last status: $last_http_code)" >&2
  else
    print "App did not become healthy at $url within ${timeout_seconds}s" >&2
  fi
  return 1
}

close_extra_pages() {
  local session_json=$1
  local browser_url debug_port
  browser_url=$(printf '%s' "$session_json" | json_field browser_url_local 2>/dev/null || true)
  if [[ -z "$browser_url" ]]; then
    browser_url=$(printf '%s' "$session_json" | json_field browser_url 2>/dev/null || true)
  fi
  if [[ -z "$browser_url" ]]; then
    debug_port=$(printf '%s' "$session_json" | json_field debug_port 2>/dev/null || true)
    if [[ -n "$debug_port" ]]; then
      browser_url="http://$HOST_IP:$debug_port"
    fi
  fi
  if [[ -z "$browser_url" ]]; then
    return 0
  fi
  browser_url=${browser_url%/}

  curl --max-time 5 -sS "$browser_url/json/list" | node -e '
let raw = "";
process.stdin.on("data", (chunk) => raw += chunk);
process.stdin.on("end", () => {
  const pages = JSON.parse(raw).filter((target) => target.type === "page");
  for (const target of pages.slice(1)) {
    console.log(target.id);
  }
});
' | while IFS= read -r page_id; do
    [[ -n "$page_id" ]] || continue
    curl --max-time 5 -sS "$browser_url/json/close/$page_id" >/dev/null 2>&1 || true
  done
}

browser_session_command() {
  if [[ -n "$BROWSER_SESSION_WRAPPER" ]]; then
    "$BROWSER_SESSION_WRAPPER" "$@"
  elif [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
    "$BROWSER_SESSION_SCRIPT" --project-root "$PROJECT_ROOT_OVERRIDE" "$@"
  else
    return 1
  fi
}

current_session_json() {
  emulate -L zsh
  setopt localoptions noerrexit pipefail
  local output
  output=$(browser_session_command status 2>/dev/null)
  if [[ $? -eq 0 && -n "$output" ]]; then
    print -r -- "$output"
    return 0
  fi
  return 1
}

agent_browser_command() {
  if [[ -n "$AGENT_BROWSER_WRAPPER" ]]; then
    YSTACK_VERIFY_SESSION_LOCK_HELD=1 "$AGENT_BROWSER_WRAPPER" "$@"
  elif [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
    YSTACK_VERIFY_SESSION_LOCK_HELD=1 "$AGENT_BROWSER_SCRIPT" --project-root "$PROJECT_ROOT_OVERRIDE" "$@"
  else
    return 1
  fi
}

runtime_manager_command() {
  if [[ -n "$RUNTIME_MANAGER" ]]; then
    "$RUNTIME_MANAGER" "$@"
  elif [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
    "$RUNTIME_SCRIPT" --project-root "$PROJECT_ROOT_OVERRIDE" "$@"
  else
    return 1
  fi
}

runtime_manager_configured() {
  [[ -n "$RUNTIME_MANAGER" || -n "$PROJECT_ROOT_OVERRIDE" ]]
}

set_viewport() {
  local viewport=$1
  local width=""
  local height=""

  case "$viewport" in
    ""|default)
      return 0
      ;;
    desktop)
      width=1440
      height=1024
      ;;
    mobile)
      width=390
      height=844
      ;;
    <->x<->)
      width=${viewport%x*}
      height=${viewport#*x}
      ;;
    *)
      print "Unknown viewport: $viewport" >&2
      exit 1
      ;;
  esac

  AGENT_BROWSER_IDLE_TIMEOUT_MS=$AGENT_BROWSER_IDLE_TIMEOUT agent_browser_command set viewport "$width" "$height" >/dev/null
}

open_target_url() {
  local url=$1
  AGENT_BROWSER_IDLE_TIMEOUT_MS=$AGENT_BROWSER_IDLE_TIMEOUT agent_browser_command open "$url" >/dev/null
}

browser_inspect_command() {
  if [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
    "$BROWSER_INSPECT_SCRIPT" --project-root "$PROJECT_ROOT_OVERRIDE" "$@"
  else
    "$BROWSER_INSPECT_SCRIPT" "$@"
  fi
}

settle_browser() {
  local wait_ms=${1:-1500}
  AGENT_BROWSER_IDLE_TIMEOUT_MS=$AGENT_BROWSER_IDLE_TIMEOUT agent_browser_command wait "$wait_ms" >/dev/null 2>&1 || true
}

print_probe_status() {
  local url=$1
  local http_code

  http_code=$(curl --connect-timeout 2 --max-time 5 -sS -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)
  if [[ "$http_code" == <-> && "$http_code" -ge 100 ]]; then
    print "$http_code"
  else
    print "unreachable"
  fi
}

require_cmd curl
require_cmd node
if [[ -n "$BROWSER_SESSION_WRAPPER" ]]; then
  require_file_if_set "$BROWSER_SESSION_WRAPPER" "browser-session wrapper"
elif [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  require_file_if_set "$BROWSER_SESSION_SCRIPT" "browser-session script"
fi
if [[ -n "$AGENT_BROWSER_WRAPPER" ]]; then
  require_file_if_set "$AGENT_BROWSER_WRAPPER" "agent-browser wrapper"
elif [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  require_file_if_set "$AGENT_BROWSER_SCRIPT" "agent-browser script"
fi
if [[ -n "$RUNTIME_MANAGER" ]]; then
  require_file_if_set "$RUNTIME_MANAGER" "runtime manager"
elif [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  require_file_if_set "$RUNTIME_SCRIPT" "runtime manager script"
fi
if [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  require_file_if_set "$BROWSER_INSPECT_SCRIPT" "browser inspect script"
fi

if [[ -z "$BROWSER_SESSION_WRAPPER" && -z "$PROJECT_ROOT_OVERRIDE" ]]; then
  print "Provide either YSTACK_VERIFY_BROWSER_SESSION_WRAPPER or --project-root" >&2
  exit 1
fi

if [[ -z "$AGENT_BROWSER_WRAPPER" && -z "$PROJECT_ROOT_OVERRIDE" ]]; then
  print "Provide either YSTACK_VERIFY_AGENT_BROWSER_WRAPPER or --project-root" >&2
  exit 1
fi

if [[ $# -lt 1 ]]; then
  usage
  exit 1
fi

command=$1
shift

case "$command" in
  doctor)
    acquire_lock
    print "runtime:"
    print_runtime_status
    local_env_path=$(browser_local_env_path)
    if [[ -n "$local_env_path" ]]; then
      print ""
      print "browser-manager-local-env:"
      if [[ -f "$local_env_path" ]]; then
        print "present: $local_env_path"
      else
        print "missing: $local_env_path"
      fi
    fi
    print ""
    print "browser-manager:"
    browser_session_command health
    print ""
    print "session:"
    session_json=$(current_session_json 2>/dev/null || true)
    if [[ -n "$session_json" ]]; then
      print "$session_json"
      if ! printf '%s' "$session_json" | json_has_field headless 2>/dev/null; then
        print ""
        print "warning: browser-manager is missing headless session support; restart the host LaunchAgent with ./frontend-verification/install-host-stack.sh"
      fi
      probe_url=$(health_probe_url "$session_json")
    else
      print "none"
      probe_url=${YSTACK_RUNTIME_PROBE_frontend_local_URL:-${YSTACK_BROWSER_DEFAULT_APP_URL:-${YSTACK_BROWSER_DEFAULT_UPSTREAM_URL:-http://127.0.0.1:3000}}}
    fi
    print ""
    print "probe_url: $probe_url"
    print "probe_status:"
    print_probe_status "$probe_url"
    ;;
  cleanup)
    acquire_lock
    status_line "Cleaning browser action residue"
    cleanup_agent_browser
    ;;
  inspect)
    acquire_lock
    browser_inspect_command report "$@"
    ;;
  teardown)
    acquire_lock
    status_line "Stopping browser action residue"
    cleanup_agent_browser
    status_line "Stopping browser session"
    cleanup_managed_session
    status_line "Stopping project runtime"
    cleanup_runtime
    ;;
  preflight|open)
    acquire_lock
    viewport=""
    fresh_session=true
    target_override=""

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --fresh-session)
          fresh_session=true
          shift
          ;;
        --reuse-session)
          fresh_session=false
          shift
          ;;
        --url)
          if [[ $# -lt 2 ]]; then
            print "--url requires a value" >&2
            exit 1
          fi
          target_override=$2
          shift 2
          ;;
        --viewport)
          if [[ $# -lt 2 ]]; then
            print "--viewport requires a value" >&2
            exit 1
          fi
          viewport=$2
          shift 2
          ;;
        *)
          print "Unknown option: $1" >&2
          exit 1
          ;;
      esac
    done

    status_line "Ensuring project runtime"
    ensure_runtime
    status_line "Cleaning browser action residue"
    cleanup_agent_browser
    if [[ "$fresh_session" == true ]]; then
      status_line "Starting fresh browser session"
      session_json=$(browser_session_command ensure --fresh)
    else
      status_line "Reusing browser session"
      session_json=$(browser_session_command ensure)
    fi

    app_url=$(printf '%s' "$session_json" | json_field app_url)
    target_url=$(resolve_target_url "$app_url" "$target_override")
    probe_url=$(health_probe_url "$session_json")
    status_line "Waiting for app at $probe_url"
    wait_for_app "$probe_url" 75
    close_extra_pages "$session_json"
    status_line "Setting viewport ${viewport:-default}"
    set_viewport "$viewport"

    if [[ "$command" == "open" ]]; then
      status_line "Opening $target_url"
      open_target_url "$target_url"
      settle_browser 1500
      status_line "Installing browser evidence hooks"
      browser_inspect_command install --reset >/dev/null 2>&1 || true
      AGENT_BROWSER_IDLE_TIMEOUT_MS=$AGENT_BROWSER_IDLE_TIMEOUT agent_browser_command snapshot
    else
      print "$session_json"
    fi
    ;;
  *)
    usage
    exit 1
    ;;
esac
