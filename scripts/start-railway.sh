#!/usr/bin/env bash
set -euo pipefail

artifact_root="${BROWSEY_ARTIFACT_ROOT:-}"
if [[ -z "$artifact_root" || "$artifact_root" != /* ]]; then
  echo "BROWSEY_ARTIFACT_ROOT must be an absolute path." >&2
  exit 2
fi

mkdir -p "$artifact_root"

# Railway private DNS can be IPv6-only; Node's :: listener also accepts IPv4.
if [[ "$(id -u)" == "0" ]]; then
  chown pwuser:pwuser "$artifact_root"
  exec /usr/sbin/runuser -u pwuser -- \
    bash bin/browsey serve --host ::
fi

exec bash bin/browsey serve --host ::
