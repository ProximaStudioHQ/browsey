#!/usr/bin/env bash
# Run on a fresh GitHub-hosted Ubuntu runner. Keep app output, traces, auth
# state and the verification report in separate directories outside checkout.
set -euo pipefail
umask 077
root=$(mktemp -d "$RUNNER_TEMP/browsey.XXXXXXXX")
export BROWSEY_HOME="$root/home" BROWSEY_ARTIFACT_ROOT="$root/store"
if ! [[ "$APP_URL" =~ ^http://127\.0\.0\.1:([1-9][0-9]{0,4})$ ]] || (( BASH_REMATCH[1] > 65535 )); then
  echo "Expected app-url like http://127.0.0.1:3000" >&2
  exit 2
fi
if ! [[ "$READY_PATH" == /* && "$START_SCRIPT" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_:.\-]*$ && -n "$SUITES" && "$SUITES" != -* ]]; then
  echo "Check ready-path, start-script and suites." >&2
  exit 2
fi
export PORT="${APP_URL##*:}"
if ! [[ "$READY_TIMEOUT" =~ ^[1-9][0-9]{0,2}$ && "$VERIFY_TIMEOUT" =~ ^[1-9][0-9]{0,3}$ ]] ||
   (( READY_TIMEOUT > 600 || VERIFY_TIMEOUT > 3600 )); then
  echo "Expected ready-timeout in 1..600 and verify-timeout in 1..3600 seconds." >&2
  exit 2
fi

args=(verify "$SUITES" --require-outcome --brief)
[[ -z "$EXPECTED_SUITES" ]] || args+=(--expected-suites "$EXPECTED_SUITES")
[[ "$ALLOW_IGNORES" == true ]] || args+=(--no-ignores)
# Use a fresh socket directory so a cancelled job never targets another job.
export AGENT_BROWSER_SOCKET_DIR="$root/sockets"
mkdir "$AGENT_BROWSER_SOCKET_DIR"
verifier=''

# npm may leave a shell and a server behind. Give them a process group that
# belongs only to this invocation, including when the job is cancelled.
stop_children() {
  trap - EXIT INT TERM
  if [[ -n "$verifier" ]]; then
    # GNU timeout forwards TERM to the CLI, which can now stop its session.
    kill -TERM "$verifier" 2>/dev/null || true
  fi
  kill -TERM -- "-$server" 2>/dev/null || true
  for _ in {1..30}; do
    kill -0 -- "-$server" 2>/dev/null || break
    sleep 0.1
  done
  if [[ -n "$verifier" ]]; then wait "$verifier" 2>/dev/null || true; fi
  if kill -0 -- "-$server" 2>/dev/null; then
    kill -KILL -- "-$server" 2>/dev/null || true
    echo "The app failed to shut down gracefully." >&2
    exit 1
  fi
  wait "$server" 2>/dev/null || true
}

# Never accept an unrelated process already listening on the configured port.
if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
  echo "The configured app port is already in use." >&2
  exit 1
fi
setsid npm run --silent "$START_SCRIPT" >"$root/app.log" 2>&1 &
server=$!
trap stop_children EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
deadline=$((SECONDS + READY_TIMEOUT))
while true; do
  if ! kill -0 "$server" 2>/dev/null; then
    status=0
    wait "$server" || status=$?
    echo "The npm app exited before readiness (exit $status). Check the start script and fixture setup." >&2
    exit 1
  fi
  if (( SECONDS >= deadline )); then
    echo "Readiness timed out. Expected HTTP 200 without redirects, last HTTP status ${status:-unavailable}." >&2
    exit 1
  fi
  status=$(curl --noproxy '*' --globoff --silent --max-time 2 --output /dev/null \
    --write-out '%{http_code}' "$APP_URL$READY_PATH" || true)
  [[ "$status" == 200 ]] && break
  sleep 1
done

# Bash defers traps while running a foreground command. Wait for a background
# child so cancellation reaches both the verifier and the app promptly.
code=0
timeout --foreground --kill-after=5s "${VERIFY_TIMEOUT}s" \
  "$GITHUB_ACTION_PATH/../bin/browsey" "${args[@]}" >"$root/result.json" &
verifier=$!
wait "$verifier" || code=$?
verifier=''
if (( code == 124 || code == 137 )); then
  echo "Verification timed out. Reconcile any submitted changes before retrying." >&2
  exit 1
fi
if [[ ! -s "$root/result.json" || "$code" -gt 1 ]]; then
  echo "Browsey returned no usable verdict. Check startup and suite validation." >&2
  exit 1
fi
node "$GITHUB_ACTION_PATH/report.mjs" "$root" "$code"
if ! kill -0 "$server" 2>/dev/null; then
  echo "The app exited during verification." >&2
  exit 1
fi
exit "$code"
