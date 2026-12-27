#!/usr/bin/env bash
# Build on the target OS and CPU. Users get this archive, never a script
# that locates arbitrary runtimes or installs dependencies on their machine.
set -euo pipefail
umask 022
root="$(cd "$(dirname "$0")/../.." && pwd -P)"
assets="$root/scripts/standalone"
output="${1:-$root/artifacts/standalone}"
mkdir -p "$output"
output="$(cd "$output" && pwd -P)"
work="$(mktemp -d "${TMPDIR:-/tmp}/browsey-pack-XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
platform="$(node -p 'process.platform + "-" + process.arch')"
case "$platform" in
  linux-x64|linux-arm64|darwin-x64|darwin-arm64) ;;
  *) echo "Unsupported build host: $platform" >&2; exit 1 ;;
esac

bundle="$work/Browsey"
runtime="$bundle/runtime"
modules="$runtime/node_modules"
mkdir -p "$runtime/bin" "$work/deps"
cp "$root/package.json" "$root/package-lock.json" "$work/deps/"
# Never ship the builder's node_modules, global npm configuration, Git files,
# user browser cache or a browser profile. npm pack is the product allowlist.
(cd "$work/deps" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --include=optional)
mv "$work/deps/node_modules" "$modules"
rm -f "$modules/.package-lock.json"
package="$(cd "$root" && npm pack --ignore-scripts --silent --pack-destination "$work")"
mkdir "$modules/browsey"
tar -xzf "$work/$package" --strip-components=1 -C "$modules/browsey"
native="$modules/agent-browser/bin/agent-browser-$platform"
test -f "$native"
for executable in "$modules"/agent-browser/bin/agent-browser-*; do
  [[ "$executable" == "$native" ]] || rm "$executable"
done
chmod 755 "$native"
node_bin="$(node -p 'process.execPath')"
cp "$node_bin" "$runtime/bin/node"
cp "$(dirname "$node_bin")/../LICENSE" "$runtime/NODE-LICENSE"
PLAYWRIGHT_BROWSERS_PATH="$work/playwright" node "$modules/playwright-core/cli.js" install --only-shell chromium

# Playwright uses a different executable name on Linux ARM.
shopt -s nullglob
shells=("$work"/playwright/chromium_headless_shell-*/*/chrome-headless-shell
        "$work"/playwright/chromium_headless_shell-*/*/headless_shell)
[[ ${#shells[@]} == 1 && -x "${shells[0]}" ]] || { echo 'Expected one headless Chromium.' >&2; exit 1; }
mv "$(dirname "${shells[0]}")" "$runtime/browser"
if [[ -x "$runtime/browser/headless_shell" ]]; then
  ln -s headless_shell "$runtime/browser/chrome-headless-shell"
fi

cp "$assets/browsey" "$bundle/browsey"
chmod 755 "$bundle/browsey"
cp "$assets/install.mjs" "$runtime/"
cp "$assets/README.txt" "$bundle/"
printf '%s-%s\n' "$(uname -s)" "$(uname -m)" > "$runtime/platform"
# A content ID allows separate builds with the same npm version to coexist.
# Distribute a separate SHA-256 for the final archive as the transport check.
(cd "$bundle" && find . -type f -print0 | LC_ALL=C xargs -0 shasum -a 256 | LC_ALL=C sort | shasum -a 256) > "$work/hash"
cut -d ' ' -f 1 "$work/hash" > "$runtime/build-id"
if [[ "$platform" == darwin-* ]]; then
  for name in Try Install; do
    action="demo"
    if [[ "$name" == Install ]]; then action="install"; fi
    printf '%s\n' '#!/bin/bash' "exec \"\$(dirname \"\$0\")/browsey\" $action" > "$bundle/$name Browsey.command"
    chmod 755 "$bundle/$name Browsey.command"
  done
  archive="browsey-${platform/darwin/macos}.zip"
  ditto -c -k --norsrc --keepParent "$bundle" "$work/$archive"
else
  archive="browsey-$platform.tar.gz"
  tar -czf "$work/$archive" -C "$work" Browsey
fi
mv "$work/$archive" "$output/$archive"
(cd "$output"; shasum -a 256 "$archive" > "$archive.sha256")
echo "Built $output/$archive"
