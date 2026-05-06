#!/bin/sh

browsey_source_env_file() {
  file_path=$1
  if [ -z "$file_path" ] || [ ! -f "$file_path" ]; then
    return 0
  fi

  set -a
  . "$file_path"
  set +a
}

browsey_export_default() {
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

browsey_machine_root() {
  printf '%s\n' "${BROWSEY_MACHINE_ROOT:-$HOME/.browsey}"
}

browsey_project_id() {
  project_root=$1
  if [ -n "${PROJECT_ID:-}" ]; then
    printf '%s\n' "$PROJECT_ID"
  elif [ -n "${BROWSEY_PROJECT_ID:-}" ]; then
    printf '%s\n' "$BROWSEY_PROJECT_ID"
  else
    basename "$project_root"
  fi
}

browsey_apply_project_conventions() {
  project_root=$1
  project_id=$(browsey_project_id "$project_root")
  machine_root=$(browsey_machine_root)
  machine_project_dir=$machine_root/projects/$project_id
  state_dir=${BROWSEY_RUNTIME_STATE_DIR:-$machine_project_dir/runtime}

  export PROJECT_ID="$project_id"
  export BROWSEY_PROJECT_ID="$project_id"
  export BROWSEY_MACHINE_ROOT="$machine_root"
  export BROWSEY_MACHINE_ROOT="$machine_root"
  export BROWSEY_PROJECT_MACHINE_DIR="$machine_project_dir"
  export BROWSEY_MACHINE_PROJECT_DIR="$machine_project_dir"

  browsey_export_default BROWSEY_BROWSER_LOCAL_ENV_FILE "$machine_root/browser-manager.local.env"
  browsey_export_default BROWSEY_BROWSER_DEFAULT_PROJECT "${BROWSEY_BROWSER_PROJECT:-$project_id}"
  browsey_export_default BROWSEY_BROWSER_DEFAULT_SESSION_ID "${BROWSEY_BROWSER_SESSION_ID:-$project_id}"
  browsey_export_default BROWSEY_AGENT_BROWSER_PROJECT "${BROWSEY_BROWSER_DEFAULT_PROJECT:-$project_id}"
  browsey_export_default BROWSEY_AGENT_BROWSER_SESSION_NAME "${BROWSEY_BROWSER_DEFAULT_SESSION_ID:-$project_id}"
  browsey_export_default BROWSEY_LOCK_NAME "${BROWSEY_BROWSER_DEFAULT_SESSION_ID:-$project_id}"
  browsey_export_default BROWSEY_BROWSER_SESSION_MODE local
  browsey_export_default BROWSEY_BROWSER_ALLOW_HOST_MANAGER 0
  browsey_export_default BROWSEY_BROWSER_HEADLESS true

  if [ -n "${DEFAULT_URL:-}" ]; then
    browsey_export_default BROWSEY_DEFAULT_URL "$DEFAULT_URL"
  fi

  if [ -n "${AUTH_PROVIDER:-}" ]; then
    browsey_export_default BROWSEY_AUTH_PROVIDER "$AUTH_PROVIDER"
    browsey_export_default BROWSEY_AUTH_ENV_FILE "$machine_project_dir/$AUTH_PROVIDER.local.env"
  fi

  if [ -n "${SIGNED_IN_READY_SELECTOR:-}" ]; then
    browsey_export_default BROWSEY_AUTH_SIGNED_IN_SELECTOR "$SIGNED_IN_READY_SELECTOR"
  fi

  browsey_export_default BROWSEY_RUNTIME_PROJECT_ROOT "$project_root"
  browsey_export_default BROWSEY_RUNTIME_STATE_DIR "$state_dir"

  frontend_port=${FRONTEND_PORT:-${BROWSEY_FRONTEND_PORT:-43110}}
  backend_port=${BACKEND_PORT:-8000}
  frontend_ready_url=${FRONTEND_READY_URL:-http://127.0.0.1:$frontend_port}
  backend_ready_url=${BACKEND_READY_URL:-http://127.0.0.1:$backend_port/api/health}

  if [ -n "${FRONTEND_COMMAND:-}" ] || [ -n "${BACKEND_COMMAND:-}" ]; then
    services=""
    if [ -n "${BACKEND_COMMAND:-}" ]; then
      services="$services backend"
      browsey_export_default BROWSEY_RUNTIME_backend_CMD "$BACKEND_COMMAND"
      browsey_export_default BROWSEY_RUNTIME_backend_READY_URL "$backend_ready_url"
      browsey_export_default BROWSEY_RUNTIME_backend_REQUIRE_PID true
      browsey_export_default BROWSEY_RUNTIME_backend_PID_FILE "$state_dir/backend.pid"
      browsey_export_default BROWSEY_RUNTIME_backend_LOG_FILE "$state_dir/backend.log"
    fi
    if [ -n "${FRONTEND_COMMAND:-}" ]; then
      services="$services frontend"
      browsey_export_default BROWSEY_RUNTIME_frontend_CMD "$FRONTEND_COMMAND"
      browsey_export_default BROWSEY_RUNTIME_frontend_READY_URL "$frontend_ready_url"
      browsey_export_default BROWSEY_RUNTIME_frontend_WAIT_URLS "$frontend_ready_url"
      browsey_export_default BROWSEY_RUNTIME_frontend_REQUIRE_PID true
      browsey_export_default BROWSEY_RUNTIME_frontend_PID_FILE "$state_dir/frontend.pid"
      browsey_export_default BROWSEY_RUNTIME_frontend_LOG_FILE "$state_dir/frontend.log"
      browsey_export_default BROWSEY_RUNTIME_PROBE_frontend_local_URL "$frontend_ready_url"
      browsey_export_default BROWSEY_BROWSER_LOCAL_APP_URL "$frontend_ready_url"
    fi
    browsey_export_default BROWSEY_RUNTIME_SERVICES "${services# }"
  fi

  if [ -f "$machine_root/browser-manager.local.env" ]; then
    browsey_source_env_file "$machine_root/browser-manager.local.env"
  fi
}

browsey_load_project_env() {
  project_root=${1:-${BROWSEY_PROJECT_ROOT:-$PWD}}
  config_file=${2:-${BROWSEY_CONFIG_FILE:-}}

  if [ -z "$project_root" ]; then
    return 0
  fi

  if [ ! -d "$project_root" ]; then
    echo "Project root not found: $project_root" >&2
    return 1
  fi

  project_root=$(cd "$project_root" && pwd)
  export BROWSEY_PROJECT_ROOT="$project_root"

  if [ -z "$config_file" ]; then
    config_file=$project_root/.browsey/frontend.config
    if [ ! -f "$config_file" ]; then
      config_file=$project_root/.browsey/browsey.env
    fi
  fi

  if [ -f "$config_file" ]; then
    export BROWSEY_CONFIG_FILE="$config_file"
    browsey_source_env_file "$config_file"
  elif [ -n "${2:-}" ]; then
    echo "Project verification config not found: $config_file" >&2
    return 1
  fi

  backend_config=$project_root/.browsey/backend.config
  if [ -f "$backend_config" ]; then
    browsey_source_env_file "$backend_config"
  fi

  browsey_apply_project_conventions "$project_root"
}

browsey_load_next_frontend_env() {
  project_root=${1:-${BROWSEY_PROJECT_ROOT:-$PWD}}
  config_file=${2:-${BROWSEY_NEXT_FRONTEND_CONFIG_FILE:-}}

  if [ -z "$project_root" ]; then
    return 0
  fi

  if [ ! -d "$project_root" ]; then
    echo "Project root not found: $project_root" >&2
    return 1
  fi

  project_root=$(cd "$project_root" && pwd)
  export BROWSEY_PROJECT_ROOT="$project_root"

  if [ -z "$config_file" ]; then
    config_file=$project_root/.browsey/next-frontend.config
    if [ ! -f "$config_file" ]; then
      config_file=$project_root/.browsey/next-frontend.env
    fi
  fi

  if [ -f "$config_file" ]; then
    export BROWSEY_NEXT_FRONTEND_CONFIG_FILE="$config_file"
    browsey_source_env_file "$config_file"
  elif [ -n "${2:-}" ]; then
    echo "Next frontend config not found: $config_file" >&2
    return 1
  fi
}
