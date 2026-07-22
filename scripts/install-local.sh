#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEFAULT_BIN_DIR="$HOME/.local/bin"
INSTALL_ROOT="$ROOT"
if [ "${CLAUDE_SANDBOX:-0}" = "1" ] || [ -d "$HOME/.claude" ]; then
  DEFAULT_BIN_DIR="$HOME/.claude/tools/bin"
  INSTALL_ROOT="$HOME/.claude/tools/browsey"
fi
BIN_DIR=${BROWSEY_BIN_DIR:-"$DEFAULT_BIN_DIR"}

mkdir -p "$BIN_DIR"

INSTALL_COMMITTED=0
PACKAGE_ACTIVATED=0
PACKAGE_HAD_PREVIOUS=0
PREVIOUS_ROOT=""
STAGE_ROOT=""
BIN_REPLACED=0
BIN_HAD_PREVIOUS=0
BIN_PREVIOUS=""
SKILL_DESTINATIONS=()
SKILL_PREVIOUS=()
SKILL_HAD_PREVIOUS=()
SKILL_COUNT=0
LEGACY_MIGRATION_COMPLETE=0

rollback_install() {
  rollback_failed=0

  for ((index=SKILL_COUNT - 1; index >= 0; index--)); do
    destination=${SKILL_DESTINATIONS[$index]}
    previous=${SKILL_PREVIOUS[$index]}
    had_previous=${SKILL_HAD_PREVIOUS[$index]}
    rm -rf -- "$destination" || rollback_failed=1
    if [ "$had_previous" = "1" ]; then
      mv "$previous" "$destination" || rollback_failed=1
    fi
  done

  if [ "$BIN_REPLACED" = "1" ]; then
    rm -f -- "$BIN_DIR/browsey" || rollback_failed=1
    if [ "$BIN_HAD_PREVIOUS" = "1" ]; then
      mv "$BIN_PREVIOUS" "$BIN_DIR/browsey" || rollback_failed=1
    fi
  fi

  if [ "$PACKAGE_ACTIVATED" = "1" ]; then
    rm -rf -- "$INSTALL_ROOT" || rollback_failed=1
    if [ "$PACKAGE_HAD_PREVIOUS" = "1" ]; then
      mv "$PREVIOUS_ROOT" "$INSTALL_ROOT" || rollback_failed=1
    fi
  fi

  if [ -n "$STAGE_ROOT" ] && [ -d "$STAGE_ROOT" ]; then
    rm -rf -- "$STAGE_ROOT" || rollback_failed=1
  fi
  if [ "$rollback_failed" = "1" ]; then
    echo "browsey install: rollback was incomplete" >&2
  fi
}

rollback_on_exit() {
  status=$?
  trap - EXIT
  if [ "$INSTALL_COMMITTED" != "1" ]; then
    rollback_install
  fi
  exit "$status"
}
trap rollback_on_exit EXIT

discard_backups() {
  if [ "$PACKAGE_HAD_PREVIOUS" = "1" ]; then
    rm -rf -- "$PREVIOUS_ROOT" || true
  fi
  if [ "$BIN_HAD_PREVIOUS" = "1" ]; then
    rm -rf -- "$BIN_PREVIOUS" || true
  fi
  for ((index=0; index < SKILL_COUNT; index++)); do
    if [ "${SKILL_HAD_PREVIOUS[$index]}" = "1" ]; then
      rm -rf -- "${SKILL_PREVIOUS[$index]}" || true
    fi
  done
  if [ -n "$STAGE_ROOT" ] && [ -d "$STAGE_ROOT" ]; then
    rm -rf -- "$STAGE_ROOT" || true
  fi
}

if [ "$INSTALL_ROOT" != "$ROOT" ]; then
  INSTALL_PARENT=$(dirname "$INSTALL_ROOT")
  mkdir -p "$INSTALL_PARENT"
  STAGE_ROOT=$(mktemp -d "$INSTALL_PARENT/.browsey-install.XXXXXX")

  PACKAGE_ARCHIVE=$(npm pack "$ROOT" --pack-destination "$STAGE_ROOT" --silent)
  tar -xzf "$STAGE_ROOT/$PACKAGE_ARCHIVE" -C "$STAGE_ROOT"

  if ! npm --prefix "$STAGE_ROOT/package" install --omit=dev; then
    echo "browsey install: dependency installation failed; keeping the current installation" >&2
    exit 1
  fi
  if [ ! -d "$STAGE_ROOT/package/node_modules/playwright-core" ] ||
     [ ! -x "$STAGE_ROOT/package/node_modules/.bin/agent-browser" ]; then
    echo "browsey install: staged installation is incomplete; keeping the current installation" >&2
    exit 1
  fi
  if ! "$STAGE_ROOT/package/bin/browsey" --version >/dev/null; then
    echo "browsey install: staged executable failed validation; keeping the current installation" >&2
    exit 1
  fi
  BROWSEY_RUNTIME_HOME=${BROWSEY_HOME:-"$HOME/.browsey"}
  if ! node "$STAGE_ROOT/package/scripts/migrate-legacy-runtime.mjs" \
    --browsey-home "$BROWSEY_RUNTIME_HOME" \
    --installed-root "$INSTALL_ROOT" >/dev/null; then
    echo "browsey install: legacy runtime migration failed; keeping the current installation" >&2
    exit 1
  fi
  LEGACY_MIGRATION_COMPLETE=1

  PREVIOUS_ROOT=$(mktemp -d "$INSTALL_PARENT/.browsey-previous.XXXXXX")
  rmdir "$PREVIOUS_ROOT"
  if [ -e "$INSTALL_ROOT" ] || [ -L "$INSTALL_ROOT" ]; then
    if ! mv "$INSTALL_ROOT" "$PREVIOUS_ROOT"; then
      echo "browsey install: could not preserve the current installation" >&2
      exit 1
    fi
    PACKAGE_HAD_PREVIOUS=1
  fi
  if ! mv "$STAGE_ROOT/package" "$INSTALL_ROOT"; then
    if [ "$PACKAGE_HAD_PREVIOUS" = "1" ]; then
      mv "$PREVIOUS_ROOT" "$INSTALL_ROOT"
      PACKAGE_HAD_PREVIOUS=0
    fi
    exit 1
  fi
  PACKAGE_ACTIVATED=1
fi

if [ ! -d "$INSTALL_ROOT/node_modules/playwright-core" ] ||
   [ ! -x "$INSTALL_ROOT/node_modules/.bin/agent-browser" ]; then
  npm --prefix "$INSTALL_ROOT" install --omit=dev
fi

if [ "$LEGACY_MIGRATION_COMPLETE" = "0" ]; then
  BROWSEY_RUNTIME_HOME=${BROWSEY_HOME:-"$HOME/.browsey"}
  if ! node "$ROOT/scripts/migrate-legacy-runtime.mjs" \
    --browsey-home "$BROWSEY_RUNTIME_HOME" \
    --installed-root "$ROOT" \
    --allow-legacy-version-mismatch >/dev/null; then
    echo "browsey install: legacy runtime migration failed; keeping the current installation" >&2
    exit 1
  fi
fi

install_bin_link() {
  BIN_PREVIOUS=$(mktemp "$BIN_DIR/.browsey-bin-previous.XXXXXX")
  rm -f -- "$BIN_PREVIOUS"
  if [ -e "$BIN_DIR/browsey" ] || [ -L "$BIN_DIR/browsey" ]; then
    if ! mv "$BIN_DIR/browsey" "$BIN_PREVIOUS"; then
      return 1
    fi
    BIN_HAD_PREVIOUS=1
  fi
  BIN_REPLACED=1
  if ! ln -s "$INSTALL_ROOT/bin/browsey" "$BIN_DIR/browsey"; then
    return 1
  fi
}

install_bin_link

install_skill() {
  catalog=$1
  destination="$catalog/browsey"
  mkdir -p "$catalog"
  skill_stage=$(mktemp -d "$catalog/.browsey-skill.XXXXXX")
  skill_previous=$(mktemp -d "$catalog/.browsey-skill-previous.XXXXXX")
  rmdir "$skill_previous"

  if ! tar -C "$INSTALL_ROOT/skills/browsey" -cf - . | tar -C "$skill_stage" -xf -; then
    rm -rf -- "$skill_stage"
    return 1
  fi
  if [ -e "$destination" ] || [ -L "$destination" ]; then
    if ! mv "$destination" "$skill_previous"; then
      rm -rf -- "$skill_stage"
      return 1
    fi
    had_previous=1
  else
    had_previous=0
  fi
  SKILL_DESTINATIONS[$SKILL_COUNT]=$destination
  SKILL_PREVIOUS[$SKILL_COUNT]=$skill_previous
  SKILL_HAD_PREVIOUS[$SKILL_COUNT]=$had_previous
  SKILL_COUNT=$((SKILL_COUNT + 1))
  if ! mv "$skill_stage" "$destination"; then
    rm -rf -- "$skill_stage"
    return 1
  fi
}

if [ -d "$HOME/.claude" ] || [ "${CLAUDE_SANDBOX:-0}" = "1" ]; then
  install_skill "$HOME/.claude/skills"
fi

CODEX_ROOT=${CODEX_HOME:-"$HOME/.codex"}
if [ -d "$CODEX_ROOT" ]; then
  install_skill "$CODEX_ROOT/skills"
fi

resolved=$(command -v browsey 2>/dev/null || true)
if [ -z "$resolved" ]; then
  echo "browsey install: PATH does not resolve browsey" >&2
  echo "expected: $BIN_DIR/browsey" >&2
  exit 1
else
  resolved_real=$(realpath "$resolved" 2>/dev/null || printf '%s' "$resolved")
  target_real=$(realpath "$BIN_DIR/browsey" 2>/dev/null || printf '%s' "$BIN_DIR/browsey")
  if [ "$resolved_real" != "$target_real" ]; then
    echo "browsey install: PATH still resolves a different executable: $resolved" >&2
    echo "expected: $BIN_DIR/browsey" >&2
    exit 1
  fi
fi

VERSION_OUTPUT=$("$BIN_DIR/browsey" --version)
INSTALL_COMMITTED=1
discard_backups
trap - EXIT

for ((index=0; index < SKILL_COUNT; index++)); do
  destination=${SKILL_DESTINATIONS[$index]}
  echo "installed Browsey skill -> $destination"
done
echo "installed browsey -> $BIN_DIR/browsey"
printf '%s\n' "$VERSION_OUTPUT"
echo "run: browsey doctor"
