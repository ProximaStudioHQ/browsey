#!/bin/sh

ystack_source_env_file() {
  file_path=$1
  if [ -z "$file_path" ] || [ ! -f "$file_path" ]; then
    return 0
  fi

  set -a
  . "$file_path"
  set +a
}

ystack_export_default() {
  key=$1
  value=$2
  if [ -z "$key" ] || [ -z "$value" ]; then
    return 0
  fi

  eval "current=\${$key:-}"
  if [ -z "$current" ]; then
    export "$key=$value"
  fi
}

ystack_machine_root() {
  printf '%s\n' "${YSTACK_VERIFY_MACHINE_ROOT:-$HOME/.ystack/verification}"
}

ystack_project_id() {
  project_root=$1
  if [ -n "${PROJECT_ID:-}" ]; then
    printf '%s\n' "$PROJECT_ID"
  elif [ -n "${YSTACK_PROJECT_ID:-}" ]; then
    printf '%s\n' "$YSTACK_PROJECT_ID"
  else
    basename "$project_root"
  fi
}

ystack_apply_project_conventions() {
  project_root=$1
  project_id=$(ystack_project_id "$project_root")
  machine_root=$(ystack_machine_root)
  machine_project_dir=$machine_root/projects/$project_id
  state_dir=${YSTACK_RUNTIME_STATE_DIR:-$machine_project_dir/runtime}

  export PROJECT_ID="$project_id"
  export YSTACK_PROJECT_ID="$project_id"
  export YSTACK_VERIFY_MACHINE_ROOT="$machine_root"
  export YSTACK_FRONTEND_VERIFY_MACHINE_ROOT="$machine_root"
  export YSTACK_PROJECT_MACHINE_DIR="$machine_project_dir"
  export YSTACK_FRONTEND_VERIFY_MACHINE_PROJECT_DIR="$machine_project_dir"

  ystack_export_default YSTACK_BROWSER_LOCAL_ENV_FILE "$machine_root/browser-manager.local.env"
  ystack_export_default YSTACK_BROWSER_DEFAULT_PROJECT "${YSTACK_BROWSER_PROJECT:-$project_id}"
  ystack_export_default YSTACK_BROWSER_DEFAULT_SESSION_ID "${YSTACK_BROWSER_SESSION_ID:-$project_id}"
  ystack_export_default YSTACK_VERIFY_AGENT_BROWSER_PROJECT "${YSTACK_BROWSER_DEFAULT_PROJECT:-$project_id}"
  ystack_export_default YSTACK_VERIFY_AGENT_BROWSER_SESSION_NAME "${YSTACK_BROWSER_DEFAULT_SESSION_ID:-$project_id}"
  ystack_export_default YSTACK_VERIFY_LOCK_NAME "${YSTACK_BROWSER_DEFAULT_SESSION_ID:-$project_id}"
  ystack_export_default YSTACK_BROWSER_SESSION_MODE local
  ystack_export_default YSTACK_BROWSER_ALLOW_HOST_MANAGER 0
  ystack_export_default YSTACK_BROWSER_HEADLESS true

  if [ -n "${DEFAULT_URL:-}" ]; then
    ystack_export_default YSTACK_VERIFY_DEFAULT_URL "$DEFAULT_URL"
  fi

  if [ -n "${AUTH_PROVIDER:-}" ]; then
    ystack_export_default YSTACK_VERIFY_AUTH_PROVIDER "$AUTH_PROVIDER"
    ystack_export_default YSTACK_VERIFY_AUTH_ENV_FILE "$machine_project_dir/$AUTH_PROVIDER.local.env"
  fi

  if [ -n "${SIGNED_IN_READY_SELECTOR:-}" ]; then
    ystack_export_default YSTACK_VERIFY_AUTH_SIGNED_IN_SELECTOR "$SIGNED_IN_READY_SELECTOR"
  fi

  ystack_export_default YSTACK_RUNTIME_PROJECT_ROOT "$project_root"
  ystack_export_default YSTACK_RUNTIME_STATE_DIR "$state_dir"

  frontend_port=${FRONTEND_PORT:-${YSTACK_VERIFY_FRONTEND_PORT:-43110}}
  backend_port=${BACKEND_PORT:-8000}
  frontend_ready_url=${FRONTEND_READY_URL:-http://127.0.0.1:$frontend_port}
  backend_ready_url=${BACKEND_READY_URL:-http://127.0.0.1:$backend_port/api/health}

  if [ -n "${FRONTEND_COMMAND:-}" ] || [ -n "${BACKEND_COMMAND:-}" ]; then
    services=""
    if [ -n "${BACKEND_COMMAND:-}" ]; then
      services="$services backend"
      ystack_export_default YSTACK_RUNTIME_backend_CMD "$BACKEND_COMMAND"
      ystack_export_default YSTACK_RUNTIME_backend_READY_URL "$backend_ready_url"
      ystack_export_default YSTACK_RUNTIME_backend_REQUIRE_PID true
      ystack_export_default YSTACK_RUNTIME_backend_PID_FILE "$state_dir/backend.pid"
      ystack_export_default YSTACK_RUNTIME_backend_LOG_FILE "$state_dir/backend.log"
    fi
    if [ -n "${FRONTEND_COMMAND:-}" ]; then
      services="$services frontend"
      ystack_export_default YSTACK_RUNTIME_frontend_CMD "$FRONTEND_COMMAND"
      ystack_export_default YSTACK_RUNTIME_frontend_READY_URL "$frontend_ready_url"
      ystack_export_default YSTACK_RUNTIME_frontend_WAIT_URLS "$frontend_ready_url"
      ystack_export_default YSTACK_RUNTIME_frontend_REQUIRE_PID true
      ystack_export_default YSTACK_RUNTIME_frontend_PID_FILE "$state_dir/frontend.pid"
      ystack_export_default YSTACK_RUNTIME_frontend_LOG_FILE "$state_dir/frontend.log"
      ystack_export_default YSTACK_RUNTIME_PROBE_frontend_local_URL "$frontend_ready_url"
      ystack_export_default YSTACK_BROWSER_LOCAL_APP_URL "$frontend_ready_url"
    fi
    ystack_export_default YSTACK_RUNTIME_SERVICES "${services# }"
  fi

  if [ -f "$machine_root/browser-manager.local.env" ]; then
    ystack_source_env_file "$machine_root/browser-manager.local.env"
  fi
}

ystack_load_project_env() {
  project_root=${1:-${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-$PWD}}
  config_file=${2:-${YSTACK_FRONTEND_VERIFY_CONFIG_FILE:-}}

  if [ -z "$project_root" ]; then
    return 0
  fi

  if [ ! -d "$project_root" ]; then
    echo "Project root not found: $project_root" >&2
    return 1
  fi

  project_root=$(cd "$project_root" && pwd)
  export YSTACK_FRONTEND_VERIFY_PROJECT_ROOT="$project_root"

  if [ -z "$config_file" ]; then
    config_file=$project_root/.ystack/verification/frontend.config
    if [ ! -f "$config_file" ]; then
      config_file=$project_root/.ystack/verification/frontend-verification.env
    fi
  fi

  if [ -f "$config_file" ]; then
    export YSTACK_FRONTEND_VERIFY_CONFIG_FILE="$config_file"
    ystack_source_env_file "$config_file"
  elif [ -n "${2:-}" ]; then
    echo "Project verification config not found: $config_file" >&2
    return 1
  fi

  backend_config=$project_root/.ystack/verification/backend.config
  if [ -f "$backend_config" ]; then
    ystack_source_env_file "$backend_config"
  fi

  ystack_apply_project_conventions "$project_root"
}

ystack_load_next_frontend_env() {
  project_root=${1:-${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-$PWD}}
  config_file=${2:-${YSTACK_NEXT_FRONTEND_CONFIG_FILE:-}}

  if [ -z "$project_root" ]; then
    return 0
  fi

  if [ ! -d "$project_root" ]; then
    echo "Project root not found: $project_root" >&2
    return 1
  fi

  project_root=$(cd "$project_root" && pwd)
  export YSTACK_FRONTEND_VERIFY_PROJECT_ROOT="$project_root"

  if [ -z "$config_file" ]; then
    config_file=$project_root/.ystack/verification/next-frontend.config
    if [ ! -f "$config_file" ]; then
      config_file=$project_root/.ystack/verification/next-frontend.env
    fi
  fi

  if [ -f "$config_file" ]; then
    export YSTACK_NEXT_FRONTEND_CONFIG_FILE="$config_file"
    ystack_source_env_file "$config_file"
  elif [ -n "${2:-}" ]; then
    echo "Next frontend config not found: $config_file" >&2
    return 1
  fi
}
