#!/usr/bin/env python3
"""Fail loudly when a workflow is triggered by an event the repo's Actions event policy does not allow.

A workflow whose trigger is not in the repo Actions event policy may not run. GitHub's handling of that case is
unverified. This check reads every top-level .yml and .yaml file in the workflows directory and compares each
trigger with the allow-list. A trigger that is not on the list is an error, and the error names the file and the event.

Usage: check_workflow_events.py --allow-list FILE --workflows DIR
The allow-list and the workflow directory are separate arguments on purpose. Intended CI wiring, not yet live: the
allow-list comes from the base branch and the workflows from the PR head, so a PR would not be able to widen the list.
Nothing in CI runs this yet. This function checks only the files it is passed.
Exit codes: 0 all triggers allowed; 1 a trigger is not allowed; 2 the check could not run: an input could not be read or
parsed, the workflows directory has no .yml or .yaml file, or a workflow has no valid `on` trigger.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import yaml


class _UniqueKeyLoader(yaml.SafeLoader):
    """SafeLoader that rejects a duplicate mapping key. PyYAML otherwise keeps the last one silently, so a second
    `on:` could hide a blocked trigger. GitHub's handling of duplicate keys is unverified, so the checker fails closed."""


def _construct_unique_mapping(loader: yaml.SafeLoader, node: yaml.MappingNode, deep: bool = False) -> dict:
    seen: set = set()
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=True)
        try:
            duplicate = key in seen
        except TypeError as err:
            raise ValueError(f"mapping key at line {key_node.start_mark.line + 1} is not a scalar") from err
        if duplicate:
            raise ValueError(f"duplicate key {key!r} at line {key_node.start_mark.line + 1}")
        seen.add(key)
    return yaml.SafeLoader.construct_mapping(loader, node, deep=deep)


_UniqueKeyLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_unique_mapping)


def load_allowed(allow_list: Path) -> set[str]:
    data = json.loads(allow_list.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{allow_list} must be a JSON object with an 'allowed_events' list")
    events = data.get("allowed_events")
    if not isinstance(events, list) or not all(isinstance(e, str) for e in events):
        raise ValueError(f"{allow_list} must have an 'allowed_events' list of strings")
    return set(events)


def triggers(doc: dict) -> set[str]:
    # PyYAML (YAML 1.1) reads the bare key `on` as the boolean True, so accept both.
    # A workflow with no trigger is an error, not a pass; the check fails it.
    on = doc.get(True, doc.get("on"))
    if isinstance(on, str):
        names = [on]
    elif isinstance(on, list):
        names = on
    elif isinstance(on, dict):
        names = list(on)
    else:
        raise ValueError("the `on` key is missing, empty, or not a string, a list or a mapping")
    if not names or not all(isinstance(n, str) for n in names):
        raise ValueError("the `on` key must name at least one event, each as a string")
    return set(names)


def check(allow_list: Path, workflows: Path) -> list[str]:
    allowed = load_allowed(allow_list)
    problems: list[str] = []
    files = sorted(p for p in workflows.iterdir() if p.suffix in {".yml", ".yaml"})
    if not files:
        raise ValueError(f"no workflow files under {workflows}")
    for path in files:
        doc = yaml.load(path.read_text(encoding="utf-8"), Loader=_UniqueKeyLoader)
        if not isinstance(doc, dict):
            raise ValueError(f"{path} is not a mapping")
        for event in sorted(triggers(doc) - allowed):
            problems.append(f"{path.name}: trigger '{event}' is not in {allow_list.name}")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--allow-list", required=True, type=Path)
    parser.add_argument("--workflows", required=True, type=Path)
    args = parser.parse_args(argv)
    try:
        problems = check(args.allow_list, args.workflows)
    except (OSError, ValueError, yaml.YAMLError) as err:
        print(f"::error::event-policy check could not run: {err}", file=sys.stderr)
        return 2
    for problem in problems:
        print(f"::error::{problem}", file=sys.stderr)
    if problems:
        print(
            "::error::a workflow trigger is not allowed by the repo event policy, so the workflow may not run (GitHub's handling is unverified). "
            "Add the event to .github/security/allowed-events.json and to the repo Actions policy, or remove the trigger.",
            file=sys.stderr,
        )
        return 1
    print(f"event policy check: all workflow triggers are in {args.allow_list.name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
