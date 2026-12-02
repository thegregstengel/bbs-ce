#!/usr/bin/env bash
# Build the docs site and check the result. One command, no arguments needed
# when the site repo is where AGENTS.md says sibling checkouts live.
#
#   check.sh [<path-to-site-repo>]
#
# What it does:
#   1. finds Hugo ($HUGO, else `hugo` on PATH when it is the pinned version, else
#      downloads the pinned release with get-hugo.sh into a cache OUTSIDE the
#      repo: ${XDG_CACHE_HOME:-~/.cache}/bbs-docs-site/);
#   2. checks the site repo is at the commit in SITE_REF (when it is a git
#      checkout) and that the overridden guide files have not changed upstream;
#   3. runs build.sh into a temporary folder (fails on any Hugo warning);
#   4. runs tools/check_output.py on it: internal links, no external assets,
#      banner / title / override assertions, page counts.
#
# BBS_SITE_REF_CHECK=off skips the commit comparison (to try a newer guide).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
die() { echo "docs-site check: $*" >&2; exit 1; }

site="${1:-${BBS_SITE_REPO:-}}"
if [ -z "$site" ]; then
  for candidate in "$HOME/git/bigbangsmugglers.com" "$HOME/git/private/bigbangsmugglers.com"; do
    if [ -d "$candidate" ]; then site="$candidate"; break; fi
  done
fi
[ -n "$site" ] && [ -d "$site" ] || die "site repo not found. Pass the path to a bigbangsmugglers.com checkout or set BBS_SITE_REPO."
site="$(cd "$site" && pwd)"
docs_src="$(cd "${BBS_DOCS_SRC:-$here/../../../docs/selfhost}" && pwd)"

# --- Hugo -------------------------------------------------------------------
want="$(tr -d '[:space:]' < "$here/.hugo-version")"
if [ -z "${HUGO:-}" ]; then
  if command -v hugo >/dev/null 2>&1 && hugo version | grep -q "^hugo v${want%.*}\."; then
    HUGO="$(command -v hugo)"
  else
    cache="${XDG_CACHE_HOME:-$HOME/.cache}/bbs-docs-site/hugo-$want"
    [ -x "$cache/hugo" ] || "$here/get-hugo.sh" "$cache" >/dev/null
    HUGO="$cache/hugo"
  fi
fi
export HUGO

# --- the guide we are building against ---------------------------------------
pinned="$(tr -d '[:space:]' < "$here/SITE_REF")"
if [ "${BBS_SITE_REF_CHECK:-on}" = off ]; then
  echo "site repo: commit check skipped (BBS_SITE_REF_CHECK=off)"
elif [ -e "$site/.git" ] && head_ref="$(git -C "$site" rev-parse HEAD 2>/dev/null)"; then
  [ "$head_ref" = "$pinned" ] || die "site repo is at $head_ref but SITE_REF pins $pinned. Check out the pinned commit, or update SITE_REF after checking the guide (BBS_SITE_REF_CHECK=off to try it)."
  if [ -n "$(git -C "$site" status --porcelain -- content/guide data/guide.yaml)" ]; then
    die "site repo has uncommitted changes under content/guide or data/guide.yaml"
  fi
  echo "site repo: at the pinned commit $pinned"
else
  echo "site repo: not a git checkout, cannot compare with SITE_REF ($pinned)"
fi

while read -r sum name; do
  case "$sum" in ''|'#'*) continue ;; esac
  [ -f "$here/overrides/guide/$name" ] || die "overrides/UPSTREAM_SHA256 lists $name but overrides/guide/$name does not exist"
  [ -f "$site/content/guide/$name" ] || die "overrides/guide/$name replaces a file the site repo no longer has"
  actual="$(sha256sum "$site/content/guide/$name" | cut -d' ' -f1)"
  [ "$actual" = "$sum" ] || die "the site repo's content/guide/$name changed since overrides/guide/$name was written. Carry the change into the override, then update overrides/UPSTREAM_SHA256."
done < "$here/overrides/UPSTREAM_SHA256"
for f in "$here"/overrides/guide/*.md; do
  grep -q "  $(basename "$f")\$" "$here/overrides/UPSTREAM_SHA256" || die "overrides/guide/$(basename "$f") has no line in overrides/UPSTREAM_SHA256"
done

# --- build + check ------------------------------------------------------------
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
"$here/build.sh" "$site" "$work/docs"
python3 "$here/tools/check_output.py" "$work/docs" "$site" "$docs_src" "$here"
