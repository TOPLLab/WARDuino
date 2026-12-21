#!/usr/bin/env python3
"""Publish the release corresponding to a merged release pull request."""

import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request


CATEGORIES = (
    ("⏪ Revert Changes", ("revert",)),
    ("💥 Breaking Changes", ("breaking",)),
    ("🚀 New Features", ("feature", "feat", "new feature")),
    ("✨ Changes", ("change", "changes", "enhancement")),
    ("🚑 Hotfixes", ("hotfix",)),
    ("🐛 Bug Fixes", ("bug", "bugfix", "fix")),
    ("🚨 Testing", ("test", "tests", "testing")),
    ("🐎 Performance", ("perf", "performance")),
    ("🧑‍💻 Quality of Life", ("qol", "quality of life")),
    ("⬆️ Upgrading dependencies", ("dependencies", "dependency", "deps", "bump")),
    ("♻️ Refactor", ("refactor",)),
    ("🎨 Improve format/structure", ("structure", "format", "formatting")),
    ("💄 Linting", ("lint", "linting")),
    ("👷 CI", ("ci", "github actions")),
    ("🧰 Maintenance", ("maintenance", "chore")),
    ("📚 Documentation", ("documentation", "docs", "doc")),
)


def git(*args, check=True):
    return subprocess.run(["git", *args], check=check, text=True, capture_output=True)


def api(path, payload=None, allow_not_found=False):
    url = os.environ.get("GITHUB_API_URL", "https://api.github.com") + path
    data = json.dumps(payload).encode() if payload is not None else None
    request = urllib.request.Request(url, data=data, headers={
        "Accept": "application/vnd.github+json",
        "Authorization": "Bearer " + os.environ["GH_TOKEN"],
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(request) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        if allow_not_found and error.code == 404:
            return None
        raise RuntimeError(f"GitHub API {path}: HTTP {error.code}: {error.read().decode()}") from error


def pages(path):
    separator = "&" if "?" in path else "?"
    page = 1
    while True:
        items = api(f"{path}{separator}per_page=100&page={page}")
        yield from items
        if len(items) < 100:
            return
        page += 1


def category(title, labels):
    # Explicit labels take precedence over title conventions.
    for text in (" ".join(labels), title):
        text = text.casefold()
        for heading, terms in CATEGORIES:
            if heading.split(" ", 1)[0].casefold() in text:
                return heading
            if any(re.search(r"(?<!\w)" + re.escape(term) + r"(?!\w)", text) for term in terms):
                return heading
    return "✨ Changes"


def overview(body):
    match = re.search(r"(?im)^##\s+Release Overview\s*$\n(.*?)(?=^##\s|\Z)", body or "", re.S)
    result = re.sub(r"<!--.*?-->", "", match.group(1), flags=re.S).strip() if match else ""
    if not result:
        raise ValueError("Add a nonempty '## Release Overview' section to the release PR for X.0.0 releases.")
    return result


def render_notes(version, body, pull_requests):
    sections = []
    if version.endswith(".0.0"):
        sections.append("## Release Overview\n\n" + overview(body))
    groups = {name: [] for name, _ in CATEGORIES}
    for pr in pull_requests:
        title = " ".join(pr["title"].split())
        groups[category(title, [label["name"] for label in pr.get("labels", [])])].append(
            f"- {title} (#{pr['number']})"
        )
    changes = ["## What's Changed"]
    for name, _ in CATEGORIES:
        if groups[name]:
            changes.append("### " + name + "\n\n" + "\n".join(groups[name]))
    if len(changes) == 1:
        changes.append("No merged pull requests since the previous release.")
    sections.append("\n\n".join(changes))
    return "\n\n".join(sections) + "\n"


def main():
    with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as file:
        event = json.load(file)
    repo_path = "/repos/" + os.environ["GITHUB_REPOSITORY"]
    # Read the current body so a missing overview can be fixed and the job rerun.
    pr = api(f"{repo_path}/pulls/{event['pull_request']['number']}")
    version_match = re.fullmatch(r"Release for ((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))", pr["title"])
    if not version_match:
        raise ValueError("Release PR title must be 'Release for X.Y.Z'.")
    version = version_match.group(1)
    with open("library.properties", encoding="utf-8") as file:
        library_version = re.search(r"(?m)^version=(\S+)\s*$", file.read())
    with open("CMakeLists.txt", encoding="utf-8") as file:
        cmake_version = re.search(r"project\(WARDuino\s+VERSION\s+(\S+)\)", file.read())
    if not library_version or not cmake_version or library_version.group(1) != version or cmake_version.group(1) != version:
        raise ValueError("Release PR title, library.properties and CMakeLists.txt versions must match.")
    if version.endswith(".0.0"):
        overview(pr.get("body"))

    target = pr["merge_commit_sha"]
    if git("rev-parse", "HEAD").stdout.strip() != target:
        raise ValueError("Checkout is not the release PR merge commit.")
    tag = "v" + version
    existing_tag = git("rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}", check=False)
    if existing_tag.returncode == 0 and existing_tag.stdout.strip() != target:
        raise ValueError(f"Tag {tag} already points to a different commit.")
    existing_release = api(f"{repo_path}/releases/tags/{urllib.parse.quote(tag, safe='')}", allow_not_found=True)
    if existing_release:
        if existing_tag.returncode != 0:
            raise ValueError(f"Release {tag} exists but its tag is missing locally.")
        print(f"Release {tag} already exists at the expected commit.")
        return

    candidates = []
    for release in pages(f"{repo_path}/releases"):
        release_tag = release["tag_name"]
        if release["draft"] or release["prerelease"] or not re.fullmatch(r"v\d+\.\d+\.\d+", release_tag):
            continue
        if git("merge-base", "--is-ancestor", f"refs/tags/{release_tag}", target, check=False).returncode == 0:
            count = int(git("rev-list", "--first-parent", "--count", f"refs/tags/{release_tag}..{target}").stdout)
            candidates.append((count, release_tag))
    previous = min(candidates)[1] if candidates else None
    commit_range = f"refs/tags/{previous}..{target}" if previous else target
    commits = git("rev-list", "--first-parent", "--reverse", commit_range).stdout.splitlines()
    pull_requests = []
    seen = set()
    for commit in commits:
        for item in pages(f"{repo_path}/commits/{commit}/pulls"):
            number = item["number"]
            if number in seen or number == pr["number"] or not item.get("merged_at"):
                continue
            if item["base"]["ref"] != pr["base"]["ref"]:
                continue
            seen.add(number)
            pull_requests.append(item)
    notes = render_notes(version, pr.get("body"), pull_requests)
    api(f"{repo_path}/releases", {
        "tag_name": tag,
        "target_commitish": target,
        "name": version,
        "body": notes,
        "draft": False,
        "prerelease": False,
    })
    print(f"Published {tag} at {target}; previous release: {previous or 'none'}.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"::error::{error}", file=sys.stderr)
        sys.exit(1)
