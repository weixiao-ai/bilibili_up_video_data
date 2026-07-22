"""Read two approved bilibili_data_v2 tables and atomically export dashboard JSON."""

from __future__ import annotations

import argparse
import json
import os
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Mapping


DATABASE = "bilibili_data_v2"
DEFAULT_OUTPUT = Path(__file__).resolve().parents[1] / "app" / "dashboard-real-data.json"
BEIJING = timezone(timedelta(hours=8))

VIDEOS_SQL = "SELECT `bvid`,`aid`,`title`,`published_at`,`cover_url` FROM `videos`"
SNAPSHOTS_SQL = (
    "SELECT `run_id`,`snapshot_at`,`bvid`,`view_count`,`like_count`,`coin_count`,"
    "`favorite_count`,`share_count`,`reply_count`,`danmaku_count`,`total_online_count` "
    "FROM `video_metric_snapshot` ORDER BY `snapshot_at`,`run_id`,`bvid`"
)


def database_config(environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    env = os.environ if environ is None else environ
    missing = [name for name in ("TARGET_V2_DB_HOST", "TARGET_V2_DB_USER", "TARGET_V2_DB_PASSWORD") if not env.get(name)]
    if missing:
        raise RuntimeError(f"缺少V2只读连接变量：{', '.join(missing)}")
    return {
        "host": env["TARGET_V2_DB_HOST"],
        "port": int(env.get("TARGET_V2_DB_PORT", "3306")),
        "user": env["TARGET_V2_DB_USER"],
        "password": env["TARGET_V2_DB_PASSWORD"],
        "database": DATABASE,
        "charset": "utf8mb4",
        "cursorclass": None,
        "connect_timeout": 10,
        "read_timeout": 30,
        "autocommit": True,
    }


def iso_beijing(value: Any) -> str:
    if isinstance(value, datetime):
        aware = value.replace(tzinfo=BEIJING) if value.tzinfo is None else value.astimezone(BEIJING)
        return aware.isoformat(timespec="seconds")
    text = str(value).strip().replace(" ", "T")
    if text.endswith("Z") or "+" in text[10:]:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return parsed.astimezone(BEIJING).isoformat(timespec="seconds")
    return f"{text}+08:00"


def build_payload(connection: Any, exported_at: datetime | None = None) -> dict[str, Any]:
    with connection.cursor() as cursor:
        cursor.execute(VIDEOS_SQL)
        video_rows = list(cursor.fetchall())
        cursor.execute(SNAPSHOTS_SQL)
        snapshot_rows = list(cursor.fetchall())

    videos = [
        {
            "bvid": str(row["bvid"]),
            "aid": int(row["aid"]) if row.get("aid") is not None else None,
            "title": row.get("title") or "（无标题）",
            "publishedAt": iso_beijing(row["published_at"]) if row.get("published_at") is not None else "",
            "coverUrl": row.get("cover_url") or "",
        }
        for row in video_rows
        if row.get("bvid") is not None
    ]
    snapshots = [
        {
            "runId": str(row["run_id"]),
            "collectedAt": iso_beijing(row["snapshot_at"]),
            "bvid": str(row["bvid"]),
            "viewCount": int(row["view_count"]),
            "likeCount": int(row["like_count"]) if row.get("like_count") is not None else None,
            "coinCount": int(row["coin_count"]) if row.get("coin_count") is not None else None,
            "favoriteCount": int(row["favorite_count"]) if row.get("favorite_count") is not None else None,
            "shareCount": int(row["share_count"]) if row.get("share_count") is not None else None,
            "replyCount": int(row["reply_count"]) if row.get("reply_count") is not None else None,
            "danmakuCount": int(row["danmaku_count"]) if row.get("danmaku_count") is not None else None,
            "totalOnlineCount": int(row["total_online_count"]) if row.get("total_online_count") is not None else None,
        }
        for row in snapshot_rows
        if row.get("run_id") is not None
        and row.get("snapshot_at") is not None
        and row.get("bvid") is not None
        and row.get("view_count") is not None
    ]
    run_bvids: dict[str, set[str]] = {}
    for row in snapshots:
        run_bvids.setdefault(row["runId"], set()).add(row["bvid"])
    expected = max((len(items) for items in run_bvids.values()), default=0)
    exported = exported_at or datetime.now(BEIJING)
    return {
        "source": {
            "dataKind": "database_export_v2",
            "database": DATABASE,
            "tables": ["videos", "video_metric_snapshot"],
            "exportedAt": iso_beijing(exported),
            "expectedVideoCount": expected,
            "videoCount": len(videos),
            "snapshotCount": len(snapshots),
            "runCount": len(run_bvids),
        },
        "videos": videos,
        "snapshots": snapshots,
    }


def atomic_write_json(payload: dict[str, Any], output: Path) -> None:
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary_name: str | None = None
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=output.parent, prefix=f".{output.name}.", suffix=".tmp", delete=False) as handle:
            temporary_name = handle.name
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_name, output)
    finally:
        if temporary_name and os.path.exists(temporary_name):
            os.unlink(temporary_name)


def connect_database(config: dict[str, Any]) -> Any:
    import pymysql

    config = dict(config)
    config["cursorclass"] = pymysql.cursors.DictCursor
    return pymysql.connect(**config)


def main() -> int:
    parser = argparse.ArgumentParser(description="只读导出 bilibili_data_v2 看板数据")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    connection = connect_database(database_config())
    try:
        payload = build_payload(connection)
        atomic_write_json(payload, args.output)
    finally:
        connection.close()
    print(f"已导出 {len(payload['videos'])} 个视频、{len(payload['snapshots'])} 条快照到 {args.output.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
