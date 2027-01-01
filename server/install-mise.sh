#!/bin/bash
# Linux x86_64, used by opt-in hosts and CI. Never run mise as root.
set -euo pipefail
version=2026.10.4
# https://github.com/jdx/mise/releases/download/v2026.10.4/SHASUMS256.txt (linux-x64)
digest=2b8ce21f550872807bcaabf45b6bc5c64bfbd6dc3bf49dd4e67de700ef3ceb75
bin=${1:?expected an existing bin directory}
verified() { printf '%s  %s\n' "$digest" "$1" | sha256sum --check --status; }
if [ -x "$bin/mise" ] && verified "$bin/mise"; then exit 0; fi

# Only replace a previous installation after the whole download verifies.
tmp=$(mktemp "$bin/.mise.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
curl -fsSL --retry 3 "https://github.com/jdx/mise/releases/download/v$version/mise-v$version-linux-x64" -o "$tmp"
verified "$tmp" || { echo 'mise checksum mismatch' >&2; exit 1; }
chmod 0755 "$tmp"
mv -fT "$tmp" "$bin/mise"
