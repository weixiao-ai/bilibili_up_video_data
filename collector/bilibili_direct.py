"""Minimal direct-Bilibili JSON client used by the Scheme B collector."""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable


DEFAULT_UID = 86758610
VIDEO_VIEW_URL = "https://api.bilibili.com/x/web-interface/view"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/126.0.0.0 Safari/537.36"
)
DEFAULT_REQUEST_INTERVAL = float(os.environ.get("BILIBILI_DIRECT_INTERVAL", "0.7"))
DEFAULT_RETRIES = int(os.environ.get("BILIBILI_DIRECT_RETRIES", "2"))


class BilibiliDirectError(RuntimeError):
    """Raised when a direct Bilibili request cannot produce usable data."""


def build_query(params: dict[str, Any]) -> str:
    return urllib.parse.urlencode(
        [(str(key), str(params[key])) for key in sorted(params) if params[key] is not None]
    )


def request_json(
    url: str,
    params: dict[str, Any] | None = None,
    timeout: float = 15,
) -> dict[str, Any]:
    full_url = f"{url}?{build_query(params)}" if params else url
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "application/json, text/plain, */*",
        "Referer": "https://space.bilibili.com/",
    }
    cookie = os.environ.get("BILIBILI_COOKIE")
    if cookie:
        headers["Cookie"] = cookie
    request = urllib.request.Request(full_url, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = response.read().decode("utf-8")
    except TimeoutError as exc:
        raise BilibiliDirectError(f"Bilibili request timed out after {timeout:g}s") from exc
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        raise BilibiliDirectError(f"Bilibili HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise BilibiliDirectError(f"Bilibili network error: {exc}") from exc
    try:
        return json.loads(payload)
    except json.JSONDecodeError as exc:
        raise BilibiliDirectError("Bilibili returned non-JSON response") from exc


def request_json_with_retries(
    url: str,
    params: dict[str, Any] | None = None,
    retries: int = DEFAULT_RETRIES,
    interval: float = DEFAULT_REQUEST_INTERVAL,
    timeout: float | None = None,
    on_attempt: Callable[[], None] | None = None,
) -> dict[str, Any]:
    last_error: BilibiliDirectError | None = None
    for attempt in range(retries + 1):
        if attempt:
            time.sleep(interval * attempt)
        try:
            if on_attempt is not None:
                on_attempt()
            response = request_json(url, params) if timeout is None else request_json(
                url, params, timeout=timeout
            )
        except BilibiliDirectError as exc:
            last_error = exc
            if "HTTP 412" in str(exc):
                break
            continue
        code = response.get("code")
        if code in (0, None):
            return response
        if code in (-352, -799, -412):
            last_error = BilibiliDirectError(
                f"code={code} message={response.get('message')}"
            )
            if code in (-352, -412):
                break
            continue
        return response
    if last_error is None:
        raise BilibiliDirectError("request failed without response")
    raise last_error


def parse_video_detail(response: dict[str, Any], bvid: str) -> dict[str, Any]:
    """Normalize the public view response into the snapshot fields we persist."""
    if response.get("code") != 0:
        raise BilibiliDirectError(
            f"view failed: bvid={bvid} code={response.get('code')} "
            f"message={response.get('message')}"
        )
    data = response.get("data") or {}
    stat = data.get("stat") or {}
    return {
        "bvid": data.get("bvid") or bvid,
        "aid": data.get("aid"),
        "title": data.get("title"),
        "pubdate": data.get("pubdate"),
        "duration": data.get("duration"),
        "view_count": stat.get("view"),
        "like_count": stat.get("like"),
        "coin_count": stat.get("coin"),
        "favorite_count": stat.get("favorite"),
        "share_count": stat.get("share"),
        "reply_count": stat.get("reply"),
        "danmaku_count": stat.get("danmaku"),
        "vt_count": stat.get("vt"),
    }
