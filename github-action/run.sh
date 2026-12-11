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

# npm may leave a shell and a server behind. Give them a process group that
# belongs only to this invocation, including when the job is cancelled.
stop_app() {
  trap - EXIT INT TERM
  kill -TERM -- "-$server" 2>/dev/null || true
  for _ in {1..30}; do
    kill -0 -- "-$server" 2>/dev/null || break
    sleep 0.1
  done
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
trap stop_app EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
deadline=$((SECONDS + 60))
while true; do
  if ! kill -0 "$server" 2>/dev/null; then
    echo "The npm app exited before readiness. Check the start script and fixture setup." >&2
    exit 1
  fi
  if (( SECONDS >= deadline )); then
    echo "Readiness timed out. The endpoint must return HTTP 200 without a redirect." >&2
    exit 1
  fi
  status=$(curl --noproxy '*' --globoff --silent --max-time 2 --output /dev/null \
    --write-out '%{http_code}' "$APP_URL$READY_PATH" || true)
  [[ "$status" == 200 ]] && break
  sleep 1
done

# The exit status is authoritative. A pipe or an upload must never hide it.
code=0
"$GITHUB_ACTION_PATH/../bin/browsey" verify "$SUITES" --require-outcome --brief >"$root/result.json" || code=$?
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
