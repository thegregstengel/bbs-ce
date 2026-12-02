#!/usr/bin/env bash
# Fetch the pinned Hugo release and verify it.
#
#   get-hugo.sh <dest-dir>      # leaves <dest-dir>/hugo
#
# The version is .hugo-version; the archive must match the SHA-256 recorded in
# .hugo-checksums (taken from the release's published checksum file). Nothing is
# written inside the repo unless you point <dest-dir> there — do not commit it.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dest="${1:?usage: get-hugo.sh <dest-dir>}"
version="$(tr -d '[:space:]' < "$here/.hugo-version")"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) arch=linux-amd64 ;;
  Linux-aarch64 | Linux-arm64) arch=linux-arm64 ;;
  *) echo "get-hugo: no pinned checksum for $(uname -s)-$(uname -m); install Hugo $version yourself and set HUGO" >&2; exit 1 ;;
esac

archive="hugo_${version}_${arch}.tar.gz"
expected="$(awk -v f="$archive" '$2 == f { print $1 }' "$here/.hugo-checksums")"
[ -n "$expected" ] || { echo "get-hugo: $archive is not in .hugo-checksums" >&2; exit 1; }

mkdir -p "$dest"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/$archive" "https://github.com/gohugoio/hugo/releases/download/v${version}/${archive}"
echo "$expected  $tmp/$archive" | sha256sum -c - >/dev/null \
  || { echo "get-hugo: checksum mismatch for $archive" >&2; exit 1; }
tar -xzf "$tmp/$archive" -C "$dest" hugo
"$dest/hugo" version
