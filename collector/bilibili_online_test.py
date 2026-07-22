"""First-part instant-online request helper used by the Scheme B collector."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import bilibili_direct as direct


ONLINE_TOTAL_URL = "https://api.bilibili.com/x/player/online/total"


def load_bvids(path: Path, limit: int | None = None) -> list[str]:
    """Read BV identifiers from an optional local discovery snapshot."""
    payload = json.loads(path.read_text(encoding="utf-8"))
    rows = payload.get("metrics") or payload.get("videos") or []
    bvids = list(
        dict.fromkeys(
            str(row["bvid"])
            for row in rows
            if isinstance(row, dict) and row.get("bvid")
        )
    )
    return bvids[:limit] if limit is not None else bvids


def parse_online_response(response: dict[str, Any]) -> dict[str, Any]:
    data = response.get("data") if isinstance(response, dict) else None
    data = data if isinstance(data, dict) else {}
    candidates = [data, response]
    online_count = None
    total_online_count = None
    for container in candidates:
        if not isinstance(container, dict):
            continue
        for key in ("online_count", "count", "online"):
            if online_count is None and key in container:
                online_count = container.get(key)
        for key in ("total_online_count", "total", "total_count"):
            if total_online_count is None and key in container:
                total_online_count = container.get(key)
    return {
        "code": response.get("code") if isinstance(response, dict) else None,
        "message": response.get("message") if isinstance(response, dict) else None,
        "online_count": int(online_count)
        if isinstance(online_count, int) or str(online_count).isdigit()
        else None,
        "total_online_count": int(total_online_count)
        if isinstance(total_online_count, int) or str(total_online_count).isdigit()
        else None,
        "raw_json": response,
    }


def fetch_online(
    part: dict[str, Any],
    *,
    retries: int | None = None,
    interval: float | None = None,
    timeout: float | None = None,
    on_attempt: Any = None,
) -> dict[str, Any]:
    request_options = {
        key: value
        for key, value in {
            "retries": retries,
            "interval": interval,
            "timeout": timeout,
            "on_attempt": on_attempt,
        }.items()
        if value is not None
    }
    response = direct.request_json_with_retries(
        ONLINE_TOTAL_URL,
        {"aid": part["aid"], "cid": part["cid"]},
        **request_options,
    )
    parsed = parse_online_response(response)
    if parsed["code"] not in (0, None):
        raise direct.BilibiliDirectError(
            f"online failed: bvid={part['bvid']} aid={part['aid']} cid={part['cid']} "
            f"code={parsed['code']} message={parsed['message']}"
        )
    return parsed
