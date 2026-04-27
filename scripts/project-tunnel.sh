#!/bin/zsh
set -euo pipefail
unsetopt xtrace verbose 2>/dev/null || true
setopt typesetsilent 2>/dev/null || true

SCRIPT_DIR=${0:A:h}
STACK_ROOT=${SCRIPT_DIR:h}
PROJECT_ROOT_OVERRIDE=${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-}
CONFIG_FILE_OVERRIDE=${YSTACK_FRONTEND_VERIFY_CONFIG_FILE:-}
TUNNEL_NAME=${YSTACK_TUNNEL_NAME:-}
PROJECT_CONFIG_HELPER="$SCRIPT_DIR/project-config.sh"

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
    --name)
      if [[ $# -lt 2 ]]; then
        print "--name requires a value" >&2
        exit 1
      fi
      TUNNEL_NAME=$2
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

LOCAL_ENV=${YSTACK_TUNNEL_ENV_FILE:-}
CLIENT_SCRIPT=${YSTACK_TUNNEL_CLIENT_SCRIPT:-$STACK_ROOT/browser-manager/tunnel-client.mjs}
PID_FILE=${YSTACK_TUNNEL_PID_FILE:-}
LOG_FILE=${YSTACK_TUNNEL_LOG_FILE:-}
PROJECT_SLUG=${YSTACK_TUNNEL_PROJECT:-}
TARGET_ORIGIN=${YSTACK_TUNNEL_TARGET_ORIGIN:-}
NODE_BIN=${NODE_BIN:-$(command -v node || true)}

if typeset -f ystack_load_project_env >/dev/null 2>&1 && [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  ystack_load_project_env "$PROJECT_ROOT_OVERRIDE" "$CONFIG_FILE_OVERRIDE"
fi

tunnel_env_value() {
  local suffix=$1
  local key="YSTACK_TUNNEL_${TUNNEL_NAME}_${suffix}"
  print -r -- "${(P)key-}"
}

if [[ -n "$TUNNEL_NAME" ]]; then
  LOCAL_ENV=${LOCAL_ENV:-$(tunnel_env_value ENV_FILE)}
  PID_FILE=${PID_FILE:-$(tunnel_env_value PID_FILE)}
  LOG_FILE=${LOG_FILE:-$(tunnel_env_value LOG_FILE)}
  PROJECT_SLUG=${PROJECT_SLUG:-$(tunnel_env_value PROJECT)}
  TARGET_ORIGIN=${TARGET_ORIGIN:-$(tunnel_env_value TARGET_ORIGIN)}
fi

if [[ -n "$LOCAL_ENV" && -f "$LOCAL_ENV" ]]; then
  set -a
  source "$LOCAL_ENV"
  set +a
fi

if [[ -z "$NODE_BIN" ]]; then
  print "node is required for project-tunnel.sh" >&2
  exit 1
fi

if [[ -z "$PID_FILE" || -z "$LOG_FILE" || -z "$PROJECT_SLUG" || -z "$TARGET_ORIGIN" ]]; then
  print "YSTACK_TUNNEL_PID_FILE, YSTACK_TUNNEL_LOG_FILE, YSTACK_TUNNEL_PROJECT, and YSTACK_TUNNEL_TARGET_ORIGIN are required" >&2
  exit 1
fi

if [[ ! -f "$CLIENT_SCRIPT" ]]; then
  print "Tunnel client script not found: $CLIENT_SCRIPT" >&2
  exit 1
fi

start_tunnel() {
  if [[ -f "$PID_FILE" ]]; then
    existing_pid=$(cat "$PID_FILE")
    if kill -0 "$existing_pid" 2>/dev/null; then
      return 0
    fi
    rm -f "$PID_FILE"
  fi

  : > "$LOG_FILE"
  if command -v setsid >/dev/null 2>&1; then
    setsid "$NODE_BIN" "$CLIENT_SCRIPT" "$PROJECT_SLUG" "$TARGET_ORIGIN" >>"$LOG_FILE" 2>&1 </dev/null &
  else
    nohup "$NODE_BIN" "$CLIENT_SCRIPT" "$PROJECT_SLUG" "$TARGET_ORIGIN" >>"$LOG_FILE" 2>&1 </dev/null &
  fi
  echo $! > "$PID_FILE"
}

stop_tunnel() {
  if [[ -f "$PID_FILE" ]]; then
    existing_pid=$(cat "$PID_FILE")
    kill "$existing_pid" 2>/dev/null || true
    rm -f "$PID_FILE"
  fi
}

status_tunnel() {
  if [[ -f "$PID_FILE" ]]; then
    existing_pid=$(cat "$PID_FILE")
    if kill -0 "$existing_pid" 2>/dev/null; then
      print "running pid=$existing_pid"
      exit 0
    fi
  fi
  print "stopped"
  exit 1
}

command=start
if [[ $# -ge 1 ]]; then
  if [[ "$1" == http* ]]; then
    TARGET_ORIGIN=$1
  else
    command=$1
  fi
fi
if [[ $# -ge 2 ]]; then
  TARGET_ORIGIN=$2
fi

case "$command" in
  start)
    start_tunnel
    ;;
  stop)
    stop_tunnel
    ;;
  restart)
    stop_tunnel
    start_tunnel
    ;;
  status)
    status_tunnel
    ;;
  *)
    print "Usage: frontend-verification/scripts/project-tunnel.sh [--project-root <path>] [--name <tunnel>] [start|stop|restart|status] [target-origin]" >&2
    exit 1
    ;;
esac
