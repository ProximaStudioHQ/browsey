#!/bin/zsh
set -euo pipefail
unsetopt xtrace verbose 2>/dev/null || true
setopt typesetsilent 2>/dev/null || true

SCRIPT_DIR=${0:A:h}
PROJECT_ROOT_OVERRIDE=${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-}
CONFIG_FILE_OVERRIDE=${YSTACK_FRONTEND_VERIFY_CONFIG_FILE:-}
NEXT_FRONTEND_CONFIG_OVERRIDE=${YSTACK_NEXT_FRONTEND_CONFIG_FILE:-}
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
    --next-config-file)
      if [[ $# -lt 2 ]]; then
        print "--next-config-file requires a value" >&2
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

if typeset -f ystack_load_project_env >/dev/null 2>&1 && [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
  ystack_load_project_env "$PROJECT_ROOT_OVERRIDE" "$CONFIG_FILE_OVERRIDE"
  ystack_load_next_frontend_env "$PROJECT_ROOT_OVERRIDE" "$NEXT_FRONTEND_CONFIG_OVERRIDE"
fi

PROJECT_ROOT=${YSTACK_NEXT_FRONTEND_PROJECT_ROOT:-$PWD}
FRONTEND_DIR=${YSTACK_NEXT_FRONTEND_DIR:-frontend}
INSTALL_LOG_FILE=${YSTACK_NEXT_FRONTEND_INSTALL_LOG_FILE:-$PROJECT_ROOT/.ystack/verification/frontend-install.log}
INSTALL_CHECK_COMMAND=${YSTACK_NEXT_FRONTEND_INSTALL_CHECK_COMMAND:-npm ls --depth=0 >/dev/null 2>&1}
INSTALL_COMMAND=${YSTACK_NEXT_FRONTEND_INSTALL_COMMAND:-npm install}
CLEAN_COMMAND=${YSTACK_NEXT_FRONTEND_CLEAN_COMMAND:-rm -rf .next}
NEXT_BIN_PATH=${YSTACK_NEXT_FRONTEND_NEXT_BIN_PATH:-node_modules/next/dist/bin/next}

if [[ ! -d "$PROJECT_ROOT/$FRONTEND_DIR" ]]; then
  print "Frontend directory not found: $PROJECT_ROOT/$FRONTEND_DIR" >&2
  exit 1
fi

if (cd "$PROJECT_ROOT/$FRONTEND_DIR" && zsh -lc "$INSTALL_CHECK_COMMAND") && [[ -f "$PROJECT_ROOT/$FRONTEND_DIR/$NEXT_BIN_PATH" ]]; then
  exit 0
fi

mkdir -p "${INSTALL_LOG_FILE:h}"
: > "$INSTALL_LOG_FILE"
if ! (
  cd "$PROJECT_ROOT/$FRONTEND_DIR" &&
  zsh -lc "$INSTALL_COMMAND" >>"$INSTALL_LOG_FILE" 2>&1 &&
  zsh -lc "$CLEAN_COMMAND" >>"$INSTALL_LOG_FILE" 2>&1
); then
  print "Frontend dependency sync failed. Check $INSTALL_LOG_FILE" >&2
  exit 1
fi
