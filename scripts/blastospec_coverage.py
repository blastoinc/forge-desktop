#!/usr/bin/env python3
"""BlastoSpec coverage check. Reads .blastospec files by default and still reads .json specs.

Usage: python3 scripts/blastospec_coverage.py [--root DIR] [--repos DIR] [--report FILE] [--json]
Each check is off, warn or required. Defaults are warn.
"""
import json
import os
import re
import sys
from pathlib import Path

CHECKS = ["coverage_check", "require_spec", "cross_repo", "scheduled_review", "pr_reminder"]
LEVELS = ["off", "warn", "required"]
SETTINGS_FILE = "blastospec.enforcement.json"
SKIP_DIRS = {".git", "node_modules", "vendor", "target", "build", "dist", "dist-app", "out", "coverage", ".dart_tool", ".build", "Pods", "spec", "docs", "test", "tests", "__pycache__", ".wrangler", "examples", "verification", ".github", "benchmarks"}
SOURCE_EXT = {".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".dart", ".rs", ".swift", ".kt", ".blasto"}
METHODS = "GET|POST|PUT|PATCH|DELETE|WS|HEAD|OPTIONS"
CORE_SSO_PATHS = {"/.well-known/openid-configuration", "/authorize", "/token", "/logout"}
QUOTE = "[\"'\x60]"
INTERP = r"\$(?:\w+|\{(?:[^{}]|\{[^}]*\})*\})"
BRACED = r"\$\{(?:[^{}]|\{[^}]*\})*\}"
# Every quoted path in Blasto source, with the decorator, method or prefix context around it.
BLASTO_ROUTE = re.compile(
    r"(?:(?P<starts>\b(?:startsWith|stripPrefix)\(\s*)|(?P<equals>==\s*)|@(?P<decorator>" + METHODS + r")\(\s*)?"
    + QUOTE + "(?:(?P<method>" + METHODS + r") )?(?P<path>/(?:" + BRACED + r"|[^\"'\x60\s$]|\$(?!\{))*)" + QUOTE
    + r"(?:(?P<joined>\s*\+)|(?P<matched>\s*(?:==|=>|\|(?!\|))))?")
BLASTO_TOKEN = re.compile(r"\"(?:\\.|[^\"\\\n])*\"|'(?:\\.|[^'\\\n])*'|\x60(?:\\.|[^\x60\\])*\x60|//[^\n]*|/\*.*?\*/", re.S)


def arg(name, fallback=None):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else fallback


def read(path):
    try:
        return Path(path).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None


def settings(root):
    result = {k: "warn" for k in CHECKS}
    problems = []
    text = read(root / SETTINGS_FILE)
    if text is not None:
        try:
            data = json.loads(text)
            for key in CHECKS:
                if key in data:
                    if data[key] in LEVELS:
                        result[key] = data[key]
                    else:
                        problems.append(f"{SETTINGS_FILE}: {key} must be off, warn or required")
        except ValueError:
            problems.append(f"{SETTINGS_FILE} is not valid JSON")
    # Repository variables on GitHub, Bitbucket and Origin override the file when set.
    for key in CHECKS:
        value = os.environ.get("BLASTOSPEC_" + key.upper(), "").strip().lower()
        if not value:
            continue
        if value in LEVELS:
            result[key] = value
        else:
            problems.append(f"BLASTOSPEC_{key.upper()} must be off, warn or required")
    return result, problems


def walk(root):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            if Path(name).suffix in SOURCE_EXT and not re.search(r"\.(test|spec)\.([cm]?[jt]s|blasto)$|_test\.(dart|blasto)$|^test[-_]", name):
                yield Path(dirpath) / name


def spec_files(root):
    spec = root / "spec"
    found = []
    if spec.is_dir():
        for p in sorted(spec.rglob("*")):
            if not p.is_file():
                continue
            if p.name.endswith(".blastospec"):
                found.append(p)
            elif p.name.endswith(".json") and not re.search(r"(results|proposal|candidate)[^/]*\.json$", p.name):
                found.append(p)
    names = set(found)
    # Prefer name.blastospec over name.json when both exist.
    return [p for p in found if not (p.name.endswith(".json") and p.with_suffix(".blastospec") in names)]


def norm(p):
    p = p.split("?")[0]
    p = re.sub(r"\$\{(?:[^{}]|\{[^}]*\})*\}|\$[A-Za-z_][\w.]*|:[A-Za-z_]\w*|\{[^}]*\}|<[^>]*>", "{}", p)
    return p.rstrip("/") or "/"


def spec_paths(text):
    paths = {norm(m) for m in re.findall(r"/(?:api|v1)/[A-Za-z0-9_/:{}$.-]*", text)}
    # Core also declares OpenID routes outside the /api namespace.
    paths.update(norm(p) for p in re.findall(r'"path"\s*:\s*"(/[^"]*)"', text))
    for m in re.finditer(r"\b(?:" + METHODS + r") (/\S+)", text):
        paths.add(norm(m.group(1).strip("\"',")))
    return paths


def blasto_source(text):
    """Drop comments and inline test(...) assertions, which mention routes without serving them."""
    text = BLASTO_TOKEN.sub(lambda m: " " if m.group().startswith(("//", "/*")) else m.group(), text)
    return re.sub(r"^[ \t]*test\(.*$", "", text, flags=re.M)


def blasto_routes(text):
    """Yield (method, path, declared). A path ending in * is a prefix, such as "/x/" + id.

    Covers @GET("/x"), match arms, == and === on either side, startsWith("/x/"), "GET /x"
    and client calls. Decorators and "METHOD /path" strings declare a route in any namespace.
    """
    for m in BLASTO_ROUTE.finditer(blasto_source(text)):
        method = m["decorator"] or m["method"] or ""
        p = re.sub(BRACED, "{}", m["path"]).rstrip("\\")
        exact = method or m["equals"] or m["matched"]
        if m["starts"] or (p.endswith("/") and (m["joined"] or not exact)):
            p += "*"
        yield method, p, bool(method)


def listed(path, paths):
    if not path.endswith("*"):
        return path in paths
    prefix = path[:-1]
    return any(p == prefix or p.startswith(prefix.rstrip("/") + "/") for p in paths)


def code_routes(root):
    routes = {}
    for file in walk(root):
        text = read(file) or ""
        rel = str(file.relative_to(root))
        dart = file.suffix == ".dart"

        def add(method, p, declared=False):
            full = p
            if dart and not re.match(r"^/(api|v1)/", full):
                full = "/api" + full
            if not declared and not re.match(r"^/(api|v1)/", full) and full not in CORE_SSO_PATHS:
                return
            key = (method + " " if method else "") + norm(full)
            routes.setdefault(key, rel)

        if file.suffix == ".blasto":
            for route in blasto_routes(text):
                add(*route)
            continue
        for m in re.finditer(QUOTE + "(" + METHODS + r") (/(?:api|v1)/[^\"'\x60\s]*)", text):
            add(m.group(1), m.group(2))
        for m in re.finditer(r"(?:pathname|path|url\.pathname)\s*===?\s*[\"'](/(?:api|v1)/[^\"']*)[\"']", text):
            add("", m.group(1))
        if file.suffix == ".js":
            for m in re.finditer(QUOTE + r"(/[^\x22'\x60\s]*)" + QUOTE, text):
                add("", m.group(1))
        if dart:
            pattern = r"(?:request|_call|_list)\(\s*(['\"])(/[A-Za-z](?:[^'\"$]|" + INTERP + r")*)\1([^)]*)"
            for m in re.finditer(pattern, text):
                explicit = re.search(r"method:\s*'([A-Z]+)'", m.group(3))
                add(explicit.group(1) if explicit else ("POST" if re.search(r"\bdata:", m.group(3)) else "GET"), m.group(2))
    return routes

def cli_commands(root):
    commands = set()
    for file in walk(root):
        if file.suffix not in (".rs", ".blasto"):
            continue
        text = read(file) or ""
        if file.suffix == ".blasto":
            text = blasto_source(text)
        for m in re.finditer(r"^ {2}blasto ([a-z][a-z-]*(?: [a-z][a-z-]*)?)", text, re.M):
            if all(len(w) >= 2 for w in m.group(1).split(" ")):
                commands.add("blasto " + m.group(1))
    return commands


def screens(root):
    found = {}
    lib = root / "lib"
    if lib.is_dir():
        for f in sorted(lib.iterdir()):
            if re.search(r"(screen|page|view)s?\.dart$", f.name):
                found["lib/" + f.name] = f.stem.replace("_", " ")
    for pub in ["public", "website/public", "web", "src/renderer"]:
        base = root / pub
        if base.is_dir():
            for f in sorted(base.rglob("*.html")):
                found[f.relative_to(root).as_posix()] = f.name
    for f in sorted(walk(root)):
        if re.search(r"(^|[-_.])(screen|page|view)s?\.blasto$", f.name):
            found[f.relative_to(root).as_posix()] = f.name
    return found


def consumed(files):
    out = []
    for f in files:
        try:
            data = json.loads(read(f) or "")
        except ValueError:
            continue
        if not isinstance(data, dict):
            continue
        for c in data.get("consumes") or []:
            if not isinstance(c, dict):
                continue
            for e in (c.get("required_endpoints") or []) + (c.get("optional_endpoints") or []):
                if isinstance(e, dict) and e.get("path"):
                    out.append((c.get("service"), e.get("method", ""), e["path"]))
    return out


def find_repo(repos_dir, name):
    if not repos_dir or not name:
        return None
    for candidate in [name, "blasto-" + name, re.sub(r"^blasto-", "", name)]:
        d = Path(repos_dir) / candidate
        if (d / "spec").is_dir():
            return d
    return None


def run(root, repos_dir):
    level, problems = settings(root)
    findings = {k: [] for k in CHECKS}
    notes = list(problems)
    specs = spec_files(root)
    text = "\n".join(read(f) or "" for f in specs)

    if level["require_spec"] != "off":
        service = root / "spec" / "service.blastospec"
        try:
            data = json.loads(read(service) or "")
            if (data.get("version"), data.get("service"), data.get("repo")) != (
                5, "app-quick-desktop", "blastoinc/app-quick-desktop"
            ):
                findings["require_spec"].append("Unexpected Quick Desktop service metadata.")
        except (ValueError, AttributeError):
            findings["require_spec"].append("A valid spec/service.blastospec is required.")
        if not specs:
            findings["require_spec"].append("No BlastoSpec file found under spec/ (.blastospec or .json).")
        for doc in ["CLAUDE.md", "AGENTS.md"]:
            doc_text = read(root / doc)
            if doc_text is None:
                findings["require_spec"].append(f"{doc} is missing.")
                continue
            pointed = any(f.relative_to(root).as_posix() in doc_text or f.name in doc_text for f in specs)
            if not pointed and specs and re.search(r"spec/[^\s)\x60]*\.(blastospec|json)", doc_text):
                pointed = True
            if not pointed:
                findings["require_spec"].append(f"{doc} does not point at the repo's BlastoSpec.")

    if (level["coverage_check"] != "off" or level["scheduled_review"] != "off") and specs:
        gaps = []
        paths = spec_paths(text)
        for route, file in code_routes(root).items():
            p = route.split(" ")[-1]
            if not listed(p, paths):
                gaps.append(f"{route} ({file}) is not listed in the BlastoSpec.")
        lower = text.lower()
        for cmd in sorted(cli_commands(root)):
            if cmd not in lower:
                gaps.append(f"CLI command '{cmd}' is not listed in the BlastoSpec.")
        for file, label in screens(root).items():
            if Path(file).name not in text and label.lower() not in lower:
                gaps.append(f"Screen {file} is not listed in the BlastoSpec.")
        if level["coverage_check"] != "off":
            findings["coverage_check"] += gaps
        if level["scheduled_review"] != "off":
            findings["scheduled_review"] += ["Drift: " + g for g in gaps]

    if level["cross_repo"] != "off":
        calls = consumed(specs)
        if not repos_dir:
            if calls:
                notes.append("cross_repo skipped: pass --repos DIR (or BLASTOSPEC_REPOS_DIR) with sibling checkouts.")
        else:
            missing = set()
            for service, method, p in calls:
                other = find_repo(repos_dir, service)
                if not other:
                    missing.add(str(service))
                    continue
                other_text = "\n".join(read(f) or "" for f in spec_files(other))
                if norm(p) not in spec_paths(other_text):
                    findings["cross_repo"].append(f"{method} {p} is called from this repo but {other.name} does not list it.")
            for service in sorted(missing):
                notes.append(f"cross_repo: no checkout found for service {service}.")

    if level["pr_reminder"] != "off":
        templates = [".github/pull_request_template.md", ".github/PULL_REQUEST_TEMPLATE.md", "docs/pull_request_template.md", "pull_request_template.md"]
        hit = next((t for t in (read(root / t) for t in templates) if t is not None), None)
        if hit is None:
            findings["pr_reminder"].append("No pull request template asks whether the BlastoSpec was updated.")
        elif not re.search("blastospec", hit, re.I):
            findings["pr_reminder"].append("The pull request template does not ask whether the BlastoSpec was updated.")
    return level, findings, notes


def main():
    root = Path(arg("--root", ".")).resolve()
    repos_dir = arg("--repos", os.environ.get("BLASTOSPEC_REPOS_DIR", ""))
    level, findings, notes = run(root, repos_dir)
    lines, fail = [], False
    for key in CHECKS:
        items, lvl = findings[key], level[key]
        if lvl == "off":
            lines.append(f"{key}: off")
        elif not items:
            lines.append(f"{key}: ok ({lvl})")
        else:
            fail = fail or lvl == "required"
            lines.append(f"{key}: {len(items)} {'failure(s)' if lvl == 'required' else 'warning(s)'}")
            lines += [f"  {'error' if lvl == 'required' else 'warning'}: {i}" for i in items]
    lines += [f"note: {n}" for n in notes]
    output = "\n".join(lines)
    print(json.dumps({"level": level, "findings": findings, "notes": notes, "fail": fail}, indent=2) if "--json" in sys.argv else output)
    report = arg("--report")
    if report:
        Path(report).write_text("# BlastoSpec drift report\n\n\x60\x60\x60\n" + output + "\n\x60\x60\x60\n", encoding="utf-8")
    if os.environ.get("GITHUB_ACTIONS"):
        for key in CHECKS:
            for item in findings[key]:
                print(f"::{'error' if level[key] == 'required' else 'warning'} title=BlastoSpec {key}::{item}")
    return 1 if fail else 0


if __name__ == "__main__":
    sys.exit(main())
