#!/usr/bin/env bash
# Build the /docs site for a self-hosted server.
#
#   build.sh [<path-to-site-repo> [<output-dir>]]
#
#   <path-to-site-repo>  a checkout (or plain copy) of bigbangsmugglers.com; the
#                        player guide is mounted from its content/guide. Default:
#                        $BBS_SITE_REPO, else ~/git/bigbangsmugglers.com, else
#                        ~/git/private/bigbangsmugglers.com.
#   <output-dir>         where the static site is written (it is emptied first).
#                        Default: ./public next to this script.
#
# Environment:
#   HUGO           the Hugo binary to use (default: `hugo` on PATH). Its version
#                  must match .hugo-version in major.minor. get-hugo.sh fetches it.
#   BBS_DOCS_SRC   the folder holding design/, sysop/ and api/ (default:
#                  docs/selfhost in this repo).
#
# Fails when the guide is not found, when Hugo is the wrong version, and on any
# Hugo warning. It never builds a site without the guide.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
die() { echo "docs-site build: $*" >&2; exit 1; }

# --- inputs -----------------------------------------------------------------
site="${1:-${BBS_SITE_REPO:-}}"
if [ -z "$site" ]; then
  for candidate in "$HOME/git/bigbangsmugglers.com" "$HOME/git/private/bigbangsmugglers.com"; do
    if [ -d "$candidate" ]; then site="$candidate"; break; fi
  done
fi
[ -n "$site" ] || die "no site repo given. Pass the path to a bigbangsmugglers.com checkout as the first argument or set BBS_SITE_REPO."
[ -d "$site" ] || die "site repo not found: $site"
site="$(cd "$site" && pwd)"

out="${2:-$here/public}"
docs_src="${BBS_DOCS_SRC:-$here/../../../docs/selfhost}"
[ -d "$docs_src" ] || die "docs source folder not found: $docs_src"
docs_src="$(cd "$docs_src" && pwd)"

for f in content/guide/_index.md content/guide/getting-started.md data/guide.yaml; do
  [ -f "$site/$f" ] || die "player guide not found: $site/$f is missing. Is $site a bigbangsmugglers.com checkout?"
done
guide_pages="$(find "$site/content/guide" -maxdepth 1 -name '*.md' ! -name '_index.md' | wc -l)"
[ "$guide_pages" -ge 2 ] || die "player guide at $site/content/guide has no pages"
for d in design sysop api; do
  [ -f "$docs_src/$d/_index.md" ] || die "section source not found: $docs_src/$d/_index.md"
done
for p in "$site" "$docs_src" "$here" "$out"; do
  case "$p" in *"'"*) die "path contains a single quote, which the generated config cannot carry: $p" ;; esac
done

# --- Hugo, pinned -----------------------------------------------------------
hugo="${HUGO:-hugo}"
command -v "$hugo" >/dev/null 2>&1 || die "Hugo not found ('$hugo'). Run get-hugo.sh <dir> and set HUGO=<dir>/hugo."
want="$(tr -d '[:space:]' < "$here/.hugo-version")"
have="$("$hugo" version | sed -n 's/^hugo v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p')"
[ -n "$have" ] || die "could not read the version of '$hugo'"
[ "${have%.*}" = "${want%.*}" ] || die "Hugo $have found, but this project is pinned to $want (.hugo-version). A different major.minor is refused."

# --- mounts -----------------------------------------------------------------
# Hugo takes the first mount that has a file, so the overrides folder goes
# before the site repo's guide: a file there replaces the guide file of the
# same name and nothing else.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat > "$work/mounts.toml" <<EOF
[module]
[[module.mounts]]
  source = '$here/content'
  target = 'content'
[[module.mounts]]
  source = '$here/overrides/guide'
  target = 'content/guide'
[[module.mounts]]
  source = '$site/content/guide'
  target = 'content/guide'
[[module.mounts]]
  source = '$docs_src/design'
  target = 'content/design'
[[module.mounts]]
  source = '$docs_src/sysop'
  target = 'content/sysop'
[[module.mounts]]
  source = '$docs_src/api'
  target = 'content/api'
[[module.mounts]]
  source = '$site/data/guide.yaml'
  target = 'data/guide.yaml'
[[module.mounts]]
  source = '$here/layouts'
  target = 'layouts'
[[module.mounts]]
  source = '$here/assets'
  target = 'assets'
EOF

# --- build ------------------------------------------------------------------
mkdir -p "$out"
log="$work/hugo.log"
set +e
"$hugo" --source "$here" \
  --config "$here/hugo.toml,$work/mounts.toml" \
  --destination "$out" --cleanDestinationDir \
  --cacheDir "$work/cache" --noBuildLock \
  --logLevel info >"$log" 2>&1
status=$?
set -e
grep -vE '^INFO ' "$log" || true
[ "$status" -eq 0 ] || die "Hugo failed (exit $status)"
if grep -qE '^(WARN|ERROR) ' "$log"; then
  die "Hugo reported warnings; they are treated as errors"
fi

# Proof that the guide is in the output and the override took effect.
[ -f "$out/guide/getting-started/index.html" ] || die "the guide is missing from the output"
built="$(find "$out/guide" -mindepth 2 -name index.html | wc -l)"
[ "$built" -eq "$guide_pages" ] || die "the site repo has $guide_pages guide pages but $built were built"

echo "docs-site: built with Hugo $have into $out (guide from $site, $built guide pages)"
