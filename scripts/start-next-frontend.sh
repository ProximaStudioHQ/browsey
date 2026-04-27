#!/bin/bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
PROJECT_ROOT_OVERRIDE=${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-}
CONFIG_FILE_OVERRIDE=${YSTACK_FRONTEND_VERIFY_CONFIG_FILE:-}
NEXT_FRONTEND_CONFIG_OVERRIDE=${YSTACK_NEXT_FRONTEND_CONFIG_FILE:-}
PROJECT_CONFIG_HELPER="$SCRIPT_DIR/project-config.sh"

if [ -f "$PROJECT_CONFIG_HELPER" ]; then
    # shellcheck source=/dev/null
    . "$PROJECT_CONFIG_HELPER"
fi

while [ $# -gt 0 ]; do
    case "$1" in
        --project-root)
            if [ $# -lt 2 ]; then
                echo "--project-root requires a value" >&2
                exit 1
            fi
            PROJECT_ROOT_OVERRIDE=$2
            shift 2
            ;;
        --config-file)
            if [ $# -lt 2 ]; then
                echo "--config-file requires a value" >&2
                exit 1
            fi
            CONFIG_FILE_OVERRIDE=$2
            shift 2
            ;;
        --next-config-file)
            if [ $# -lt 2 ]; then
                echo "--next-config-file requires a value" >&2
                exit 1
            fi
            NEXT_FRONTEND_CONFIG_OVERRIDE=$2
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

if command -v ystack_load_project_env >/dev/null 2>&1 && [ -n "$PROJECT_ROOT_OVERRIDE" ]; then
    ystack_load_project_env "$PROJECT_ROOT_OVERRIDE" "$CONFIG_FILE_OVERRIDE"
    ystack_load_next_frontend_env "$PROJECT_ROOT_OVERRIDE" "$NEXT_FRONTEND_CONFIG_OVERRIDE"
fi

PROJECT_ROOT="${YSTACK_NEXT_FRONTEND_PROJECT_ROOT:-$PWD}"
FRONTEND_DIR="${YSTACK_NEXT_FRONTEND_DIR:-frontend}"
DEFAULT_PORT="${YSTACK_NEXT_FRONTEND_PORT:-${YSTACK_VERIFY_FRONTEND_PORT:-43110}}"
PROJECT_LABEL="${YSTACK_NEXT_FRONTEND_LABEL:-FRONTEND}"
HOST_VERIFY_URL="${YSTACK_NEXT_FRONTEND_HOST_VERIFY_URL:-http://localhost:4101}"
TUNNEL_SCRIPT="${YSTACK_NEXT_FRONTEND_TUNNEL_SCRIPT:-}"
TUNNEL_ENV_FILE="${YSTACK_NEXT_FRONTEND_TUNNEL_ENV_FILE:-}"
TUNNEL_NAME="${YSTACK_NEXT_FRONTEND_TUNNEL_NAME:-}"
NEXT_BIN_PATH="${YSTACK_NEXT_FRONTEND_NEXT_BIN_PATH:-node_modules/next/dist/bin/next}"
DEV_COMMAND="${YSTACK_NEXT_FRONTEND_DEV_COMMAND:-node $NEXT_BIN_PATH dev --hostname 0.0.0.0 --port $DEFAULT_PORT}"
INSTALL_CHECK_COMMAND="${YSTACK_NEXT_FRONTEND_INSTALL_CHECK_COMMAND:-npm ls --depth=0 >/dev/null 2>&1}"
INSTALL_COMMAND="${YSTACK_NEXT_FRONTEND_INSTALL_COMMAND:-npm install}"
CLEAN_COMMAND="${YSTACK_NEXT_FRONTEND_CLEAN_COMMAND:-}"
CLEAN_BEFORE_START="${YSTACK_NEXT_FRONTEND_CLEAN_BEFORE_START:-1}"
EXTRA_PORTS_RAW="${YSTACK_NEXT_FRONTEND_EXTRA_PORTS:-}"

CYAN='\033[0;36m'
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
NC='\033[0m'
TUNNEL_STARTED=0

print_status() {
    echo -e "${CYAN}[${PROJECT_LABEL}]${NC} $1"
}

print_success() {
    echo -e "${GREEN}[${PROJECT_LABEL}]${NC} $1"
}

print_error() {
    echo -e "${RED}[${PROJECT_LABEL}]${NC} $1"
}

print_warning() {
    echo -e "${YELLOW}[${PROJECT_LABEL}]${NC} $1"
}

start_browser_tunnel() {
    if [ -n "$TUNNEL_NAME" ] && [ -x "$SCRIPT_DIR/project-tunnel.sh" ]; then
        print_status "Starting browser tunnel for host verification..."
        "$SCRIPT_DIR/project-tunnel.sh" --project-root "$PROJECT_ROOT" --name "$TUNNEL_NAME" start "http://127.0.0.1:$DEFAULT_PORT"
        TUNNEL_STARTED=1
        return
    fi

    if [ -z "$TUNNEL_SCRIPT" ] || [ ! -f "$PROJECT_ROOT/$TUNNEL_SCRIPT" ]; then
        print_warning "Browser tunnel script not found; continuing without host bridge"
        return
    fi

    if [ -n "$TUNNEL_ENV_FILE" ] && [ ! -f "$PROJECT_ROOT/$TUNNEL_ENV_FILE" ]; then
        print_warning "Browser manager local env missing; tunnel start skipped"
        return
    fi

    print_status "Starting browser tunnel for host verification..."
    (cd "$PROJECT_ROOT" && "./$TUNNEL_SCRIPT" start "http://127.0.0.1:$DEFAULT_PORT")
    TUNNEL_STARTED=1
}

stop_browser_tunnel() {
    if [ "$TUNNEL_STARTED" -eq 1 ] && [ -n "$TUNNEL_NAME" ] && [ -x "$SCRIPT_DIR/project-tunnel.sh" ]; then
        "$SCRIPT_DIR/project-tunnel.sh" --project-root "$PROJECT_ROOT" --name "$TUNNEL_NAME" stop >/dev/null 2>&1 || true
        return
    fi

    if [ "$TUNNEL_STARTED" -eq 1 ] && [ -n "$TUNNEL_SCRIPT" ] && [ -f "$PROJECT_ROOT/$TUNNEL_SCRIPT" ]; then
        (cd "$PROJECT_ROOT" && "./$TUNNEL_SCRIPT" stop >/dev/null 2>&1) || true
    fi
}

listener_pids() {
    local port=$1
    local pids=""

    pids=$(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)
    if [ -n "$pids" ]; then
        printf '%s\n' "$pids" | awk 'NF' | sort -u
        return 0
    fi

    if command -v ss >/dev/null 2>&1; then
        pids=$(
            ss -ltnp 2>/dev/null \
                | awk -v port=":$port" '$4 ~ port"$" { print }' \
                | grep -oE 'pid=[0-9]+' \
                | cut -d= -f2 \
                | sort -u \
                || true
        )
        if [ -n "$pids" ]; then
            printf '%s\n' "$pids"
        fi
    fi
}

signal_process_groups() {
    local signal=$1
    shift

    local pid
    for pid in "$@"; do
        [ -n "$pid" ] || continue
        local pgid=""
        pgid=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)
        if [ -n "$pgid" ]; then
            pkill "-$signal" -g "$pgid" >/dev/null 2>&1 || true
        fi
    done
}

wait_for_port_clear() {
    local port=$1
    local timeout_seconds=${2:-10}
    local deadline=$((SECONDS + timeout_seconds))

    while [ "$SECONDS" -lt "$deadline" ]; do
        local pids
        pids=$(listener_pids "$port")
        if [ -z "$pids" ]; then
            return 0
        fi
        sleep 1
    done

    return 1
}

matching_next_dev_pids() {
    ps -eo pid=,command= | awk -v frontend="$PROJECT_ROOT/$FRONTEND_DIR/node_modules/.bin/next" -v port="$DEFAULT_PORT" '
        index($0, frontend) && index($0, "next dev") && index($0, "--port " port) { print $1 }
    '
}

terminate_existing_frontend_processes() {
    local pids
    pids=$(matching_next_dev_pids)

    if [ -z "$pids" ]; then
        return 0
    fi

    print_warning "Found existing frontend dev process groups: $pids"
    signal_process_groups TERM $pids
    echo "$pids" | xargs -r kill -TERM 2>/dev/null || true
    sleep 2

    local remaining_pids
    remaining_pids=$(matching_next_dev_pids)
    if [ -n "$remaining_pids" ]; then
        print_warning "Force killing remaining frontend dev process groups..."
        signal_process_groups KILL $remaining_pids
        echo "$remaining_pids" | xargs -r kill -KILL 2>/dev/null || true
        sleep 1
    fi
}

kill_port() {
    local port=$1
    print_status "Checking for processes on port $port..."

    local pids
    pids=$(listener_pids "$port")

    if [ -n "$pids" ]; then
        print_warning "Found processes using port $port: $pids"
        print_status "Terminating processes..."
        signal_process_groups TERM $pids
        echo "$pids" | xargs -r kill -TERM 2>/dev/null || true
        sleep 2

        local remaining_pids
        remaining_pids=$(listener_pids "$port")
        if [ -n "$remaining_pids" ]; then
            print_warning "Force killing remaining processes..."
            signal_process_groups KILL $remaining_pids
            echo "$remaining_pids" | xargs -r kill -KILL 2>/dev/null || true
        fi

        if ! wait_for_port_clear "$port" 10; then
            print_error "Port $port is still occupied after process cleanup"
            exit 1
        fi

        print_success "Port $port cleared"
    else
        print_success "Port $port is available"
    fi
}

check_directory() {
    if [ ! -d "$PROJECT_ROOT/$FRONTEND_DIR" ]; then
        print_error "Frontend directory '$FRONTEND_DIR' not found under $PROJECT_ROOT"
        exit 1
    fi
}

check_dependencies() {
    local install_healthy=0

    if [ ! -d "$PROJECT_ROOT/$FRONTEND_DIR/node_modules" ]; then
        print_warning "Node modules not found. Installing dependencies..."
        (cd "$PROJECT_ROOT/$FRONTEND_DIR" && bash -lc "$INSTALL_COMMAND")
        print_success "Dependencies installed"
        return
    fi

    if (cd "$PROJECT_ROOT/$FRONTEND_DIR" && bash -lc "$INSTALL_CHECK_COMMAND"); then
        install_healthy=1
    fi

    if [ "$install_healthy" -eq 1 ] && [ ! -f "$PROJECT_ROOT/$FRONTEND_DIR/$NEXT_BIN_PATH" ]; then
        print_warning "Next.js runtime binary is missing. Refreshing install..."
        install_healthy=0
    fi

    if [ "$install_healthy" -eq 0 ]; then
        print_warning "Frontend dependencies are out of sync. Refreshing install..."
        (cd "$PROJECT_ROOT/$FRONTEND_DIR" && bash -lc "$INSTALL_COMMAND")
        print_success "Dependencies refreshed"
    fi
}

clean_frontend_cache() {
    if [ "$CLEAN_BEFORE_START" != "1" ] || [ -z "$CLEAN_COMMAND" ]; then
        return
    fi

    print_status "Cleaning frontend dev cache before verification start..."
    (cd "$PROJECT_ROOT/$FRONTEND_DIR" && bash -lc "$CLEAN_COMMAND")
}

assert_port_available() {
    local port=$1
    local pids
    pids=$(listener_pids "$port")
    if [ -n "$pids" ]; then
        print_error "Port $port is still occupied after cleanup: $pids"
        exit 1
    fi
}

assert_dev_command_uses_verification_port() {
    if [ "${YSTACK_NEXT_FRONTEND_ALLOW_CUSTOM_PORT_COMMAND:-0}" = "1" ]; then
        return
    fi

    case "$DEV_COMMAND" in
        *"--port $DEFAULT_PORT"*|*"--port=$DEFAULT_PORT"*)
            return
            ;;
    esac

    print_error "Verification frontend command must bind dedicated port $DEFAULT_PORT."
    print_error "Refusing to run command that may fall back to another localhost port: $DEV_COMMAND"
    print_error "Fix YSTACK_NEXT_FRONTEND_DEV_COMMAND or set YSTACK_NEXT_FRONTEND_ALLOW_CUSTOM_PORT_COMMAND=1 intentionally."
    exit 1
}

main() {
    print_status "Starting Next.js frontend development server..."

    check_directory
    assert_dev_command_uses_verification_port
    terminate_existing_frontend_processes

    kill_port "$DEFAULT_PORT"

    local extra_port
    for extra_port in $EXTRA_PORTS_RAW; do
        [ -n "$extra_port" ] || continue
        kill_port "$extra_port"
    done

    assert_port_available "$DEFAULT_PORT"
    check_dependencies
    clean_frontend_cache
    start_browser_tunnel

    cd "$PROJECT_ROOT/$FRONTEND_DIR"

    print_status "Starting Next.js development server..."
    print_status "Frontend will be available at: http://localhost:$DEFAULT_PORT"
    if [ -n "$HOST_VERIFY_URL" ]; then
        print_status "Host verification URL should resolve through: $HOST_VERIFY_URL"
    fi
    print_status "Press Ctrl+C to stop the server"

    bash -lc "$DEV_COMMAND"
}

trap 'print_warning "Shutting down development server..."; stop_browser_tunnel; exit 0' INT TERM EXIT

main "$@"
