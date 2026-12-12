#!/bin/bash
# Run only from a trusted skill or reviewed checkout. The expected digest
# comes from the approved build record, never from files beside a download.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# == 2 && "$2" =~ ^[0-9a-f]{64}$ ]] || fail "Usage: bash unpack.sh ARCHIVE TRUSTED_SHA256"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) name=browsey-macos-arm64.zip ;;
  Darwin-x86_64) name=browsey-macos-x64.zip ;;
  Linux-aarch64) name=browsey-linux-arm64.tar.gz ;;
  Linux-x86_64) name=browsey-linux-x64.tar.gz ;;
  *) fail "No standalone build for this host." ;;
esac
[[ "${1##*/}" == "$name" ]] || fail "Expected $name for this host."
[[ -f "$1" && ! -L "$1" ]] || fail "Expected a regular archive file."

# Hash and extract the same private copy, even if the download is replaced.
# ditto retains macOS quarantine metadata. Never launch code from this step.
source_file=$1
[[ "$source_file" == /* ]] || source_file="$PWD/$source_file"
stage=$(mktemp -d "$PWD/browsey-XXXXXXXX")
copy="$stage/$name"
trap 'rm -f "$copy"; rmdir "$stage" 2>/dev/null || true' EXIT
if [[ "$name" == *.zip ]]; then
  ditto "$source_file" "$copy"
  actual=$(shasum -a 256 < "$copy")
else
  cp "$source_file" "$copy"
  actual=$(sha256sum < "$copy")
fi
[[ "${actual%% *}" == "$2" ]] || fail "SHA-256 mismatch. Stopped before extraction."
if [[ "$name" == *.zip ]]; then
  ditto -x -k "$copy" "$stage"
else
  tar -xzf "$copy" -C "$stage"
fi
[[ -x "$stage/Browsey/browsey" ]] || fail "Incomplete standalone build."
printf '%s\n' "$stage/Browsey"
