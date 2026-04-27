#!/bin/zsh
set -euo pipefail
unsetopt xtrace verbose 2>/dev/null || true
setopt typesetsilent 2>/dev/null || true

SCRIPT_DIR=${0:A:h}
ROOT_DIR=${SCRIPT_DIR:h}
PROJECT_ROOT_OVERRIDE=${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-}
CONFIG_FILE_OVERRIDE=${YSTACK_FRONTEND_VERIFY_CONFIG_FILE:-}
PROJECT_CONFIG_HELPER="$SCRIPT_DIR/project-config.sh"
BROWSER_SESSION_SCRIPT="$ROOT_DIR/scripts/browser-session.sh"
INSPECT_SCRIPT="$SCRIPT_DIR/browser-inspect.mjs"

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

ENSURE_SESSION=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ensure-session)
      ENSURE_SESSION=true
      shift
      ;;
    *)
      break
      ;;
  esac
done

if typeset -f ystack_load_project_env >/dev/null 2>&1 && [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  ystack_load_project_env "$PROJECT_ROOT_OVERRIDE" "$CONFIG_FILE_OVERRIDE"
fi

if [[ ! -x "$INSPECT_SCRIPT" ]]; then
  print "browser inspect script not found: $INSPECT_SCRIPT" >&2
  exit 1
fi

if [[ ! -x "$BROWSER_SESSION_SCRIPT" ]]; then
  print "browser-session script not found: $BROWSER_SESSION_SCRIPT" >&2
  exit 1
fi

session_args=()
if [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  session_args+=(--project-root "$PROJECT_ROOT_OVERRIDE")
fi

if [[ "$ENSURE_SESSION" == true ]]; then
  SESSION_JSON=$("$BROWSER_SESSION_SCRIPT" "${session_args[@]}" ensure)
else
  if ! SESSION_JSON=$("$BROWSER_SESSION_SCRIPT" "${session_args[@]}" status 2>/dev/null); then
    print "No live browser session to inspect. Open the app first with the project verifier." >&2
    exit 1
  fi
fi

BROWSER_URL=$(
  printf '%s' "$SESSION_JSON" | node -e '
let raw = "";
process.stdin.on("data", (c) => raw += c);
process.stdin.on("end", () => {
  const payload = JSON.parse(raw);
  const value = payload.browser_url_local || payload.browser_url || "";
  process.stdout.write(String(value));
});
'
)
APP_URL=$(
  printf '%s' "$SESSION_JSON" | node -e '
let raw = "";
process.stdin.on("data", (c) => raw += c);
process.stdin.on("end", () => {
  const payload = JSON.parse(raw);
  process.stdout.write(String(payload.app_url || ""));
});
'
)
UPSTREAM_URL=$(
  printf '%s' "$SESSION_JSON" | node -e '
let raw = "";
process.stdin.on("data", (c) => raw += c);
process.stdin.on("end", () => {
  const payload = JSON.parse(raw);
  process.stdout.write(String(payload.upstream_url || ""));
});
'
)

if [[ -z "$BROWSER_URL" ]]; then
  print "Unable to determine browser CDP URL" >&2
  exit 1
fi

command=${1:-report}
if [[ $# -gt 0 ]]; then
  shift
fi

YSTACK_BROWSER_CDP_URL="$BROWSER_URL" \
YSTACK_BROWSER_APP_URL="$APP_URL" \
YSTACK_BROWSER_UPSTREAM_URL="$UPSTREAM_URL" \
node "$INSPECT_SCRIPT" "$command" "$@"
