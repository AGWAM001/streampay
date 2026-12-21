#!/usr/bin/env python3
"""Dependency and SBOM diff gate for pull requests (issue #895).

`scripts/sbom_vex.py` answers "is the inventory we ship reviewed". This
script answers the reviewer's question: "what did this pull request change
in the dependency graph". It compares the lockfiles (or CycloneDX SBOMs) at
the merge-base against the ones at the PR head, classifies every change as
added / removed / upgraded / downgraded / renamed, direct or transitive,
flags licence changes, new install scripts and source changes, and applies
the gate rules in `security/sbom-diff-rules.json`.

High-risk changes (a new direct dependency, a downgrade, a new package with
install scripts) fail the gate until a maintainer applies the
acknowledgement label named in the rules file. Routine bumps only get the
summary. The summary is one sticky PR comment, posted by
`.github/workflows/sbom-diff-comment.yml` from the artifact this script
writes, because ci.yml itself runs with a read-only token (see the prcap
contract in scripts/check_ci_integrity.py). The same summary also lands in
the job summary and the full machine-readable diff in an artifact, so a
fork PR still gets the whole picture even if the comment cannot be posted.

The diff is a pure function of two inventories, so formatting-only lockfile
churn parses to the same inventory and reports "no dependency changes".

Local dry run against two revisions from git history:

    python3 scripts/sbom_diff.py --git-base HEAD~1 --git-head HEAD --dry-run

Exit status: 0 pass (or acknowledged, or dry run), 1 gate failure,
2 usage error.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import unquote

MARKER = "<!-- streampay:sbom-diff -->"
NO_CHANGES = "no dependency changes"
SCHEMA = "streampay.sbom-diff/v1"

# The ecosystems already inventoried by the SBOM gate
# (.github/workflows/sbom-vex.yml): name -> lockfile path.
LOCKFILES = {
    "rust": "Cargo.lock",
    "frontend": "frontend/package-lock.json",
    "indexer": "indexer/package-lock.json",
    "sdk": "sdks/typescript/package-lock.json",
    "cli": "tools/streampay-cli/package-lock.json",
}

DEFAULT_RULES = {
    "acknowledgement_label": "deps:acknowledged",
    "require_acknowledgement": [
        "new_direct_dependency",
        "downgrade",
        "new_install_script",
    ],
}


@dataclass
class Package:
    name: str
    version: str
    direct: bool = False
    licence: str | None = None
    source: str | None = None
    integrity: str | None = None
    install_script: bool = False


Inventory = dict  # dict[tuple[str, str], Package]


def _merge(inventory: Inventory, package: Package) -> None:
    key = (package.name, package.version)
    existing = inventory.get(key)
    if existing is None:
        inventory[key] = package
        return
    existing.direct = existing.direct or package.direct
    existing.install_script = existing.install_script or package.install_script
    existing.licence = existing.licence or package.licence
    existing.source = existing.source or package.source
    existing.integrity = existing.integrity or package.integrity


# --------------------------------------------------------------------------
# Parsers: lockfile or SBOM text in, inventory out.
# --------------------------------------------------------------------------

def parse_npm_lock(text: str) -> Inventory:
    """package-lock.json (lockfileVersion 2/3 `packages`, v1 `dependencies`)."""
    document = json.loads(text)
    inventory: Inventory = {}
    packages = document.get("packages")
    if isinstance(packages, dict):
        root = packages.get("") or {}
        direct_names = set()
        for section in ("dependencies", "devDependencies",
                        "peerDependencies", "optionalDependencies"):
            direct_names.update((root.get(section) or {}).keys())
        for path, entry in packages.items():
            if not path or not isinstance(entry, dict):
                continue
            name = entry.get("name") or path.rsplit("node_modules/", 1)[-1]
            version = entry.get("version")
            if not name or not version:
                continue
            # A top-level node_modules entry whose name the root manifest
            # declares is direct; nested copies are transitive even when a
            # direct copy of the same name exists at another version.
            top_level = path == f"node_modules/{name}"
            _merge(inventory, Package(
                name=name,
                version=str(version),
                direct=top_level and name in direct_names,
                licence=entry.get("license"),
                source=entry.get("resolved"),
                integrity=entry.get("integrity"),
                install_script=bool(entry.get("hasInstallScript")),
            ))
        return inventory
    # lockfileVersion 1: nested `dependencies`, no direct marker beyond the
    # top level of the tree.
    def walk(tree: dict, direct: bool) -> None:
        for name, entry in (tree or {}).items():
            if not isinstance(entry, dict) or not entry.get("version"):
                continue
            _merge(inventory, Package(
                name=name,
                version=str(entry["version"]),
                direct=direct,
                source=entry.get("resolved"),
                integrity=entry.get("integrity"),
            ))
            walk(entry.get("dependencies") or {}, False)
    walk(document.get("dependencies") or {}, True)
    return inventory


def parse_cargo_lock(text: str) -> Inventory:
    """Cargo.lock. Workspace members have no source; their dependencies are
    the direct crates. Everything else is transitive."""
    document = tomllib.loads(text)
    entries = document.get("package") or []
    direct_keys = set()
    for entry in entries:
        if entry.get("source"):
            continue
        for dependency in entry.get("dependencies") or []:
            # "name", "name version" or "name version (source)".
            parts = str(dependency).split()
            if len(parts) >= 2:
                direct_keys.add((parts[0], parts[1]))
            elif parts:
                direct_keys.add((parts[0], None))
    inventory: Inventory = {}
    for entry in entries:
        name, version = entry.get("name"), entry.get("version")
        if not name or not version or not entry.get("source"):
            continue  # workspace member, not a dependency
        _merge(inventory, Package(
            name=name,
            version=str(version),
            direct=(name, str(version)) in direct_keys
                   or (name, None) in direct_keys,
            source=entry.get("source"),
            integrity=entry.get("checksum"),
        ))
    return inventory


PURL_RE = re.compile(r"^pkg:(?P<type>[^/]+)/(?P<name>.+?)(?:@(?P<version>[^?#]+))?(?:[?#].*)?$")


def _sbom_licence(component: dict) -> str | None:
    licences = []
    for item in component.get("licenses") or []:
        if not isinstance(item, dict):
            continue
        if item.get("expression"):
            licences.append(str(item["expression"]))
        licence = item.get("license") or {}
        if licence.get("id") or licence.get("name"):
            licences.append(str(licence.get("id") or licence.get("name")))
    return " OR ".join(sorted(set(licences))) or None


def parse_cyclonedx(text: str) -> Inventory:
    """CycloneDX SBOM, the shape scripts/sbom_vex.py already gates on."""
    document = json.loads(text)
    if document.get("bomFormat") != "CycloneDX":
        raise ValueError("not a CycloneDX document")
    root_ref = ((document.get("metadata") or {}).get("component") or {}).get("bom-ref")
    direct_refs = set()
    for node in document.get("dependencies") or []:
        if root_ref and node.get("ref") == root_ref:
            direct_refs.update(node.get("dependsOn") or [])
    inventory: Inventory = {}
    for component in document.get("components") or []:
        if not isinstance(component, dict):
            continue
        name = component.get("name")
        version = component.get("version")
        purl = component.get("purl") or ""
        match = PURL_RE.match(purl)
        if match:
            name = name or unquote(match.group("name"))
            version = version or (unquote(match.group("version"))
                                  if match.group("version") else None)
        if not name or not version:
            continue
        source = None
        for reference in component.get("externalReferences") or []:
            if reference.get("type") in ("distribution", "vcs"):
                source = reference.get("url")
                break
        properties = {p.get("name"): p.get("value")
                      for p in component.get("properties") or []
                      if isinstance(p, dict)}
        _merge(inventory, Package(
            name=str(name),
            version=str(version),
            direct=component.get("bom-ref") in direct_refs,
            licence=_sbom_licence(component),
            source=source or (purl.split("@")[0] if purl else None),
            install_script=properties.get("streampay:sbom:install-script") == "true",
        ))
    return inventory


def parse_inventory(text: str, *, path: str = "") -> Inventory:
    """Pick a parser from the path, falling back to the document shape."""
    if path.endswith("Cargo.lock"):
        return parse_cargo_lock(text)
    stripped = text.lstrip()
    if stripped.startswith("{"):
        document = json.loads(text)
        if document.get("bomFormat") == "CycloneDX":
            return parse_cyclonedx(text)
        return parse_npm_lock(text)
    return parse_cargo_lock(text)


# --------------------------------------------------------------------------
# Diff: two inventories in, classified changes out.
# --------------------------------------------------------------------------

def version_key(version: str) -> tuple:
    """Semver-ish ordering: numeric core, release after prerelease."""
    core, _, prerelease = version.split("+", 1)[0].partition("-")
    numbers = []
    for part in core.split("."):
        digits = re.match(r"\d+", part)
        numbers.append(int(digits.group()) if digits else 0)
    while len(numbers) < 3:
        numbers.append(0)
    pre = tuple((0, int(p)) if p.isdigit() else (1, p)
                for p in prerelease.split(".")) if prerelease else ()
    return (tuple(numbers), 0 if prerelease else 1, pre)


@dataclass
class Change:
    kind: str  # added removed upgraded downgraded renamed became_direct
    name: str
    direct: bool
    from_version: str | None = None
    to_version: str | None = None
    renamed_from: str | None = None
    flags: list = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "kind": self.kind,
            "name": self.name,
            "direct": self.direct,
            "from_version": self.from_version,
            "to_version": self.to_version,
            "renamed_from": self.renamed_from,
            "flags": list(self.flags),
        }


def _same_origin(left: Package, right: Package) -> bool:
    if left.integrity and right.integrity:
        return left.integrity == right.integrity
    return bool(left.source and right.source and left.source == right.source)


def diff_inventories(base: Inventory, head: Inventory) -> list[Change]:
    changes: list[Change] = []
    base_keys, head_keys = set(base), set(head)

    # Same name and version on both sides: licence, source, install-script
    # and directness can still have moved under the same version string.
    for key in sorted(base_keys & head_keys):
        before, after = base[key], head[key]
        flags = []
        if before.licence != after.licence and (before.licence or after.licence):
            flags.append(f"licence_change:{before.licence or '?'}->{after.licence or '?'}")
        if (before.source, before.integrity) != (after.source, after.integrity) \
                and (before.source or after.source):
            flags.append("source_change")
        if after.install_script and not before.install_script:
            flags.append("new_install_script")
        if flags:
            changes.append(Change("changed", after.name, after.direct,
                                  from_version=after.version,
                                  to_version=after.version, flags=flags))
        if after.direct and not before.direct:
            changes.append(Change("became_direct", after.name, True,
                                  from_version=after.version,
                                  to_version=after.version))

    removed = {key: base[key] for key in base_keys - head_keys}
    added = {key: head[key] for key in head_keys - base_keys}

    # Renames first: a removed and an added package at the same version
    # from the same origin is one package wearing a new name, not two
    # unrelated changes.
    for key in sorted(list(removed)):
        before = removed[key]
        for candidate in sorted(added):
            after = added[candidate]
            if after.name == before.name or after.version != before.version:
                continue
            if _same_origin(before, after):
                flags = []
                if after.install_script and not before.install_script:
                    flags.append("new_install_script")
                if before.licence != after.licence and (before.licence or after.licence):
                    flags.append(
                        f"licence_change:{before.licence or '?'}->{after.licence or '?'}")
                changes.append(Change("renamed", after.name, after.direct,
                                      from_version=before.version,
                                      to_version=after.version,
                                      renamed_from=before.name, flags=flags))
                del removed[key], added[candidate]
                break

    # Version moves: pair removed and added versions of the same name.
    removed_by_name: dict[str, list[Package]] = {}
    for package in removed.values():
        removed_by_name.setdefault(package.name, []).append(package)
    added_by_name: dict[str, list[Package]] = {}
    for package in added.values():
        added_by_name.setdefault(package.name, []).append(package)
    for name in sorted(set(removed_by_name) & set(added_by_name)):
        olds = sorted(removed_by_name[name], key=lambda p: version_key(p.version))
        news = sorted(added_by_name[name], key=lambda p: version_key(p.version))
        for before, after in zip(olds, news):
            kind = ("upgraded" if version_key(after.version) > version_key(before.version)
                    else "downgraded")
            flags = []
            if before.licence != after.licence and (before.licence or after.licence):
                flags.append(
                    f"licence_change:{before.licence or '?'}->{after.licence or '?'}")
            if after.install_script and not before.install_script:
                flags.append("new_install_script")
            changes.append(Change(kind, name, after.direct or before.direct,
                                  from_version=before.version,
                                  to_version=after.version, flags=flags))
            removed.pop((before.name, before.version), None)
            added.pop((after.name, after.version), None)

    for package in sorted(removed.values(), key=lambda p: (p.name, p.version)):
        changes.append(Change("removed", package.name, package.direct,
                              from_version=package.version))
    for package in sorted(added.values(), key=lambda p: (p.name, p.version)):
        flags = []
        if package.install_script:
            flags.append("new_install_script")
        if package.licence:
            flags.append(f"licence:{package.licence}")
        changes.append(Change("added", package.name, package.direct,
                              to_version=package.version, flags=flags))
    order = {"added": 0, "removed": 1, "upgraded": 2, "downgraded": 3,
              "renamed": 4, "became_direct": 5, "changed": 6}
    return sorted(changes, key=lambda c: (order.get(c.kind, 9), c.name))


# --------------------------------------------------------------------------
# Gate: data-driven rules, acknowledgement by maintainer label.
# --------------------------------------------------------------------------

def load_rules(path: Path | None) -> dict:
    if path is None:
        return dict(DEFAULT_RULES)
    rules = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(rules, dict) or not rules.get("acknowledgement_label"):
        raise ValueError(f"{path}: acknowledgement_label is required")
    rules.setdefault("require_acknowledgement", [])
    return rules


def gate_reasons(results: dict[str, list[Change]], rules: dict) -> list[str]:
    """One human-readable reason per change a rule says needs acknowledgement."""
    required = set(rules.get("require_acknowledgement") or [])
    reasons = []
    for ecosystem in sorted(results):
        for change in results[ecosystem]:
            hits = []
            if "new_direct_dependency" in required and change.direct and \
                    change.kind in ("added", "became_direct", "renamed"):
                hits.append("new direct dependency")
            if "downgrade" in required and change.kind == "downgraded":
                hits.append("downgrade")
            if "new_install_script" in required and \
                    "new_install_script" in change.flags:
                hits.append("new install script")
            if "licence_change" in required and any(
                    f.startswith("licence_change:") for f in change.flags):
                hits.append("licence change")
            if "source_change" in required and "source_change" in change.flags:
                hits.append("source change")
            for hit in hits:
                reasons.append(f"{ecosystem}: {change.name} ({hit})")
    return reasons


def verdict(results: dict[str, list[Change]], rules: dict,
            labels: set[str]) -> dict:
    reasons = gate_reasons(results, rules)
    label = rules["acknowledgement_label"]
    if not reasons:
        state = "pass"
    elif label in labels:
        state = "acknowledged"
    else:
        state = "fail"
    return {"state": state, "reasons": reasons, "label": label}


# --------------------------------------------------------------------------
# Rendering: one sticky comment, grouped, truncated with counts.
# --------------------------------------------------------------------------

def _describe(change: Change) -> str:
    scope = "direct" if change.direct else "transitive"
    if change.kind == "added":
        text = f"`{change.name}` {change.to_version} ({scope})"
    elif change.kind == "removed":
        text = f"`{change.name}` {change.from_version} ({scope})"
    elif change.kind in ("upgraded", "downgraded"):
        text = (f"`{change.name}` {change.from_version} -> "
                f"{change.to_version} ({scope})")
    elif change.kind == "renamed":
        text = (f"`{change.renamed_from}` -> `{change.name}` "
                f"{change.to_version} ({scope})")
    elif change.kind == "became_direct":
        text = f"`{change.name}` {change.to_version} (now direct)"
    else:
        text = f"`{change.name}` {change.to_version} ({scope})"
    notes = []
    for flag in change.flags:
        if flag == "new_install_script":
            notes.append("**new install script**")
        elif flag == "source_change":
            notes.append("**source changed**")
        elif flag.startswith("licence_change:"):
            notes.append(f"**licence {flag.split(':', 1)[1]}**")
        elif flag.startswith("licence:"):
            notes.append(f"licence {flag.split(':', 1)[1]}")
    if notes:
        text += " — " + ", ".join(notes)
    return text


def render_markdown(results: dict[str, list[Change]], gate: dict,
                    *, max_lines: int = 400) -> str:
    total = sum(len(changes) for changes in results.values())
    lines = [MARKER, "## Dependency diff", ""]
    if total == 0:
        lines.append(f"{NO_CHANGES.capitalize()} in this pull request.")
        return "\n".join(lines) + "\n"
    counts = {}
    for changes in results.values():
        for change in changes:
            counts[change.kind] = counts.get(change.kind, 0) + 1
    summary = ", ".join(f"{counts[kind]} {kind}" for kind in
                        ("added", "removed", "upgraded", "downgraded",
                         "renamed", "became_direct", "changed")
                        if counts.get(kind))
    lines.append(f"{total} change(s) against the merge-base: {summary}.")
    lines.append("")
    if gate["state"] == "fail":
        lines.append(
            f"**Gate: acknowledgement needed.** A maintainer applies the "
            f"`{gate['label']}` label once these are reviewed:")
        lines.extend(f"- {reason}" for reason in gate["reasons"])
        lines.append("")
    elif gate["state"] == "acknowledged":
        lines.append(
            f"Gate: acknowledged with the `{gate['label']}` label "
            f"({len(gate['reasons'])} high-risk change(s)).")
        lines.append("")
    else:
        lines.append("Gate: pass, summary only.")
        lines.append("")

    body: list[str] = []
    for ecosystem in sorted(results):
        changes = results[ecosystem]
        if not changes:
            continue
        body.append(f"### {ecosystem} ({LOCKFILES.get(ecosystem, ecosystem)})")
        body.append("")
        for kind in ("added", "removed", "upgraded", "downgraded",
                     "renamed", "became_direct", "changed"):
            group = [c for c in changes if c.kind == kind]
            if not group:
                continue
            body.append(f"**{kind.capitalize()} ({len(group)})**")
            body.extend(f"- {_describe(change)}" for change in group)
            body.append("")
    if len(lines) + len(body) > max_lines:
        keep = max(0, max_lines - len(lines) - 2)
        hidden = len(body) - keep
        body = body[:keep] + [
            f"_Truncated: {hidden} more line(s) in the full diff artifact "
            f"(`sbom-diff-results`)._",
            "",
        ]
    return "\n".join(lines + body).rstrip() + "\n"


def results_as_json(results: dict[str, list[Change]], gate: dict) -> dict:
    return {
        "schema": SCHEMA,
        "gate": gate,
        "ecosystems": {
            ecosystem: [change.as_dict() for change in changes]
            for ecosystem, changes in sorted(results.items())
        },
        "total_changes": sum(len(c) for c in results.values()),
    }


# --------------------------------------------------------------------------
# Inputs: files, or two git revisions read against their merge-base.
# --------------------------------------------------------------------------

def _git(root: Path, *args: str) -> str:
    run = subprocess.run(["git", *args], cwd=root, capture_output=True,
                         text=True, encoding="utf-8", errors="replace")
    if run.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {run.stderr.strip()}")
    return run.stdout


def _git_file(root: Path, ref: str, path: str) -> str | None:
    run = subprocess.run(["git", "show", f"{ref}:{path}"], cwd=root,
                         capture_output=True, text=True, encoding="utf-8",
                         errors="replace")
    return run.stdout if run.returncode == 0 else None


def diff_git_revisions(root: Path, base_ref: str, head_ref: str
                       ) -> dict[str, list[Change]]:
    merge_base = _git(root, "merge-base", base_ref, head_ref).strip()
    results = {}
    for ecosystem, path in LOCKFILES.items():
        base_text = _git_file(root, merge_base, path)
        head_text = _git_file(root, head_ref, path)
        if base_text is None and head_text is None:
            continue
        base = parse_inventory(base_text, path=path) if base_text else {}
        head = parse_inventory(head_text, path=path) if head_text else {}
        results[ecosystem] = diff_inventories(base, head)
    return results


def diff_files(base_files: dict[str, Path], head_files: dict[str, Path]
               ) -> dict[str, list[Change]]:
    results = {}
    for ecosystem in sorted(set(base_files) | set(head_files)):
        base_path, head_path = base_files.get(ecosystem), head_files.get(ecosystem)
        base = (parse_inventory(base_path.read_text(encoding="utf-8"),
                                path=base_path.name) if base_path else {})
        head = (parse_inventory(head_path.read_text(encoding="utf-8"),
                                path=head_path.name) if head_path else {})
        results[ecosystem] = diff_inventories(base, head)
    return results


def _parse_pairs(values: list[str] | None, flag: str) -> dict[str, Path]:
    pairs = {}
    for value in values or []:
        if "=" not in value:
            raise ValueError(f"{flag} expects ecosystem=path, got {value!r}")
        ecosystem, path = value.split("=", 1)
        pairs[ecosystem] = Path(path)
    return pairs


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", action="append", metavar="ECOSYSTEM=PATH",
                        help="base lockfile or SBOM, repeatable")
    parser.add_argument("--head", action="append", metavar="ECOSYSTEM=PATH",
                        help="head lockfile or SBOM, repeatable")
    parser.add_argument("--git-base", help="base revision (merge-base is used)")
    parser.add_argument("--git-head", default="HEAD", help="head revision")
    parser.add_argument("--root", default=".", help="repository root for git mode")
    parser.add_argument("--rules", type=Path,
                        default=Path("security/sbom-diff-rules.json"))
    parser.add_argument("--labels", default="",
                        help="comma-separated PR labels")
    parser.add_argument("--markdown-out", type=Path)
    parser.add_argument("--json-out", type=Path)
    parser.add_argument("--summary-out", type=Path,
                        help="append the summary here (GITHUB_STEP_SUMMARY)")
    parser.add_argument("--github-output", type=Path,
                        help="write has_changes / gate outputs here")
    parser.add_argument("--max-lines", type=int, default=400)
    parser.add_argument("--dry-run", action="store_true",
                        help="print the summary, never fail the gate")
    args = parser.parse_args(argv)

    try:
        rules = load_rules(args.rules if args.rules.exists() else None)
        if args.git_base:
            results = diff_git_revisions(Path(args.root), args.git_base,
                                         args.git_head)
        elif args.base or args.head:
            results = diff_files(_parse_pairs(args.base, "--base"),
                                 _parse_pairs(args.head, "--head"))
        else:
            parser.error("give --git-base or --base/--head pairs")
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
        print(f"sbom_diff: {exc}", file=sys.stderr)
        return 2

    labels = {label.strip() for label in args.labels.split(",") if label.strip()}
    gate = verdict(results, rules, labels)
    markdown = render_markdown(results, gate, max_lines=args.max_lines)
    total = sum(len(c) for c in results.values())

    if args.markdown_out:
        args.markdown_out.parent.mkdir(parents=True, exist_ok=True)
        args.markdown_out.write_text(markdown, encoding="utf-8")
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(
            json.dumps(results_as_json(results, gate), indent=2) + "\n",
            encoding="utf-8")
    if args.summary_out:
        with args.summary_out.open("a", encoding="utf-8") as handle:
            handle.write(markdown)
    if args.github_output:
        with args.github_output.open("a", encoding="utf-8") as handle:
            handle.write(f"has_changes={'true' if total else 'false'}\n")
            handle.write(f"gate={gate['state']}\n")
    print(markdown, end="")
    if gate["state"] == "fail" and not args.dry_run:
        print(f"sbom_diff: gate failed, acknowledgement label "
              f"'{gate['label']}' not applied", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
