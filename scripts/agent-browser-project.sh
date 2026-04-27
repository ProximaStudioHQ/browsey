#!/bin/zsh
set -euo pipefail
unsetopt xtrace verbose 2>/dev/null || true
setopt typesetsilent 2>/dev/null || true

SCRIPT_DIR=${0:A:h}
ROOT_DIR=${SCRIPT_DIR:h}
SESSION_WRAPPER=${YSTACK_VERIFY_AGENT_BROWSER_SESSION_WRAPPER:-}
PROJECT_SLUG=${YSTACK_VERIFY_AGENT_BROWSER_PROJECT:-project}
PROJECT_SESSION=${YSTACK_VERIFY_AGENT_BROWSER_SESSION_NAME:-${PROJECT_SLUG}-managed}
DEFAULT_TIMEOUT_MS=${AGENT_BROWSER_DEFAULT_TIMEOUT:-45000}
DEFAULT_IDLE_TIMEOUT_MS=${AGENT_BROWSER_IDLE_TIMEOUT_MS:-60000}
DEFAULT_EXEC_TIMEOUT_MS=${YSTACK_VERIFY_AGENT_EXEC_TIMEOUT_MS:-20000}
PROJECT_ROOT_OVERRIDE=${YSTACK_FRONTEND_VERIFY_PROJECT_ROOT:-}
CONFIG_FILE_OVERRIDE=${YSTACK_FRONTEND_VERIFY_CONFIG_FILE:-}
PROJECT_CONFIG_HELPER="$SCRIPT_DIR/project-config.sh"
PLAYWRIGHT_SCRIPT="$SCRIPT_DIR/playwright-action.mjs"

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

SESSION_WRAPPER=${SESSION_WRAPPER:-$ROOT_DIR/scripts/browser-session.sh}
PROJECT_SLUG=${YSTACK_VERIFY_AGENT_BROWSER_PROJECT:-${YSTACK_BROWSER_DEFAULT_PROJECT:-$PROJECT_SLUG}}
PROJECT_SESSION=${YSTACK_VERIFY_AGENT_BROWSER_SESSION_NAME:-${YSTACK_AGENT_BROWSER_SESSION:-${YSTACK_BROWSER_DEFAULT_SESSION_ID:-${PROJECT_SESSION}}}}

export AGENT_BROWSER_SESSION="$PROJECT_SESSION"
export AGENT_BROWSER_DEFAULT_TIMEOUT="$DEFAULT_TIMEOUT_MS"
export AGENT_BROWSER_IDLE_TIMEOUT_MS="$DEFAULT_IDLE_TIMEOUT_MS"

SESSION_LOCK_NAME=${YSTACK_VERIFY_LOCK_NAME:-${PROJECT_SESSION:-${PROJECT_SLUG:-browser}}}
SESSION_LOCK_FILE="${TMPDIR:-/tmp}/ystack-browser-session-${SESSION_LOCK_NAME}.lock"

resolve_agent_browser_bin() {
  local candidate=${YSTACK_AGENT_BROWSER_BIN:-}

  if [[ -n "$candidate" && -x "$candidate" ]]; then
    print -r -- "$candidate"
    return 0
  fi

  candidate=$(command -v agent-browser 2>/dev/null || true)
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    print -r -- "$candidate"
    return 0
  fi

  for candidate in \
    "$HOME/.claude/tools/bin/agent-browser" \
    "$HOME/.local/bin/agent-browser"
  do
    if [[ -x "$candidate" ]]; then
      print -r -- "$candidate"
      return 0
    fi
  done

  return 1
}

AGENT_BROWSER_BIN=$(resolve_agent_browser_bin || true)
if [[ -z "$AGENT_BROWSER_BIN" ]]; then
  print "agent-browser is required for frontend-verification/scripts/agent-browser-project.sh" >&2
  print "Set YSTACK_AGENT_BROWSER_BIN or install it in PATH." >&2
  exit 1
fi

if [[ -z "$SESSION_WRAPPER" || ! -x "$SESSION_WRAPPER" ]]; then
  print "YSTACK_VERIFY_AGENT_BROWSER_SESSION_WRAPPER must point to an executable browser-session wrapper" >&2
  exit 1
fi

json_field() {
  local field=$1
  node -e 'const field = process.argv[1]; let raw=""; process.stdin.on("data", (c) => raw += c); process.stdin.on("end", () => { const payload = JSON.parse(raw); const value = payload[field]; if (value === undefined || value === null) process.exit(1); process.stdout.write(String(value)); });' "$field"
}

json_path() {
  local lookup_path=$1
  node -e '
const path = process.argv[1].split(".");
let raw = "";
process.stdin.on("data", (c) => raw += c);
process.stdin.on("end", () => {
  const parsed = JSON.parse(raw);
  let value = parsed;
  for (const part of path) {
    if (!part) continue;
    if (value === undefined || value === null) process.exit(1);
    value = value[part];
  }
  if (value === undefined || value === null) process.exit(1);
  if (typeof value === "object") {
    process.stdout.write(JSON.stringify(value));
    return;
  }
  process.stdout.write(String(value));
});
' "$lookup_path"
}

js_string() {
  node -e 'process.stdout.write(JSON.stringify(process.argv[1] ?? ""))' "${1-}"
}

json_result_flag() {
  local field=$1
  node -e '
const field = process.argv[1];
let raw = "";
process.stdin.on("data", (c) => raw += c);
process.stdin.on("end", () => {
  const payload = JSON.parse(raw);
  const result = payload?.data?.result;
  if (result === undefined || result === null) process.exit(1);
  const parsed = typeof result === "string" ? JSON.parse(result) : result;
  if (!parsed || parsed[field] === undefined || parsed[field] === null) process.exit(1);
  process.stdout.write(String(parsed[field]));
});
' "$field"
}

debug_log() {
  if [[ "${YSTACK_DEBUG_VERIFIED_CLICK:-0}" == "1" ]]; then
    print "[verified-click] $*" >&2
  fi
}

release_session_lock() {
  if [[ -n "${SESSION_LOCK_FD:-}" ]]; then
    flock -u "$SESSION_LOCK_FD" >/dev/null 2>&1 || true
    unset SESSION_LOCK_FD
  fi
}

acquire_session_lock() {
  local timeout_seconds=${1:-20}

  if [[ "${YSTACK_VERIFY_SESSION_LOCK_HELD:-0}" == "1" ]]; then
    return 0
  fi

  exec {SESSION_LOCK_FD}> "$SESSION_LOCK_FILE"
  if flock -w "$timeout_seconds" "$SESSION_LOCK_FD"; then
    trap release_session_lock EXIT INT TERM
    export YSTACK_VERIFY_SESSION_LOCK_HELD=1
    return 0
  fi

  print "Another browser action is already using session $SESSION_LOCK_NAME" >&2
  return 1
}

HOST_IP=$(getent hosts host.docker.internal 2>/dev/null | awk '{print $1}' | head -n1 || true)
if [[ -z "$HOST_IP" ]]; then
  HOST_IP="host.docker.internal"
fi

ensure_session_json() {
  if [[ -n "$PROJECT_ROOT_OVERRIDE" ]]; then
    "$SESSION_WRAPPER" --project-root "$PROJECT_ROOT_OVERRIDE" ensure
  else
    "$SESSION_WRAPPER" ensure
  fi
}

session_browser_url() {
  local session_json=$1
  local browser_url debug_port

  browser_url=$(printf '%s' "$session_json" | json_field browser_url_local 2>/dev/null || true)
  if [[ -n "$browser_url" ]]; then
    print -r -- "$browser_url"
    return 0
  fi

  browser_url=$(printf '%s' "$session_json" | json_field browser_url 2>/dev/null || true)
  if [[ -n "$browser_url" ]]; then
    print -r -- "$browser_url"
    return 0
  fi

  debug_port=$(printf '%s' "$session_json" | json_field debug_port 2>/dev/null || true)
  if [[ -n "$debug_port" ]]; then
    print -r -- "http://$HOST_IP:$debug_port"
    return 0
  fi

  return 1
}

ensure_cdp_connection() {
  local session_json cdp_url
  session_json=$(ensure_session_json)
  cdp_url=$(session_browser_url "$session_json")
  if [[ -z "$cdp_url" ]]; then
    print "Unable to determine browser CDP URL" >&2
    exit 1
  fi

  AGENT_BROWSER_SESSION="$PROJECT_SESSION" run_agent_browser_binary connect "$cdp_url" >/dev/null
}

playwright_action() {
  local command=$1
  shift || true

  if [[ ! -x "$PLAYWRIGHT_SCRIPT" ]]; then
    return 1
  fi

  local session_json cdp_url app_url upstream_url
  session_json=$(ensure_session_json)
  cdp_url=$(session_browser_url "$session_json")
  app_url=$(printf '%s' "$session_json" | json_field app_url 2>/dev/null || true)
  upstream_url=$(printf '%s' "$session_json" | json_field upstream_url 2>/dev/null || true)

  if [[ -z "$cdp_url" ]]; then
    return 1
  fi

  YSTACK_PLAYWRIGHT_CDP_URL="$cdp_url" \
  YSTACK_PLAYWRIGHT_APP_URL="$app_url" \
  YSTACK_PLAYWRIGHT_UPSTREAM_URL="$upstream_url" \
  node "$PLAYWRIGHT_SCRIPT" "$command" "$@"
}

command_requires_browser() {
  local command=${1:-}
  case "$command" in
    ""|help|--help|-h|version|skills|install|upgrade|profiles|dashboard|session|close)
      return 1
      ;;
    *)
      return 0
      ;;
  esac
}

run_agent_browser_binary() {
  local -a cli_args=("$@")
  local exec_timeout_ms=${AGENT_BROWSER_EXEC_TIMEOUT_MS:-$DEFAULT_EXEC_TIMEOUT_MS}

  if [[ "$exec_timeout_ms" == <-> ]] && (( exec_timeout_ms > 0 )); then
    local timeout_seconds=$(( (exec_timeout_ms + 999) / 1000 ))
    timeout --signal=TERM --kill-after=2s "${timeout_seconds}s" "$AGENT_BROWSER_BIN" "${cli_args[@]}"
    return $?
  fi

  "$AGENT_BROWSER_BIN" "${cli_args[@]}"
}

strip_interactive_snapshot_flag() {
  local -a original_args=("$@")
  local -a stripped=()
  local skip_next=false

  for arg in "${original_args[@]}"; do
    if [[ "$skip_next" == true ]]; then
      skip_next=false
      continue
    fi

    case "$arg" in
      -i|--interactive)
        continue
        ;;
      *)
        stripped+=("$arg")
        ;;
    esac
  done

  printf '%s\n' "${stripped[@]}"
}

agent_browser_json() {
  emulate -L zsh
  setopt localoptions noerrexit pipefail
  local output exit_code
  output=$(run_agent_browser --json "$@")
  exit_code=$?
  print -r -- "$output"
  return $exit_code
}

page_state_payload() {
  local response script
  script='(() => {
  const normalize = (value) => (value || "").replace(/\s+/g, " ").trim();
  const hashText = (value) => {
    let hash = 0;
    for (let i = 0; i < value.length; i += 1) {
      hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
    }
    return hash;
  };
  const main = document.querySelector("main,[role=\"main\"]") || document.body;
  const nav = document.querySelector("nav,[role=\"navigation\"]");
  const mainText = normalize(main ? (main.innerText || "") : "");
  const mainHeadings = Array.from(main?.querySelectorAll?.("h1,h2,h3,[role=\"heading\"]") || [])
    .map((node) => normalize(node.innerText || node.textContent || ""))
    .filter(Boolean)
    .slice(0, 8);
  const navLabels = Array.from(nav?.querySelectorAll?.("button,a,[role=\"button\"],[role=\"link\"],[role=\"tab\"]") || [])
    .map((node) => normalize(node.getAttribute("aria-label") || node.innerText || node.textContent || ""))
    .filter(Boolean)
    .slice(0, 20);
  const checked = Array.from(document.querySelectorAll("input:checked,[aria-pressed=\"true\"],[aria-expanded=\"true\"]"))
    .slice(0, 32)
    .map((node) => {
      const tag = node.tagName || "";
      const type = "type" in node ? (node.type || "") : "";
      const role = node.getAttribute?.("role") || "";
      const name = "name" in node ? (node.name || "") : "";
      const id = node.id || "";
      const value = "value" in node ? (node.value || "") : "";
      const text = (node.innerText || node.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80);
      return [tag, type, role, name, id, value, text].join("|");
    })
    .sort();
  const active = document.activeElement;
  return JSON.stringify({
    url: location.href,
    path: location.pathname + location.search + location.hash,
    title: document.title,
    mainHash: hashText(mainText.slice(0, 4000)),
    navHash: hashText(navLabels.join("|")),
    mainHeadings,
    navLabels,
    checked,
    dialogs: document.querySelectorAll("dialog,[role=\"dialog\"],[aria-modal=\"true\"]").length,
    activeTag: active ? active.tagName : null,
    activeType: active && "type" in active ? active.type || null : null,
    activeId: active ? active.id || null : null
  });
})()'
  response=$(agent_browser_json eval "$script" 2>/dev/null || true)
  if [[ -z "$response" ]]; then
    return 1
  fi
  printf '%s' "$response" | json_path data.result 2>/dev/null || return 1
}

page_state_changed() {
  local before=$1
  local after=$2
  node -e '
const before = JSON.parse(process.argv[1]);
const after = JSON.parse(process.argv[2]);
const scalarKeys = ["url", "path", "title", "mainHash", "navHash", "dialogs", "activeTag", "activeType", "activeId"];
const scalarChanged = scalarKeys.some((key) => before[key] !== after[key]);
const checkedBefore = JSON.stringify(before.checked || []);
const checkedAfter = JSON.stringify(after.checked || []);
const headingsBefore = JSON.stringify(before.mainHeadings || []);
const headingsAfter = JSON.stringify(after.mainHeadings || []);
const navBefore = JSON.stringify(before.navLabels || []);
const navAfter = JSON.stringify(after.navLabels || []);
const changed = scalarChanged || checkedBefore !== checkedAfter || headingsBefore !== headingsAfter || navBefore !== navAfter;
process.exit(changed ? 0 : 1);
' "$before" "$after"
}

selector_hint_payload() {
  local selector=$1
  if [[ "$selector" != @* ]]; then
    return 1
  fi

  local ref_id=${selector#@}
  local snapshot_response
  snapshot_response=$(agent_browser_json snapshot -d 5 2>/dev/null || true)
  if [[ -z "$snapshot_response" ]]; then
    return 1
  fi

  printf '%s' "$snapshot_response" | node -e '
const refId = process.argv[1];
let raw = "";
process.stdin.on("data", (c) => raw += c);
process.stdin.on("end", () => {
  const payload = JSON.parse(raw);
  const ref = payload?.data?.refs?.[refId];
  if (!ref) process.exit(1);
  process.stdout.write(JSON.stringify({
    name: ref.name || "",
    role: ref.role || ""
  }));
});
' "$ref_id"
}

playwright_locator_args() {
  local selector=$1

  if [[ "$selector" == @* ]]; then
    local hint_payload hint_name hint_role
    hint_payload=$(selector_hint_payload "$selector" 2>/dev/null || true)
    if [[ -z "$hint_payload" ]]; then
      return 1
    fi

    hint_name=$(printf '%s' "$hint_payload" | json_field name 2>/dev/null || true)
    hint_role=$(printf '%s' "$hint_payload" | json_field role 2>/dev/null || true)
    if [[ -z "$hint_name" && -z "$hint_role" ]]; then
      return 1
    fi

    [[ -n "$hint_name" ]] && print -- "--name=$hint_name"
    [[ -n "$hint_role" ]] && print -- "--role=$hint_role"
    return 0
  fi

  print -- "--selector=$selector"
}

playwright_action_for_selector() {
  emulate -L zsh
  setopt localoptions noerrexit pipefail

  local action=$1
  local selector=$2
  local timeout_ms=${3:-4000}
  shift 3 || true

  local -a locator_args
  locator_args=("${(@f)$(playwright_locator_args "$selector" 2>/dev/null || true)}")
  if (( ${#locator_args[@]} == 0 )); then
    return 1
  fi

  playwright_action "$action" "${locator_args[@]}" --timeout-ms "$timeout_ms" "$@"
}

wait_for_click_transition() {
  local timeout_ms=$1
  local expect_url=${2:-}
  local expect_visible=${3:-}
  local expect_focused=${4:-}
  local expect_gone=${5:-}
  local expect_text=${6:-}
  local expect_value_selector=${7:-}
  local expect_value=${8:-}
  local expect_checked=${9:-}
  local expect_unchecked=${10:-}
  local pre_state=${11:-}
  local allow_no_change=${12:-false}
  local timeout_seconds=$(( (timeout_ms + 999) / 1000 ))
  local deadline=$((SECONDS + timeout_seconds))

  while (( SECONDS <= deadline )); do
    if [[ -n "$expect_url" ]]; then
      local url_response url
      url_response=$(agent_browser_json get url 2>/dev/null || true)
      url=$(printf '%s' "$url_response" | json_path data.url 2>/dev/null || true)
      if [[ -n "$url" && "$url" == *"$expect_url"* ]]; then
        return 0
      fi
    fi

    if [[ -n "$expect_visible" ]]; then
      local visible_response visible
      visible_response=$(agent_browser_json is visible "$expect_visible" 2>/dev/null || true)
      visible=$(printf '%s' "$visible_response" | json_path data.visible 2>/dev/null || true)
      if [[ "$visible" == "true" ]]; then
        return 0
      fi
    fi

    if [[ -n "$expect_focused" ]]; then
      local focused_literal focused_response focused_value
      focused_literal=$(js_string "$expect_focused")
      focused_response=$(agent_browser_json eval "(() => { const target = document.querySelector($focused_literal); return !!target && document.activeElement === target; })()" 2>/dev/null || true)
      focused_value=$(printf '%s' "$focused_response" | json_path data.result 2>/dev/null || true)
      if [[ "$focused_value" == "true" ]]; then
        return 0
      fi
    fi

    if [[ -n "$expect_gone" ]]; then
      local gone_response gone_visible
      gone_response=$(agent_browser_json is visible "$expect_gone" 2>/dev/null || true)
      if [[ -z "$gone_response" ]]; then
        return 0
      fi
      gone_visible=$(printf '%s' "$gone_response" | json_path data.visible 2>/dev/null || true)
      if [[ "$gone_visible" == "false" ]]; then
        return 0
      fi
    fi

    if [[ -n "$expect_text" ]]; then
      local text_literal text_response contains_text
      text_literal=$(js_string "$expect_text")
      text_response=$(agent_browser_json eval "document.body ? (document.body.innerText || '').includes($text_literal) : false" 2>/dev/null || true)
      contains_text=$(printf '%s' "$text_response" | json_path data.result 2>/dev/null || true)
      if [[ "$contains_text" == "true" ]]; then
        return 0
      fi
    fi

    if [[ -n "$expect_value_selector" ]]; then
      local value_response value_actual
      value_response=$(agent_browser_json get value "$expect_value_selector" 2>/dev/null || true)
      value_actual=$(printf '%s' "$value_response" | json_path data.value 2>/dev/null || true)
      if [[ "$value_actual" == "$expect_value" ]]; then
        return 0
      fi
    fi

    if [[ -n "$expect_checked" ]]; then
      local checked_response checked_value
      checked_response=$(agent_browser_json is checked "$expect_checked" 2>/dev/null || true)
      checked_value=$(printf '%s' "$checked_response" | json_path data.checked 2>/dev/null || true)
      if [[ "$checked_value" == "true" ]]; then
        return 0
      fi
    fi

    if [[ -n "$expect_unchecked" ]]; then
      local unchecked_response unchecked_value
      unchecked_response=$(agent_browser_json is checked "$expect_unchecked" 2>/dev/null || true)
      unchecked_value=$(printf '%s' "$unchecked_response" | json_path data.checked 2>/dev/null || true)
      if [[ "$unchecked_value" == "false" ]]; then
        return 0
      fi
    fi

    if [[ -n "$pre_state" ]]; then
      local post_state
      post_state=$(page_state_payload 2>/dev/null || true)
      if [[ -n "$post_state" ]] && page_state_changed "$pre_state" "$post_state" >/dev/null 2>&1; then
        return 0
      fi
    fi

    sleep 0.2
  done

  [[ "$allow_no_change" == true ]]
}

box_center_coords() {
  local selector=$1
  local response x y
  response=$(agent_browser_json get box "$selector" 2>/dev/null || true)
  if [[ -z "$response" ]]; then
    run_agent_browser scrollintoview "$selector" >/dev/null 2>&1 || true
    response=$(agent_browser_json get box "$selector" 2>/dev/null || true)
  fi
  if [[ -z "$response" ]]; then
    return 1
  fi

  x=$(printf '%s' "$response" | json_path data.x 2>/dev/null || true)
  y=$(printf '%s' "$response" | json_path data.y 2>/dev/null || true)
  local width height
  width=$(printf '%s' "$response" | json_path data.width 2>/dev/null || true)
  height=$(printf '%s' "$response" | json_path data.height 2>/dev/null || true)

  if [[ -z "$x" || -z "$y" || -z "$width" || -z "$height" ]]; then
    return 1
  fi

  node -e '
const [x, y, width, height] = process.argv.slice(1).map(Number);
const centerX = Math.round(x + width / 2);
const centerY = Math.round(y + height / 2);
process.stdout.write(`${centerX} ${centerY}`);
' "$x" "$y" "$width" "$height"
}

semantic_ref_fallback_click() {
  local selector=$1
  local hint_payload hint_name hint_role hint_name_literal hint_role_literal script fallback_output fallback_ok

  hint_payload=$(selector_hint_payload "$selector" 2>/dev/null || true)
  if [[ -z "$hint_payload" ]]; then
    return 1
  fi

  hint_name=$(printf '%s' "$hint_payload" | json_field name 2>/dev/null || true)
  hint_role=$(printf '%s' "$hint_payload" | json_field role 2>/dev/null || true)
  if [[ -z "$hint_name" && -z "$hint_role" ]]; then
    return 1
  fi

  hint_name_literal=$(js_string "$hint_name")
  hint_role_literal=$(js_string "$hint_role")
  script="(() => {
  const targetName = $hint_name_literal;
  const targetRole = $hint_role_literal;
  const normalize = (value) => (value || '').replace(/\\s+/g, ' ').trim();
  const isVisible = (node) => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const candidateRole = (node) => node.getAttribute('role') || (node.tagName === 'A' ? 'link' : node.tagName === 'BUTTON' ? 'button' : '');
  const candidateName = (node) => normalize(node.getAttribute('aria-label') || node.innerText || node.textContent || node.value || '');
  const candidates = Array.from(document.querySelectorAll('button,a,input,textarea,select,label,[role=\"button\"],[role=\"link\"],[role=\"tab\"],[role=\"menuitem\"],[role=\"radio\"]'));
  let best = null;
  let bestScore = -1;
  for (const node of candidates) {
    const name = candidateName(node);
    const role = candidateRole(node);
    let score = 0;
    if (targetName) {
      if (name === targetName) score += 8;
      else if (node.getAttribute('aria-label') === targetName) score += 8;
      else if (name.includes(targetName)) score += 4;
    }
    if (targetRole && role === targetRole) score += 3;
    if (node.closest('nav,[role=\"navigation\"]')) score += 2;
    if (isVisible(node)) score += 1;
    if (score > bestScore) {
      best = node;
      bestScore = score;
    }
  }
  if (!best || bestScore < 3) {
    return JSON.stringify({ ok: false, reason: 'no-semantic-match', targetName, targetRole, bestScore });
  }
  if (typeof best.scrollIntoView === 'function') {
    best.scrollIntoView({ block: 'center', inline: 'center' });
  }
  const rect = best.getBoundingClientRect();
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  const fireMouse = (type, buttons) => best.dispatchEvent(new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    button: 0,
    buttons
  }));
  const firePointer = (type, buttons) => best.dispatchEvent(new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    button: 0,
    buttons,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true
  }));
  if (typeof best.focus === 'function') best.focus({ preventScroll: true });
  firePointer('pointerdown', 1);
  fireMouse('mousedown', 1);
  firePointer('pointerup', 0);
  fireMouse('mouseup', 0);
  if (typeof best.click === 'function') {
    best.click();
  } else {
    fireMouse('click', 0);
  }
  return JSON.stringify({
    ok: true,
    score: bestScore,
    tag: best.tagName,
    role: candidateRole(best),
    name: candidateName(best)
  });
  })()"
  fallback_output=$(agent_browser_json eval "$script" 2>/dev/null || true)
  fallback_ok=$(printf '%s' "$fallback_output" | json_result_flag ok 2>/dev/null || true)
  debug_log "dom fallback semantic selector=$selector hints=$hint_payload output=$fallback_output"
  [[ "$fallback_ok" == "true" ]] || return 1
}

dom_fallback_click() {
  local selector=$1
  local selector_literal script fallback_output fallback_ok

  if [[ "$selector" == @* ]]; then
    semantic_ref_fallback_click "$selector" >/dev/null 2>&1 && return 0
  fi

  if [[ "$selector" != @* && "$selector" != //* ]]; then
    selector_literal=$(js_string "$selector")
    script="(() => {
  let target;
  try {
    target = document.querySelector($selector_literal);
  } catch (error) {
    return JSON.stringify({ ok: false, reason: 'invalid-selector', message: String(error) });
  }
  if (!target) return JSON.stringify({ ok: false, reason: 'not-found' });
  if (typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ block: 'center', inline: 'center' });
  }
  const rect = target.getBoundingClientRect();
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  const fireMouse = (type, buttons) => target.dispatchEvent(new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    button: 0,
    buttons
  }));
  const firePointer = (type, buttons) => target.dispatchEvent(new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    button: 0,
    buttons,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true
  }));
  if (typeof target.focus === 'function') target.focus({ preventScroll: true });
  firePointer('pointerdown', 1);
  fireMouse('mousedown', 1);
  firePointer('pointerup', 0);
  fireMouse('mouseup', 0);
  if (typeof target.click === 'function') {
    target.click();
  } else {
    fireMouse('click', 0);
  }
  return JSON.stringify({
    ok: true,
    tag: target.tagName,
    text: (target.innerText || target.textContent || '').trim().slice(0, 120)
  });
})()"
    fallback_output=$(agent_browser_json eval "$script" 2>/dev/null || true)
    fallback_ok=$(printf '%s' "$fallback_output" | json_result_flag ok 2>/dev/null || true)
    debug_log "dom fallback css selector=$selector output=$fallback_output"
    [[ "$fallback_ok" == "true" ]] || return 1
    return 0
  fi

  local coords center_x center_y script
  coords=$(box_center_coords "$selector" 2>/dev/null || true)
  if [[ -z "$coords" ]]; then
    return 1
  fi

  center_x=${coords%% *}
  center_y=${coords##* }
  script="(() => {
  const x = ${center_x};
  const y = ${center_y};
  const initial = document.elementFromPoint(x, y);
  if (!initial) return JSON.stringify({ ok: false, reason: 'no-element' });
  const interactive = initial.closest?.('button,a,input,textarea,select,summary,label,[role=\"button\"],[role=\"link\"],[role=\"menuitem\"],[role=\"tab\"],[role=\"option\"],[tabindex]') || initial;
  const target = interactive;
  const fireMouse = (type, buttons) => target.dispatchEvent(new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    button: 0,
    buttons
  }));
  const firePointer = (type, buttons) => target.dispatchEvent(new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    button: 0,
    buttons,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true
  }));
  if (typeof target.focus === 'function') target.focus({ preventScroll: true });
  firePointer('pointerdown', 1);
  fireMouse('mousedown', 1);
  firePointer('pointerup', 0);
  fireMouse('mouseup', 0);
  if (typeof target.click === 'function') {
    target.click();
  } else {
    fireMouse('click', 0);
  }
  return JSON.stringify({
    ok: true,
    tag: target.tagName,
    text: (target.innerText || target.textContent || '').trim().slice(0, 120)
  });
})()"
  fallback_output=$(agent_browser_json eval "$script" 2>/dev/null || true)
  fallback_ok=$(printf '%s' "$fallback_output" | json_result_flag ok 2>/dev/null || true)
  debug_log "dom fallback coords selector=$selector coords=$coords output=$fallback_output"
  [[ "$fallback_ok" == "true" ]] || return 1
}

verified_click_command() {
  local selector=${1:-}
  shift || true
  if [[ -z "$selector" ]]; then
    print "click requires a selector" >&2
    return 1
  fi

  local expect_url=""
  local expect_visible=""
  local expect_focused=""
  local expect_gone=""
  local expect_text=""
  local expect_value_selector=""
  local expect_value=""
  local expect_checked=""
  local expect_unchecked=""
  local timeout_ms=12000
  local action_timeout_ms=${AGENT_BROWSER_CLICK_ACTION_TIMEOUT_MS:-3500}
  local allow_no_change=false

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --expect-url)
        expect_url=$2
        shift 2
        ;;
      --expect-visible)
        expect_visible=$2
        shift 2
        ;;
      --expect-focused)
        expect_focused=$2
        shift 2
        ;;
      --expect-gone|--expect-hidden)
        expect_gone=$2
        shift 2
        ;;
      --expect-text)
        expect_text=$2
        shift 2
        ;;
      --expect-value)
        expect_value_selector=$2
        expect_value=$3
        shift 3
        ;;
      --expect-checked)
        expect_checked=$2
        shift 2
        ;;
      --expect-unchecked)
        expect_unchecked=$2
        shift 2
        ;;
      --timeout-ms)
        timeout_ms=$2
        shift 2
        ;;
      --action-timeout-ms)
        action_timeout_ms=$2
        shift 2
        ;;
      --allow-no-change)
        allow_no_change=true
        shift
        ;;
      *)
        print "Unknown click option: $1" >&2
        return 1
        ;;
    esac
  done

  local pre_state=""
  local action_status=0
  local primary_wait_timeout_ms=$timeout_ms
  local fallback_wait_timeout_ms=$timeout_ms
  local previous_timeout=${AGENT_BROWSER_DEFAULT_TIMEOUT:-$DEFAULT_TIMEOUT_MS}
  local previous_exec_timeout=${AGENT_BROWSER_EXEC_TIMEOUT_MS:-0}
  pre_state=$(page_state_payload 2>/dev/null || true)

  debug_log "primary click start selector=$selector action_timeout_ms=$action_timeout_ms timeout_ms=$timeout_ms"
  set +e
  playwright_action_for_selector click "$selector" "$action_timeout_ms" >/dev/null 2>&1
  action_status=$?
  if (( action_status != 0 )); then
    AGENT_BROWSER_DEFAULT_TIMEOUT="$action_timeout_ms"
    export AGENT_BROWSER_DEFAULT_TIMEOUT
    AGENT_BROWSER_EXEC_TIMEOUT_MS=$((action_timeout_ms + 1500))
    export AGENT_BROWSER_EXEC_TIMEOUT_MS
    run_agent_browser click "$selector" >/dev/null
    action_status=$?
  fi
  set -e
  AGENT_BROWSER_DEFAULT_TIMEOUT="$previous_timeout"
  export AGENT_BROWSER_DEFAULT_TIMEOUT
  AGENT_BROWSER_EXEC_TIMEOUT_MS="$previous_exec_timeout"
  export AGENT_BROWSER_EXEC_TIMEOUT_MS
  debug_log "primary click status=$action_status"

  if (( timeout_ms > 2500 )); then
    if (( action_status == 0 )); then
      primary_wait_timeout_ms=2500
    else
      primary_wait_timeout_ms=1500
    fi
    fallback_wait_timeout_ms=$(( timeout_ms - primary_wait_timeout_ms ))
    if (( fallback_wait_timeout_ms < 500 )); then
      fallback_wait_timeout_ms=500
    fi
  fi

  if wait_for_click_transition "$primary_wait_timeout_ms" "$expect_url" "$expect_visible" "$expect_focused" "$expect_gone" "$expect_text" "$expect_value_selector" "$expect_value" "$expect_checked" "$expect_unchecked" "$pre_state" "$allow_no_change"; then
    debug_log "postcondition satisfied after primary click"
    return 0
  fi

  debug_log "primary click did not satisfy postcondition; running DOM fallback"
  dom_fallback_click "$selector" >/dev/null 2>&1 || true

  if wait_for_click_transition "$fallback_wait_timeout_ms" "$expect_url" "$expect_visible" "$expect_focused" "$expect_gone" "$expect_text" "$expect_value_selector" "$expect_value" "$expect_checked" "$expect_unchecked" "$pre_state" "$allow_no_change"; then
    debug_log "postcondition satisfied after DOM fallback"
    return 0
  fi

  debug_log "postcondition still failed after DOM fallback"
  if [[ "$allow_no_change" == true ]]; then
    print "click completed but no observable UI transition was detected for $selector" >&2
    return 0
  fi

  if (( action_status != 0 )); then
    print "click fallback also failed after the primary agent-browser click returned status $action_status for $selector" >&2
  fi
  print "click failed to produce an observable UI transition for $selector" >&2
  print "Use --expect-* to define the intended postcondition, or --allow-no-change if the click is intentionally idempotent." >&2
  return 1
}

focus_command() {
  local selector=${1:-}
  local timeout_ms=${AGENT_BROWSER_FOCUS_ACTION_TIMEOUT_MS:-3500}

  if [[ -z "$selector" ]]; then
    print "focus requires a selector" >&2
    return 1
  fi

  set +e
  playwright_action_for_selector focus "$selector" "$timeout_ms" >/dev/null 2>&1
  local exit_code=$?
  if (( exit_code != 0 )); then
    AGENT_BROWSER_DEFAULT_TIMEOUT="$timeout_ms" run_agent_browser focus "$selector"
    exit_code=$?
  fi
  set -e
  return $exit_code
}

fill_command() {
  local selector=${1:-}
  local value=${2:-}
  local timeout_ms=${AGENT_BROWSER_FILL_ACTION_TIMEOUT_MS:-4000}

  if [[ -z "$selector" || $# -lt 2 ]]; then
    print "fill requires a selector and value" >&2
    return 1
  fi

  set +e
  playwright_action_for_selector fill "$selector" "$timeout_ms" --value "$value" >/dev/null 2>&1
  local exit_code=$?
  if (( exit_code != 0 )); then
    AGENT_BROWSER_DEFAULT_TIMEOUT="$timeout_ms" run_agent_browser fill "$selector" "$value"
    exit_code=$?
  fi
  set -e
  return $exit_code
}

type_command() {
  local selector=${1:-}
  local value=${2:-}
  local timeout_ms=${AGENT_BROWSER_TYPE_ACTION_TIMEOUT_MS:-4000}

  if [[ -z "$selector" || $# -lt 2 ]]; then
    print "type requires a selector and value" >&2
    return 1
  fi

  set +e
  playwright_action_for_selector type "$selector" "$timeout_ms" --value "$value" >/dev/null 2>&1
  local exit_code=$?
  if (( exit_code != 0 )); then
    AGENT_BROWSER_DEFAULT_TIMEOUT="$timeout_ms" run_agent_browser type "$selector" "$value"
    exit_code=$?
  fi
  set -e
  return $exit_code
}

press_command() {
  local selector=${1:-}
  local key=${2:-}
  local timeout_ms=${AGENT_BROWSER_PRESS_ACTION_TIMEOUT_MS:-4000}

  if [[ -z "$selector" || $# -lt 2 ]]; then
    print "press requires a selector and key" >&2
    return 1
  fi

  set +e
  playwright_action_for_selector press "$selector" "$timeout_ms" --key "$key" >/dev/null 2>&1
  local exit_code=$?
  if (( exit_code != 0 )); then
    AGENT_BROWSER_DEFAULT_TIMEOUT="$timeout_ms" run_agent_browser press "$selector" "$key"
    exit_code=$?
  fi
  set -e
  return $exit_code
}

reload_command() {
  local timeout_ms=${AGENT_BROWSER_RELOAD_ACTION_TIMEOUT_MS:-6000}

  set +e
  playwright_action reload --timeout-ms "$timeout_ms" >/dev/null 2>&1
  local exit_code=$?
  if (( exit_code != 0 )); then
    AGENT_BROWSER_DEFAULT_TIMEOUT="$timeout_ms" run_agent_browser reload
    exit_code=$?
  fi
  set -e
  return $exit_code
}

wait_for_visible_command() {
  local selector=${1:-}
  local timeout_ms=15000
  shift || true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --timeout-ms)
        timeout_ms=$2
        shift 2
        ;;
      *)
        print "Unknown wait-for-visible option: $1" >&2
        return 1
        ;;
    esac
  done
  local timeout_seconds=$(( (timeout_ms + 999) / 1000 ))
  local deadline=$((SECONDS + timeout_seconds))

  if [[ -z "$selector" ]]; then
    print "wait-for-visible requires a selector" >&2
    return 1
  fi

  set +e
  playwright_action_for_selector wait-for-visible "$selector" "$timeout_ms" >/dev/null 2>&1
  local exit_code=$?
  set -e
  if (( exit_code == 0 )); then
    return 0
  fi

  while (( SECONDS <= deadline )); do
    local visible_response visible
    visible_response=$(agent_browser_json is visible "$selector" 2>/dev/null || true)
    visible=$(printf '%s' "$visible_response" | json_path data.visible 2>/dev/null || true)
    if [[ "$visible" == "true" ]]; then
      return 0
    fi
    sleep 0.2
  done

  print "Timed out waiting for $selector to become visible" >&2
  return 1
}

wait_for_gone_command() {
  local selector=${1:-}
  local timeout_ms=15000
  shift || true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --timeout-ms)
        timeout_ms=$2
        shift 2
        ;;
      *)
        print "Unknown wait-for-gone option: $1" >&2
        return 1
        ;;
    esac
  done
  local timeout_seconds=$(( (timeout_ms + 999) / 1000 ))
  local deadline=$((SECONDS + timeout_seconds))

  if [[ -z "$selector" ]]; then
    print "wait-for-gone requires a selector" >&2
    return 1
  fi

  set +e
  playwright_action_for_selector wait-for-gone "$selector" "$timeout_ms" >/dev/null 2>&1
  local exit_code=$?
  set -e
  if (( exit_code == 0 )); then
    return 0
  fi

  while (( SECONDS <= deadline )); do
    local visible_response visible
    visible_response=$(agent_browser_json is visible "$selector" 2>/dev/null || true)
    if [[ -z "$visible_response" ]]; then
      return 0
    fi
    visible=$(printf '%s' "$visible_response" | json_path data.visible 2>/dev/null || true)
    if [[ "$visible" == "false" ]]; then
      return 0
    fi
    sleep 0.2
  done

  print "Timed out waiting for $selector to disappear" >&2
  return 1
}

wait_for_text_command() {
  local text=${1:-}
  local timeout_ms=15000
  shift || true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --timeout-ms)
        timeout_ms=$2
        shift 2
        ;;
      *)
        print "Unknown wait-for-text option: $1" >&2
        return 1
        ;;
    esac
  done
  local timeout_seconds=$(( (timeout_ms + 999) / 1000 ))
  local deadline=$((SECONDS + timeout_seconds))
  local text_literal

  if [[ -z "$text" ]]; then
    print "wait-for-text requires text" >&2
    return 1
  fi

  set +e
  playwright_action wait-for-text --text "$text" --timeout-ms "$timeout_ms" >/dev/null 2>&1
  local exit_code=$?
  set -e
  if (( exit_code == 0 )); then
    return 0
  fi

  text_literal=$(js_string "$text")
  while (( SECONDS <= deadline )); do
    local text_response contains_text
    text_response=$(agent_browser_json eval "document.body ? (document.body.innerText || '').includes($text_literal) : false" 2>/dev/null || true)
    contains_text=$(printf '%s' "$text_response" | json_path data.result 2>/dev/null || true)
    if [[ "$contains_text" == "true" ]]; then
      return 0
    fi
    sleep 0.2
  done

  print "Timed out waiting for text to appear: $text" >&2
  return 1
}

wait_for_url_command() {
  local expected=${1:-}
  local timeout_ms=15000
  shift || true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --timeout-ms)
        timeout_ms=$2
        shift 2
        ;;
      *)
        print "Unknown wait-for-url option: $1" >&2
        return 1
        ;;
    esac
  done
  local timeout_seconds=$(( (timeout_ms + 999) / 1000 ))
  local deadline=$((SECONDS + timeout_seconds))

  if [[ -z "$expected" ]]; then
    print "wait-for-url requires a URL fragment" >&2
    return 1
  fi

  set +e
  playwright_action wait-for-url --url "$expected" --timeout-ms "$timeout_ms" >/dev/null 2>&1
  local exit_code=$?
  set -e
  if (( exit_code == 0 )); then
    return 0
  fi

  while (( SECONDS <= deadline )); do
    local url_response url
    url_response=$(agent_browser_json get url 2>/dev/null || true)
    url=$(printf '%s' "$url_response" | json_path data.url 2>/dev/null || true)
    if [[ -n "$url" && "$url" == *"$expected"* ]]; then
      return 0
    fi
    sleep 0.2
  done

  print "Timed out waiting for URL to include: $expected" >&2
  return 1
}

text_command() {
  local selector=${1:-}
  local timeout_ms=4000
  shift || true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --timeout-ms)
        timeout_ms=$2
        shift 2
        ;;
      *)
        print "Unknown text option: $1" >&2
        return 1
        ;;
    esac
  done
  local response text

  if [[ -z "$selector" ]]; then
    print "text requires a selector" >&2
    return 1
  fi

  set +e
  response=$(playwright_action_for_selector text "$selector" "$timeout_ms" 2>/dev/null)
  local exit_code=$?
  set -e
  if (( exit_code == 0 )); then
    text=$(printf '%s' "$response" | json_field text 2>/dev/null || true)
    print -r -- "$text"
    return 0
  fi

  local selector_literal
  selector_literal=$(js_string "$selector")
  response=$(agent_browser_json eval "(() => { const target = document.querySelector($selector_literal); return target ? (target.innerText || target.textContent || '') : ''; })()" 2>/dev/null || true)
  text=$(printf '%s' "$response" | json_path data.result 2>/dev/null || true)
  print -r -- "$text"
}

run_agent_browser() {
  emulate -L zsh
  setopt localoptions noerrexit pipefail
  local -a args=("$@")
  local output exit_code

  run_agent_browser_cli() {
    local -a cli_args=("$@")
    run_agent_browser_binary "${cli_args[@]}"
  }

  output=$(run_agent_browser_cli "${args[@]}" 2>&1)
  exit_code=$?

  if (( exit_code != 0 && exit_code != 124 && exit_code != 137 )) && command_requires_browser "${args[1]-$1}"; then
    ensure_cdp_connection
    output=$(run_agent_browser_cli "${args[@]}" 2>&1)
    exit_code=$?
  fi

  if [[ "${args[1]-$1}" == "open" && $exit_code -eq 0 ]]; then
    "$AGENT_BROWSER_BIN" wait 1000 >/dev/null 2>&1 || true
  fi

  if [[ "${args[1]-$1}" == "snapshot" && $exit_code -eq 0 ]]; then
    local interactive_requested=false
    for arg in "${args[@]}"; do
      if [[ "$arg" == "-i" || "$arg" == "--interactive" ]]; then
        interactive_requested=true
        break
      fi
    done

    if [[ "$interactive_requested" == true && "$output" == *"(no interactive elements)"* ]]; then
      "$AGENT_BROWSER_BIN" wait 1000 >/dev/null 2>&1 || true
      local -a fallback_args
      fallback_args=("${(@f)$(strip_interactive_snapshot_flag "${args[@]}")}")
      output=$(run_agent_browser_cli "${fallback_args[@]}" 2>&1)
      exit_code=$?
    fi
  fi

  if [[ -n "$output" ]]; then
    print -r -- "$output"
  fi

  return $exit_code
}

if [[ $# -eq 0 ]]; then
  run_agent_browser session
  exit 0
fi

if command_requires_browser "$1"; then
  acquire_session_lock
  ensure_cdp_connection
fi

case "$1" in
  click)
    shift
    verified_click_command "$@"
    ;;
  focus)
    shift
    focus_command "$@"
    ;;
  fill)
    shift
    fill_command "$@"
    ;;
  type)
    shift
    type_command "$@"
    ;;
  press)
    shift
    press_command "$@"
    ;;
  reload)
    shift
    reload_command "$@"
    ;;
  wait-for-visible)
    shift
    wait_for_visible_command "$@"
    ;;
  wait-for-gone)
    shift
    wait_for_gone_command "$@"
    ;;
  wait-for-text)
    shift
    wait_for_text_command "$@"
    ;;
  wait-for-url)
    shift
    wait_for_url_command "$@"
    ;;
  text)
    shift
    text_command "$@"
    ;;
  *)
    run_agent_browser "$@"
    ;;
esac
