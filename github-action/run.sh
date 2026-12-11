#!/usr/bin/env bash
# Run on a fresh GitHub-hosted Ubuntu runner. Keep traces, auth state and
# the verification report in separate directories outside checkout.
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

args=(verify "$SUITES" --target-origin "$APP_URL" --require-outcome --brief --expected-suites "$EXPECTED_SUITES")
[[ "$ALLOW_IGNORES" == true ]] || args+=(--no-ignores)
# Use a fresh socket directory so a cancelled job never targets another job.
export AGENT_BROWSER_SOCKET_DIR="$root/sockets"
mkdir "$AGENT_BROWSER_SOCKET_DIR"
server=''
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
    return 1
  fi
  wait "$server" 2>/dev/null || true
}

# An application can print secrets or flood the disk. Drain the stream and
# at EOF reduce its final 8 KiB to one known error name. This hint is optional
# and cannot influence the verdict. Never write arbitrary app output to disk.
app_errors='EADDRINUSE|EACCES|ENOENT|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND'
capture_app_error() {
  tail -c 8192 | LC_ALL=C grep -aEow "$app_errors" | tail -n 1 >"$root/app-error" || true
}

# The launcher can fail before a browser exists or after it passed. Publish
# one verdict after teardown, with a phase and a fixed diagnostic in either case.
# Only static strings, allowlisted names and numeric values may enter the summary.
finish() {
  local code=$1 phase=${2:-} message=${3:-}
  if [[ -n "$server" ]] && ! stop_children; then
    code=1
    phase=teardown
    message="The app failed to shut down gracefully after 3s. $message"
  fi
  local hint
  if [[ -n "$phase" && -f "$root/app-error" && ! -L "$root/app-error" ]] &&
     IFS= read -r -n 32 hint <"$root/app-error" && [[ "$hint" =~ ^($app_errors)$ ]]; then
    message="$message The app logged $hint."
  fi
  node "$GITHUB_ACTION_PATH/report.mjs" "$root" "$code" "$phase" "$message" "$SECONDS"
  exit "$code"
}

# Never accept an unrelated process already listening on the configured port.
if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
  finish 1 startup "The configured app port is already in use. Choose an unused app-url port."
fi
setsid npm run --silent "$START_SCRIPT" > >(capture_app_error) 2>&1 &
server=$!
trap stop_children EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
deadline=$((SECONDS + READY_TIMEOUT))
while true; do
  if ! kill -0 "$server" 2>/dev/null; then
    status=0
    wait "$server" || status=$?
    finish 1 startup "The npm app exited before readiness (exit $status). Check the start script and fixture setup."
  fi
  if (( SECONDS >= deadline )); then
    finish 1 readiness "Readiness timed out. Expected HTTP 200 without redirects, last HTTP status ${status:-unavailable}."
  fi
  # curl can print 200 for a response whose body timed out or was truncated.
  if status=$(curl --noproxy '*' --globoff --silent --max-time 2 --output /dev/null \
    --write-out '%{http_code}' "$APP_URL$READY_PATH"); then
    [[ "$status" == 200 ]] && break
  else
    status="${status:-000} (incomplete transfer)"
  fi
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
if (( code == 124 )); then
  finish 1 verification "Verification timed out after ${VERIFY_TIMEOUT}s. Reconcile any submitted changes before retrying."
elif (( code == 137 )); then
  finish 1 verification "Verification was killed. Check timeout and runner memory limits. Reconcile any submitted changes before retrying."
elif [[ ! -s "$root/result.json" || "$code" -gt 1 ]]; then
  finish 1 verification "Browsey returned no usable verdict (exit $code). Check startup and suite validation."
elif ! kill -0 "$server" 2>/dev/null; then
  finish 1 application "The app exited during verification. Check the foreground server and fixture lifetime."
fi
finish "$code"
