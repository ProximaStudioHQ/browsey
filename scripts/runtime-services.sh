#!/bin/zsh
set -euo pipefail
unsetopt xtrace verbose 2>/dev/null || true
setopt typesetsilent 2>/dev/null || true

PROJECT_ROOT=${YSTACK_RUNTIME_PROJECT_ROOT:-$PWD}
STATE_DIR=${YSTACK_RUNTIME_STATE_DIR:-$PROJECT_ROOT/.ystack/verification}
DEFAULT_WAIT_SECONDS=${YSTACK_RUNTIME_DEFAULT_WAIT_SECONDS:-90}
DEFAULT_STABILITY_SECONDS=${YSTACK_RUNTIME_DEFAULT_STABILITY_SECONDS:-2}
SERVICES_RAW=${YSTACK_RUNTIME_SERVICES:-}
PROBES_RAW=${YSTACK_RUNTIME_PROBES:-}
PROJECT_ROOT_OVERRIDE=${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-}
CONFIG_FILE_OVERRIDE=${YSTACK_FRONTEND_VERIFY_CONFIG_FILE:-}
PROJECT_CONFIG_HELPER="${0:A:h}/project-config.sh"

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

PROJECT_ROOT=${YSTACK_RUNTIME_PROJECT_ROOT:-${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-$PROJECT_ROOT}}
STATE_DIR=${YSTACK_RUNTIME_STATE_DIR:-$PROJECT_ROOT/.ystack/verification}
DEFAULT_WAIT_SECONDS=${YSTACK_RUNTIME_DEFAULT_WAIT_SECONDS:-90}
DEFAULT_STABILITY_SECONDS=${YSTACK_RUNTIME_DEFAULT_STABILITY_SECONDS:-2}
SERVICES_RAW=${YSTACK_RUNTIME_SERVICES:-}
PROBES_RAW=${YSTACK_RUNTIME_PROBES:-}

mkdir -p "$STATE_DIR"

usage() {
  print "Usage:"
  print "  frontend-verification/scripts/runtime-services.sh ensure"
  print "  frontend-verification/scripts/runtime-services.sh status"
  print "  frontend-verification/scripts/runtime-services.sh stop"
  print "  frontend-verification/scripts/runtime-services.sh restart"
}

env_value() {
  local key=$1
  print -r -- "${(P)key-}"
}

split_words() {
  local raw=$1
  local -a parts
  if [[ -z "$raw" ]]; then
    return 0
  fi
  parts=(${=raw})
  printf '%s\n' "${parts[@]}"
}

service_var() {
  local service=$1
  local suffix=$2
  print "YSTACK_RUNTIME_${service}_${suffix}"
}

probe_var() {
  local probe=$1
  local suffix=$2
  print "YSTACK_RUNTIME_PROBE_${probe}_${suffix}"
}

service_pid_file() {
  local service=$1
  local configured
  configured=$(env_value "$(service_var "$service" PID_FILE)")
  if [[ -n "$configured" ]]; then
    print "$configured"
  else
    print "$STATE_DIR/${service}.pid"
  fi
}

service_log_file() {
  local service=$1
  local configured
  configured=$(env_value "$(service_var "$service" LOG_FILE)")
  if [[ -n "$configured" ]]; then
    print "$configured"
  else
    print "$STATE_DIR/${service}.log"
  fi
}

url_ready() {
  local url=$1
  local http_code
  http_code=$(curl --max-time 5 -sS -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)
  [[ "$http_code" == <-> && "$http_code" -ge 200 && "$http_code" -lt 400 ]]
}

wait_for_url() {
  local url=$1
  local timeout_seconds=${2:-$DEFAULT_WAIT_SECONDS}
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
    print "Timed out waiting for $url (last status: $last_http_code)" >&2
  else
    print "Timed out waiting for $url" >&2
  fi
  return 1
}

pid_from_file() {
  local pid_file=$1
  if [[ ! -f "$pid_file" ]]; then
    return 1
  fi

  local pid
  pid=$(<"$pid_file")
  if [[ -z "$pid" ]]; then
    rm -f "$pid_file"
    return 1
  fi

  print "$pid"
}

pid_alive() {
  local pid=$1
  kill -0 "$pid" >/dev/null 2>&1
}

ensure_pid_file_live() {
  local pid_file=$1
  local pid
  pid=$(pid_from_file "$pid_file" 2>/dev/null || true)
  if [[ -z "$pid" ]]; then
    return 1
  fi

  if pid_alive "$pid"; then
    return 0
  fi

  rm -f "$pid_file"
  return 1
}

start_background_command() {
  local pid_file=$1
  local log_file=$2
  local command=$3

  if ensure_pid_file_live "$pid_file"; then
    return 0
  fi

  : > "$log_file"
  if command -v setsid >/dev/null 2>&1; then
    setsid zsh -lc "cd \"$PROJECT_ROOT\" && $command" >>"$log_file" 2>&1 </dev/null &
  else
    nohup zsh -lc "cd \"$PROJECT_ROOT\" && $command" >>"$log_file" 2>&1 </dev/null &
  fi
  print "$!" > "$pid_file"
}

stop_background_command() {
  local pid_file=$1
  local pid
  pid=$(pid_from_file "$pid_file" 2>/dev/null || true)
  if [[ -z "$pid" ]]; then
    rm -f "$pid_file"
    return 0
  fi

  local pgid=""
  pgid=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)

  if pid_alive "$pid"; then
    if [[ -n "$pgid" ]]; then
      pkill -TERM -g "$pgid" >/dev/null 2>&1 || true
    fi
    kill "$pid" >/dev/null 2>&1 || true
    local deadline=$((SECONDS + 10))
    while (( SECONDS < deadline )); do
      if ! pid_alive "$pid"; then
        break
      fi
      sleep 1
    done
    if pid_alive "$pid"; then
      if [[ -n "$pgid" ]]; then
        pkill -KILL -g "$pgid" >/dev/null 2>&1 || true
      fi
      kill -9 "$pid" >/dev/null 2>&1 || true
    fi
  fi

  rm -f "$pid_file"
}

print_log_hint() {
  local label=$1
  local log_file=$2
  print "$label failed. Check $log_file" >&2
}

service_ready_url() {
  local service=$1
  local configured
  configured=$(env_value "$(service_var "$service" READY_URL)")
  if [[ -n "$configured" ]]; then
    print "$configured"
    return 0
  fi

  local health_url
  health_url=$(env_value "$(service_var "$service" HEALTH_URL)")
  if [[ -n "$health_url" ]]; then
    print "$health_url"
    return 0
  fi

  local wait_urls
  wait_urls=$(env_value "$(service_var "$service" WAIT_URLS)")
  if [[ -n "$wait_urls" ]]; then
    split_words "$wait_urls" | head -n1
  fi
}

service_wait_seconds() {
  local service=$1
  local configured
  configured=$(env_value "$(service_var "$service" WAIT_SECONDS)")
  if [[ -n "$configured" ]]; then
    print "$configured"
  else
    print "$DEFAULT_WAIT_SECONDS"
  fi
}

service_stability_seconds() {
  local service=$1
  local configured
  configured=$(env_value "$(service_var "$service" STABILITY_SECONDS)")
  if [[ -n "$configured" ]]; then
    print "$configured"
  else
    print "$DEFAULT_STABILITY_SECONDS"
  fi
}

service_requires_pid() {
  local service=$1
  local configured
  configured=$(env_value "$(service_var "$service" REQUIRE_PID)")
  [[ "$configured" == "1" || "$configured" == "true" || "$configured" == "yes" ]]
}

run_optional_command() {
  local command=${1:-}
  if [[ -n "$command" ]]; then
    (cd "$PROJECT_ROOT" && zsh -lc "$command")
  fi
}

ensure_service() {
  local service=$1
  local pid_file log_file command prepare_cmd ready_url wait_urls wait_seconds stability_seconds

  command=$(env_value "$(service_var "$service" CMD)")
  if [[ -z "$command" ]]; then
    print "Missing command for service '$service'" >&2
    exit 1
  fi

  pid_file=$(service_pid_file "$service")
  log_file=$(service_log_file "$service")
  prepare_cmd=$(env_value "$(service_var "$service" PREPARE_CMD)")
  ready_url=$(service_ready_url "$service")
  wait_urls=$(env_value "$(service_var "$service" WAIT_URLS)")
  wait_seconds=$(service_wait_seconds "$service")
  stability_seconds=$(service_stability_seconds "$service")

  if [[ -n "$ready_url" ]] && url_ready "$ready_url"; then
    if ! service_requires_pid "$service" || ensure_pid_file_live "$pid_file"; then
      return 0
    fi
  fi

  run_optional_command "$prepare_cmd"
  start_background_command "$pid_file" "$log_file" "$command"

  if [[ -n "$wait_urls" ]]; then
    local url
    while IFS= read -r url; do
      [[ -n "$url" ]] || continue
      if ! wait_for_url "$url" "$wait_seconds"; then
        print_log_hint "Service '$service' startup" "$log_file"
        return 1
      fi
    done < <(split_words "$wait_urls")
  elif [[ -n "$ready_url" ]]; then
    if ! wait_for_url "$ready_url" "$wait_seconds"; then
      print_log_hint "Service '$service' startup" "$log_file"
      return 1
    fi
  fi

  if service_requires_pid "$service"; then
    if (( stability_seconds > 0 )); then
      sleep "$stability_seconds"
    fi
    if ! ensure_pid_file_live "$pid_file"; then
      print "Service '$service' did not stay running after startup" >&2
      print_log_hint "Service '$service' startup" "$log_file"
      return 1
    fi
  fi
}

stop_service() {
  local service=$1
  local stop_cmd pid_file
  pid_file=$(service_pid_file "$service")
  stop_cmd=$(env_value "$(service_var "$service" STOP_CMD)")
  stop_background_command "$pid_file"
  run_optional_command "$stop_cmd"
}

runtime_status_line() {
  local label=$1
  local pid_file=$2
  local url=$3

  local process_status="stopped"
  if [[ -n "$pid_file" ]] && ensure_pid_file_live "$pid_file"; then
    process_status="running"
  elif [[ -n "$url" ]] && url_ready "$url"; then
    process_status="external"
  fi

  local url_status="n/a"
  if [[ -n "$url" ]]; then
    url_status="down"
    if url_ready "$url"; then
      url_status="ready"
    fi
  fi

  print "$label process=$process_status url=$url_status target=${url:-none}"
}

status_probes() {
  local probe
  while IFS= read -r probe; do
    [[ -n "$probe" ]] || continue
    local label pid_file url
    label=$(env_value "$(probe_var "$probe" LABEL)")
    pid_file=$(env_value "$(probe_var "$probe" PID_FILE)")
    url=$(env_value "$(probe_var "$probe" URL)")
    runtime_status_line "${label:-$probe}" "$pid_file" "$url"
  done < <(split_words "$PROBES_RAW")
}

status_services() {
  local service
  while IFS= read -r service; do
    [[ -n "$service" ]] || continue
    local label pid_file url
    label=$(env_value "$(service_var "$service" LABEL)")
    pid_file=$(service_pid_file "$service")
    url=$(service_ready_url "$service")
    runtime_status_line "${label:-$service}" "$pid_file" "$url"
  done < <(split_words "$SERVICES_RAW")
}

if [[ -z "$SERVICES_RAW" ]]; then
  print "YSTACK_RUNTIME_SERVICES is required" >&2
  exit 1
fi

command=${1:-}

case "$command" in
  ensure)
    while IFS= read -r service; do
      [[ -n "$service" ]] || continue
      ensure_service "$service"
    done < <(split_words "$SERVICES_RAW")
    ;;
  status)
    if [[ -n "$PROBES_RAW" ]]; then
      status_probes
    else
      status_services
    fi
    ;;
  stop)
    while IFS= read -r service; do
      [[ -n "$service" ]] || continue
      stop_service "$service"
    done < <(split_words "$SERVICES_RAW")
    ;;
  restart)
    "$0" stop
    "$0" ensure
    ;;
  *)
    usage
    exit 1
    ;;
esac
