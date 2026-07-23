"""TikHub discovery and bounded direct-request helpers for Scheme B."""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

import bilibili_direct as direct
from time_utils import epoch_to_beijing


TIKHUB_BASE_URL = "https://api.tikhub.io"
TIKHUB_POST_PATH = "/api/v1/bilibili/web/fetch_user_post_videos"
DIRECT_LOCK_NAME = "bilibili_direct_hourly:86758610"
DEFAULT_DIRECT_WORKERS = 6
DEFAULT_DIRECT_MIN_INTERVAL = 0.25
DEFAULT_VIEW_TIMEOUT = 8.0
DEFAULT_VIEW_RETRIES = 2
DEFAULT_ONLINE_TIMEOUT = 6.0
DEFAULT_ONLINE_RETRIES = 1


def pubdate_beijing(value: Any):
    """Convert a Bilibili publication epoch to naive Beijing wall-clock time."""
    return epoch_to_beijing(value)


def parse_tikhub_post_bvids(response: Any) -> list[str]:
    """Parse one TikHub-wrapped Bilibili upload page and reject failed payloads."""
    if not isinstance(response, dict) or response.get("code") != 200:
        code = response.get("code") if isinstance(response, dict) else None
        raise RuntimeError(f"TikHub request failed: code={code}")
    outer = response.get("data") or {}
    if not isinstance(outer, dict):
        raise RuntimeError("TikHub response has no Bilibili payload")
    if outer.get("code") != 0:
        message = outer.get("message") or outer.get("msg") or "unknown error"
        raise RuntimeError(
            f"Bilibili upload discovery failed: code={outer.get('code')}, message={message}"
        )
    inner = outer.get("data") or {}
    items = ((inner.get("list") or {}).get("vlist") or []) if isinstance(inner, dict) else []
    return list(
        dict.fromkeys(
            str(item["bvid"])
            for item in items
            if isinstance(item, dict) and item.get("bvid")
        )
    )


def fetch_tikhub_latest_bvids(token: str) -> list[str]:
    """Fetch page 1, retrying TikHub's explicitly retryable HTTP 400 response."""
    params = {"uid": direct.DEFAULT_UID, "page": 1, "order": "pubdate"}
    url = TIKHUB_BASE_URL + TIKHUB_POST_PATH + "?" + urllib.parse.urlencode(params)
    for attempt in range(3):
        request = urllib.request.Request(
            url,
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/json",
                "User-Agent": "Bilibili-Scheme-B/1.0",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = json.loads(response.read().decode("utf-8"))
            return parse_tikhub_post_bvids(payload)
        except urllib.error.HTTPError as exc:
            if exc.code != 400 or attempt == 2:
                raise RuntimeError(f"TikHub HTTP {exc.code}") from exc
            time.sleep(2)
    raise RuntimeError("TikHub request exhausted retries")


def direct_workers() -> int:
    try:
        value = int(os.environ.get("BILIBILI_DIRECT_WORKERS", DEFAULT_DIRECT_WORKERS))
    except ValueError:
        value = DEFAULT_DIRECT_WORKERS
    return max(1, min(8, value))


def direct_min_interval() -> float:
    try:
        value = float(
            os.environ.get("BILIBILI_DIRECT_MIN_INTERVAL", DEFAULT_DIRECT_MIN_INTERVAL)
        )
    except ValueError:
        value = DEFAULT_DIRECT_MIN_INTERVAL
    return max(0.0, value)


def bounded_env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    try:
        value = int(os.environ.get(name, default))
    except ValueError:
        value = default
    return max(minimum, min(maximum, value))


def bounded_env_float(
    name: str, default: float, minimum: float, maximum: float
) -> float:
    try:
        value = float(os.environ.get(name, default))
    except ValueError:
        value = default
    return max(minimum, min(maximum, value))


class StartRateLimiter:
    """Thread-safe limiter spacing request start times across all workers."""

    def __init__(self, min_interval: float):
        self.min_interval = max(0.0, min_interval)
        self._lock = threading.Lock()
        self._next_start = 0.0

    def wait(self) -> None:
        with self._lock:
            now = time.monotonic()
            reserved_start = max(now, self._next_start)
            self._next_start = reserved_start + self.min_interval
        delay = reserved_start - now
        if delay:
            time.sleep(delay)


class AtomicCounter:
    def __init__(self) -> None:
        self._value = 0
        self._lock = threading.Lock()

    def increment(self) -> None:
        with self._lock:
            self._value += 1

    @property
    def value(self) -> int:
        with self._lock:
            return self._value
