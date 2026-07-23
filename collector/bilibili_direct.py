"""Minimal direct-Bilibili JSON client used by the Scheme B collector."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable


DEFAULT_UID = 86758610
NAV_URL = "https://api.bilibili.com/x/web-interface/nav"
ARC_SEARCH_URL = "https://api.bilibili.com/x/space/wbi/arc/search"
VIDEO_VIEW_URL = "https://api.bilibili.com/x/web-interface/view"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/126.0.0.0 Safari/537.36"
)
DEFAULT_REQUEST_INTERVAL = float(os.environ.get("BILIBILI_DIRECT_INTERVAL", "0.7"))
DEFAULT_RETRIES = int(os.environ.get("BILIBILI_DIRECT_RETRIES", "2"))
MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
    27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
    37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
    22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]
UNSAFE_WBI_CHARS = re.compile(r"[!'()*]")
DEFAULT_DM_PARAMS = {
    "dm_img_list": "[]",
    "dm_img_str": "V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ",
    "dm_cover_img_str": (
        "QU5HTEUgKEludGVsLCBJbnRlbChSKSBIRCBHcmFwaGljcyBEaXJlY3QzRDEx"
        "IHZzXzVfMCBwc181XzApLCBvciBzaW1pbGFy"
    ),
    "dm_img_inter": '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
}


class BilibiliDirectError(RuntimeError):
    """Raised when a direct Bilibili request cannot produce usable data."""


@dataclass(frozen=True)
class WbiKeys:
    img_key: str
    sub_key: str

    @property
    def mixin_key(self) -> str:
        raw = self.img_key + self.sub_key
        return "".join(raw[index] for index in MIXIN_KEY_ENC_TAB)[:32]


def extract_wbi_key(url: str) -> str:
    """Extract the rotating WBI key filename from a nav response URL."""
    name = Path(urllib.parse.urlparse(url).path).stem
    if not name:
        raise BilibiliDirectError("Bilibili nav response contains an invalid WBI key URL")
    return name


def encode_wbi_value(value: Any) -> str:
    cleaned = UNSAFE_WBI_CHARS.sub("", str(value))
    return urllib.parse.quote(cleaned, safe="")


def sign_wbi_params(
    params: dict[str, Any], mixin_key: str, now_ts: int | None = None
) -> dict[str, str]:
    """Dynamically sign a WBI query with the current nav-derived mixin key."""
    signed = {str(key): str(value) for key, value in params.items() if value is not None}
    signed["wts"] = str(int(time.time() if now_ts is None else now_ts))
    query = "&".join(
        f"{key}={encode_wbi_value(signed[key])}" for key in sorted(signed)
    )
    signed["w_rid"] = hashlib.md5((query + mixin_key).encode("utf-8")).hexdigest()
    return signed


def build_query(params: dict[str, Any]) -> str:
    return "&".join(
        f"{key}={encode_wbi_value(params[key])}"
        for key in sorted(params)
        if params[key] is not None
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


def fetch_wbi_keys() -> WbiKeys:
    """Read the current img/sub keys from Bilibili nav for each shadow run."""
    response = request_json_with_retries(NAV_URL)
    wbi_img = ((response.get("data") or {}).get("wbi_img") or {})
    img_url = wbi_img.get("img_url")
    sub_url = wbi_img.get("sub_url")
    if not img_url or not sub_url:
        raise BilibiliDirectError(
            f"nav response missing wbi_img: code={response.get('code')}"
        )
    return WbiKeys(extract_wbi_key(img_url), extract_wbi_key(sub_url))


def parse_upload_page(response: dict[str, Any]) -> dict[str, Any]:
    if response.get("code") != 0:
        raise BilibiliDirectError(
            f"arc/search failed: code={response.get('code')} "
            f"message={response.get('message')}"
        )
    data = response.get("data") or {}
    page = data.get("page") or {}
    items = ((data.get("list") or {}).get("vlist") or [])
    return {
        "reported_count": int(page.get("count") or 0),
        "bvids": [
            str(item["bvid"])
            for item in items
            if isinstance(item, dict) and item.get("bvid")
        ],
    }


def fetch_upload_page(
    uid: int, page: int, page_size: int, keys: WbiKeys
) -> dict[str, Any]:
    params = {
        "index": 1,
        "mid": uid,
        "pn": page,
        "ps": page_size,
        "order": "pubdate",
        "platform": "web",
        "web_location": "1550101",
        "order_avoided": "true",
        **DEFAULT_DM_PARAMS,
    }
    signed = sign_wbi_params(params, keys.mixin_key)
    return parse_upload_page(request_json_with_retries(ARC_SEARCH_URL, signed))


def fetch_all_upload_bvids(
    uid: int = DEFAULT_UID, page_size: int = 42
) -> dict[str, Any]:
    """Fetch and verify the complete WBI upload list for shadow fallback."""
    page_size = min(max(int(page_size), 1), 42)
    keys = fetch_wbi_keys()
    bvids: list[str] = []
    reported_count = 0
    page = 1
    expected_pages = 1
    while True:
        parsed = fetch_upload_page(uid, page, page_size, keys)
        reported_count = parsed["reported_count"] or reported_count
        expected_pages = max(1, math.ceil(reported_count / page_size))
        bvids.extend(parsed["bvids"])
        unique_bvids = list(dict.fromkeys(bvids))
        if not parsed["bvids"] or len(unique_bvids) >= reported_count:
            break
        if page >= expected_pages:
            break
        page += 1
        time.sleep(0.35)
    unique_bvids = list(dict.fromkeys(bvids))
    complete = reported_count > 0 and len(unique_bvids) == reported_count
    if not complete:
        raise BilibiliDirectError(
            "WBI shadow discovery incomplete: "
            f"reported_count={reported_count} fetched_count={len(unique_bvids)}"
        )
    return {
        "reported_count": reported_count,
        "fetched_count": len(unique_bvids),
        "pages_fetched": page,
        "bvids": unique_bvids,
    }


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
