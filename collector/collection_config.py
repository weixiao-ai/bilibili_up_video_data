"""Central configuration for collection exclusions."""

from __future__ import annotations

import os


DEFAULT_IGNORED_BVIDS = frozenset({"BV1xm421L7XN"})


def parse_bvid_list(value: str | None) -> set[str]:
    """Parse comma, semicolon, whitespace, or newline separated BV identifiers."""
    if not value:
        return set()
    normalized = value.replace(",", " ").replace(";", " ")
    return {item.strip() for item in normalized.split() if item.strip()}


def ignored_bvids() -> frozenset[str]:
    """Return defaults plus BILIBILI_IGNORED_BVIDS additions.

    The environment variable is additive so a deployment cannot accidentally
    re-enable a known-bad video while adding another exclusion.
    """
    return frozenset(DEFAULT_IGNORED_BVIDS | parse_bvid_list(os.environ.get("BILIBILI_IGNORED_BVIDS")))
