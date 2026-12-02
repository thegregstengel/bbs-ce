#!/usr/bin/env python3
"""Checks on the built /docs site. Standard library only.

  check_output.py <output-dir> <site-repo> <docs-src> <project-dir>

<output-dir> is the folder build.sh wrote; it is treated as being served at
/docs/. Exits 1 and lists every problem when a check fails:

  1. every internal link (and its #fragment) resolves to a file in the output;
  2. nothing is loaded from another host: no http(s) or protocol-relative URL
     in any src / srcset / poster / data / action, on any <link>, in any CSS
     url() or @import, and no <script>, <iframe> or <base> at all;
  3. outbound <a> links are listed, and none goes to an official-service host;
  4. every guide page carries the banner; every guide and design source file
     has a page; every design page has one <h1> holding its front-matter title;
     the number-source comments of the design pages are not visible text;
     the overridden getting-started page does not name the official service.
"""
import os
import re
import sys
import tomllib
from html.parser import HTMLParser
from urllib.parse import unquote, urljoin, urlsplit

PREFIX = "/docs/"
# The only links allowed to leave /docs/ on the same host: the game itself.
ALLOWED_OUTSIDE = {"/"}
GETTING_STARTED_FORBIDDEN = ["play.bigbangsmugglers.com", "Play Store", "Google Play"]
URL_ATTRS = {"src", "poster", "data", "action", "formaction", "background", "manifest"}
CSS_URL = re.compile(r"url\(\s*['\"]?([^'\")\s]+)|@import\s+['\"]([^'\"]+)", re.I)


class Page(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.ids = set()
        self.anchors = []      # href of every <a>
        self.assets = []       # (what, url) for everything a browser would fetch
        self.banned = []       # tags that must not appear at all
        self.h1 = []           # text of each <h1>
        self.text = []         # visible text
        self.comments = []
        self.css = []
        self.official_spans = []
        self._stack = []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        self._stack.append(tag)
        if a.get("id"):
            self.ids.add(a["id"])
        if tag == "a":
            if a.get("name"):
                self.ids.add(a["name"])
            if a.get("href") is not None:
                self.anchors.append(a["href"])
        elif tag == "link" and a.get("href") is not None:
            self.assets.append(("<link href>", a["href"]))
        if tag in ("script", "iframe", "base", "object", "embed"):
            self.banned.append(tag)
        for name in URL_ATTRS:
            if a.get(name):
                self.assets.append((f"<{tag} {name}>", a[name]))
        if a.get("srcset"):
            for part in a["srcset"].split(","):
                if part.strip():
                    self.assets.append((f"<{tag} srcset>", part.split()[0]))
        if a.get("style"):
            self.css.append(a["style"])
        if tag == "h1":
            self.h1.append("")
        if a.get("data-official-link"):
            self.official_spans.append(a["data-official-link"])

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if tag in self._stack:
            while self._stack and self._stack.pop() != tag:
                pass

    def handle_data(self, data):
        if "style" in self._stack:
            self.css.append(data)
            return
        if "h1" in self._stack and self.h1:
            self.h1[-1] += data
        self.text.append(data)

    def handle_comment(self, data):
        self.comments.append(data)


def is_external(url):
    return bool(re.match(r"^([a-z][a-z0-9+.-]*:)?//", url, re.I))


def front_matter_title(path):
    with open(path, encoding="utf-8") as f:
        head = f.read().split("---", 2)
    m = re.search(r'^title:\s*(.+?)\s*$', head[1] if len(head) > 2 else "", re.M)
    if not m:
        return None
    return m.group(1).strip().strip('"').strip("'")


def md_pages(folder):
    return sorted(f[:-3] for f in os.listdir(folder) if f.endswith(".md") and f != "_index.md")


def main():
    out, site, docs_src, project = (os.path.abspath(p) for p in sys.argv[1:5])
    with open(os.path.join(project, "hugo.toml"), "rb") as f:
        params = tomllib.load(f)["params"]
    banner = params["guideBanner"]
    official = [h.lower() for h in params["officialHosts"]]
    problems = []

    pages = {}
    for root, _dirs, files in os.walk(out):
        for name in files:
            full = os.path.join(root, name)
            rel = os.path.relpath(full, out).replace(os.sep, "/")
            if name.endswith(".html"):
                p = Page()
                with open(full, encoding="utf-8") as f:
                    p.feed(f.read())
                pages[rel] = p
            elif name.endswith(".css"):
                with open(full, encoding="utf-8") as f:
                    for m in CSS_URL.finditer(f.read()):
                        url = m.group(1) or m.group(2)
                        if is_external(url):
                            problems.append(f"{rel}: CSS loads {url}")
    if "index.html" not in pages:
        sys.exit(f"check: no index.html in {out}")

    def resolve(page_rel, href):
        """Internal href -> (file relative to out, fragment), or an error string."""
        page_url = PREFIX + (page_rel[: -len("index.html")] if page_rel.endswith("index.html") else page_rel)
        parts = urlsplit(urljoin(page_url, href))
        path = unquote(parts.path)
        if not path.startswith(PREFIX):
            if path in ALLOWED_OUTSIDE and not parts.fragment:
                return None, None
            return f"leaves {PREFIX}: {href}", None
        rel = path[len(PREFIX):]
        if rel == "" or rel.endswith("/"):
            rel += "index.html"
        elif not os.path.isfile(os.path.join(out, rel)) and os.path.isfile(os.path.join(out, rel, "index.html")):
            return f"needs a trailing slash to work on a plain static server: {href}", None
        if not os.path.isfile(os.path.join(out, rel)):
            return f"no such file in the output: {href}", None
        return rel, parts.fragment

    outbound = {}
    internal_links = 0
    for rel, p in sorted(pages.items()):
        for tag in p.banned:
            problems.append(f"{rel}: <{tag}> is not allowed")
        for what, url in p.assets:
            if is_external(url):
                problems.append(f"{rel}: {what} loads from another host: {url}")
            elif not url.startswith("data:"):
                target, fragment = resolve(rel, url)
                if target is not None and fragment is None:
                    problems.append(f"{rel}: {what} {target}")
        for css in p.css:
            for m in CSS_URL.finditer(css):
                url = m.group(1) or m.group(2)
                if not url.startswith("data:"):
                    problems.append(f"{rel}: inline CSS loads {url}")
        for href in p.anchors:
            if is_external(href):
                host = (urlsplit(href).hostname or "").lower()
                outbound.setdefault(href, []).append(rel)
                if any(host == h or host.endswith("." + h) for h in official):
                    problems.append(f"{rel}: link to the official service was not neutralised: {href}")
                continue
            if re.match(r"^[a-z][a-z0-9+.-]*:", href, re.I):
                outbound.setdefault(href, []).append(rel)  # mailto: and the like
                continue
            internal_links += 1
            target, fragment = resolve(rel, href)
            if target is None:
                continue
            if fragment is None:
                problems.append(f"{rel}: {target}")
                continue
            if fragment and target in pages and unquote(fragment) not in pages[target].ids:
                problems.append(f"{rel}: no #{fragment} on {target} (link {href})")
        visible = " ".join(p.text)
        if "<!--" in visible or "-->" in visible:
            problems.append(f"{rel}: an HTML comment is showing as text")
        if len(p.h1) != 1:
            problems.append(f"{rel}: has {len(p.h1)} <h1> elements, expected 1")

    # --- guide ---------------------------------------------------------------
    guide_src = md_pages(os.path.join(site, "content", "guide"))
    guide_out = sorted(r for r in pages if r.startswith("guide/"))
    for slug in guide_src:
        if f"guide/{slug}/index.html" not in pages:
            problems.append(f"guide page missing from the output: {slug}")
    for rel in guide_out:
        if banner not in " ".join(" ".join(pages[rel].text).split()):
            problems.append(f"{rel}: the standard-rules banner is missing")
    gs = pages.get("guide/getting-started/index.html")
    if gs:
        with open(os.path.join(out, "guide/getting-started/index.html"), encoding="utf-8") as f:
            raw = f.read()
        for needle in GETTING_STARTED_FORBIDDEN:
            if needle.lower() in raw.lower():
                problems.append(f"guide/getting-started/index.html: contains {needle!r}")
        if "sysop" not in raw:
            problems.append("guide/getting-started/index.html: is not the self-hosted version (no 'sysop')")

    # --- design --------------------------------------------------------------
    design_dir = os.path.join(docs_src, "design")
    source_comments = 0
    for slug in md_pages(design_dir) + ["_index"]:
        rel = "design/index.html" if slug == "_index" else f"design/{slug}/index.html"
        title = front_matter_title(os.path.join(design_dir, slug + ".md"))
        p = pages.get(rel)
        if p is None:
            problems.append(f"design page missing from the output: {slug}")
            continue
        if not title:
            problems.append(f"{slug}.md: no title in the front matter")
        elif [" ".join(h.split()) for h in p.h1] != [title]:
            problems.append(f"{rel}: <h1> is {p.h1!r}, expected the title {title!r}")
        if re.search(r"\bsource:\s*(apps|packages)/", " ".join(p.text)):
            problems.append(f"{rel}: a number-source comment is showing as text")
        source_comments += sum(1 for c in p.comments if c.strip().startswith("source:"))

    # --- report --------------------------------------------------------------
    print("pages per section:")
    counts = {"home": 1 if "index.html" in pages else 0}
    for rel in pages:
        if "/" in rel:
            counts[rel.split("/")[0]] = counts.get(rel.split("/")[0], 0) + 1
    for name, n in counts.items():
        note = " (section front page + pages)" if n > 1 else ""
        print(f"  {name:8} {n}{note}")
    print(f"  total    {len(pages)}")
    print(f"internal links checked: {internal_links} (with #fragments)")
    print(f"design number-source comments kept as HTML comments, none visible: {source_comments}")
    neutralised = sorted((h, rel) for rel, p in pages.items() for h in p.official_spans)
    print(f"official-service links turned into plain text by the link hook: {len(neutralised)}")
    for host, rel in neutralised:
        print(f"  {rel}: {host}")
    print(f"outbound links left in content: {len(outbound)}")
    for href, where in sorted(outbound.items()):
        print(f"  {href}  ({', '.join(sorted(set(where)))})")
    print("external assets (src, <link>, <script>, CSS url/@import): "
          + ("none" if not any("loads" in x or "not allowed" in x for x in problems) else "FOUND"))

    if problems:
        print(f"\nFAILED: {len(problems)} problem(s)")
        for line in problems:
            print("  " + line)
        sys.exit(1)
    print("\nall checks passed")


if __name__ == "__main__":
    main()
