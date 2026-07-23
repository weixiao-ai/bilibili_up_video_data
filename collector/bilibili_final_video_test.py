"""Final two-table Bilibili collector used by the hourly Scheme B service.

TikHub is used exactly once to discover recent BV ids.  All video dimensions,
metrics and the first-part ``total`` online value are collected directly from
Bilibili.  No comment, danmaku-detail, part or CID snapshot table is written.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import time
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

import pymysql

import bilibili_direct as direct
import bilibili_hourly_direct as hourly
import bilibili_online_test as online
from collection_config import ignored_bvids
from time_utils import beijing_now


ROOT = Path(__file__).resolve().parent
DEFAULT_INPUT = ROOT / "output" / "bilibili_direct_metric_snapshot_full.json"
DEFAULT_OUTPUT = ROOT / "output" / "bilibili_final_video_test_latest.json"
DEFAULT_SCHEMA_OUTPUT = ROOT / "output" / "bilibili_schema_init_latest.json"
DATABASE = "bilibili_data_v2"
LOCK_NAME = "bilibili_final_video_test:86758610"


def collector_db_config() -> dict[str, Any]:
    """Build the collector DB config from explicit deployment variables."""
    required = ("BILIBILI_DB_HOST", "BILIBILI_DB_USER", "BILIBILI_DB_PASSWORD", "BILIBILI_DB_NAME")
    missing = [name for name in required if not os.environ.get(name)]
    if missing:
        raise RuntimeError(f"Missing required environment variables: {', '.join(missing)}")
    return {
        "host": os.environ["BILIBILI_DB_HOST"],
        "port": int(os.environ.get("BILIBILI_DB_PORT", "3306")),
        "user": os.environ["BILIBILI_DB_USER"],
        "password": os.environ["BILIBILI_DB_PASSWORD"],
        "database": os.environ["BILIBILI_DB_NAME"],
        "charset": "utf8mb4", "autocommit": False, "connect_timeout": 10,
        "read_timeout": 30, "write_timeout": 30, "init_command": "SET time_zone='+08:00'",
    }

CREATE_VIDEOS_SQL = """
CREATE TABLE IF NOT EXISTS `videos` (
  `bvid` varchar(32) NOT NULL COMMENT '视频BV号；一条视频稿件的唯一标识',
  `aid` bigint unsigned NOT NULL COMMENT '视频AV号（数字稿件ID）',
  `creator_uid` bigint unsigned NOT NULL COMMENT 'UP主用户UID',
  `title` varchar(1000) DEFAULT NULL COMMENT '视频标题；最长1000字符，与历史正式表兼容',
  `description` text COMMENT '视频简介正文',
  `published_at` datetime DEFAULT NULL COMMENT '视频发布时间（北京时间）',
  `duration_seconds` int unsigned DEFAULT NULL COMMENT '视频总时长（秒）',
  `cover_url` varchar(1500) DEFAULT NULL COMMENT '视频封面图片地址；最长1500字符，与历史正式表兼容',
  `category_id` int unsigned DEFAULT NULL COMMENT 'B站视频分区ID',
  `category_name` varchar(255) DEFAULT NULL COMMENT 'B站视频分区名称；最长255字符，与历史正式表兼容',
  `copyright_type` tinyint unsigned DEFAULT NULL COMMENT '版权类型编码；1为自制，2为转载，以B站返回值为准',
  `parts_count` int unsigned NOT NULL DEFAULT 0 COMMENT '视频分P数量',
  `status` varchar(32) NOT NULL DEFAULT 'active' COMMENT '最近一次成功取得详情时写入active；详情失败不会改变既有状态',
  `first_seen_at` datetime(6) NOT NULL COMMENT '首次发现该视频的时间（北京时间）',
  `last_seen_at` datetime(6) NOT NULL COMMENT '最近一次成功取得视频详情的时间（北京时间）',
  `last_run_id` char(36) NOT NULL COMMENT '最近一次成功采集该视频的批次UUID',
  PRIMARY KEY (`bvid`),
  UNIQUE KEY `uk_videos_aid` (`aid`),
  KEY `idx_videos_published_at` (`published_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
COMMENT='视频维度表；一行代表一个BV视频稿件'
"""

CREATE_METRICS_SQL = """
CREATE TABLE IF NOT EXISTS `video_metric_snapshot` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT COMMENT '自增主键',
  `run_id` char(36) NOT NULL COMMENT '采集批次UUID',
  `bvid` varchar(32) NOT NULL COMMENT '视频BV号',
  `snapshot_at` datetime(6) NOT NULL COMMENT '本次指标快照采集时间（北京时间）',
  `view_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计播放数',
  `like_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计点赞数',
  `coin_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计投币数',
  `favorite_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计收藏数',
  `share_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计分享数',
  `reply_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计评论数（不含评论明细）',
  `danmaku_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计弹幕数（不含弹幕明细）',
  `vt_count` bigint unsigned DEFAULT NULL COMMENT 'B站返回的VT口径累计值',
  `total_online_count` bigint unsigned DEFAULT NULL COMMENT '使用该视频第一分P CID查询得到的采集时点在线人数，不累加各分P，不是累计人数；失败时为空',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_video_metric_run_bvid` (`run_id`,`bvid`),
  KEY `idx_video_metric_bvid_time` (`bvid`,`snapshot_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
COMMENT='视频指标快照表；一行代表一个采集批次中的一个BV视频'
"""

# CREATE IF NOT EXISTS cannot repair comments on an existing table.  These
# idempotent MODIFY statements make the two final tables self-documenting even
# when they were created by an earlier test version.
ALTER_VIDEOS_SQL = [
    "ALTER TABLE `videos` MODIFY `bvid` varchar(32) NOT NULL COMMENT '视频BV号；一条视频稿件的唯一标识'",
    "ALTER TABLE `videos` MODIFY `aid` bigint unsigned NOT NULL COMMENT '视频AV号（数字稿件ID）'",
    "ALTER TABLE `videos` MODIFY `creator_uid` bigint unsigned NOT NULL COMMENT 'UP主用户UID'",
    "ALTER TABLE `videos` MODIFY `title` varchar(1000) DEFAULT NULL COMMENT '视频标题；最长1000字符，与历史正式表兼容'",
    "ALTER TABLE `videos` MODIFY `description` text COMMENT '视频简介正文'",
    "ALTER TABLE `videos` MODIFY `published_at` datetime DEFAULT NULL COMMENT '视频发布时间（北京时间）'",
    "ALTER TABLE `videos` MODIFY `duration_seconds` int unsigned DEFAULT NULL COMMENT '视频总时长（秒）'",
    "ALTER TABLE `videos` MODIFY `cover_url` varchar(1500) DEFAULT NULL COMMENT '视频封面图片地址；最长1500字符，与历史正式表兼容'",
    "ALTER TABLE `videos` MODIFY `category_id` int unsigned DEFAULT NULL COMMENT 'B站视频分区ID'",
    "ALTER TABLE `videos` MODIFY `category_name` varchar(255) DEFAULT NULL COMMENT 'B站视频分区名称；最长255字符，与历史正式表兼容'",
    "ALTER TABLE `videos` MODIFY `copyright_type` tinyint unsigned DEFAULT NULL COMMENT '版权类型编码；1为自制，2为转载，以B站返回值为准'",
    "ALTER TABLE `videos` MODIFY `parts_count` int unsigned NOT NULL DEFAULT 0 COMMENT '视频分P数量'",
    "ALTER TABLE `videos` MODIFY `status` varchar(32) NOT NULL DEFAULT 'active' COMMENT '最近一次成功取得详情时写入active；详情失败不会改变既有状态'",
    "ALTER TABLE `videos` MODIFY `first_seen_at` datetime(6) NOT NULL COMMENT '首次发现该视频的时间（北京时间）'",
    "ALTER TABLE `videos` MODIFY `last_seen_at` datetime(6) NOT NULL COMMENT '最近一次成功取得视频详情的时间（北京时间）'",
    "ALTER TABLE `videos` MODIFY `last_run_id` char(36) NOT NULL COMMENT '最近一次成功采集该视频的批次UUID'",
    "ALTER TABLE `videos` COMMENT='视频维度表；一行代表一个BV视频稿件'",
]

ALTER_METRICS_SQL = [
    "ALTER TABLE `video_metric_snapshot` MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT COMMENT '自增主键'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `run_id` char(36) NOT NULL COMMENT '采集批次UUID'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `bvid` varchar(32) NOT NULL COMMENT '视频BV号'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `snapshot_at` datetime(6) NOT NULL COMMENT '本次指标快照采集时间（北京时间）'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `view_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计播放数'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `like_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计点赞数'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `coin_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计投币数'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `favorite_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计收藏数'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `share_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计分享数'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `reply_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计评论数（不含评论明细）'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `danmaku_count` bigint unsigned DEFAULT NULL COMMENT '截至采集时的累计弹幕数（不含弹幕明细）'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `vt_count` bigint unsigned DEFAULT NULL COMMENT 'B站返回的VT口径累计值'",
    "ALTER TABLE `video_metric_snapshot` MODIFY `total_online_count` bigint unsigned DEFAULT NULL COMMENT '使用该视频第一分P CID查询得到的采集时点在线人数，不累加各分P，不是累计人数；失败时为空'",
    "ALTER TABLE `video_metric_snapshot` COMMENT='视频指标快照表；一行代表一个采集批次中的一个BV视频'",
]

REQUIRED_SCHEMA_COLUMNS = {
    "videos": {
        "bvid", "aid", "creator_uid", "title", "description", "published_at",
        "duration_seconds", "cover_url", "category_id", "category_name",
        "copyright_type", "parts_count", "status", "first_seen_at",
        "last_seen_at", "last_run_id",
    },
    "video_metric_snapshot": {
        "id", "run_id", "bvid", "snapshot_at", "view_count", "like_count",
        "coin_count", "favorite_count", "share_count", "reply_count",
        "danmaku_count", "vt_count", "total_online_count",
    },
}

REQUIRED_UNIQUE_COLUMNS = {
    "videos": {"bvid", "aid"},
    "video_metric_snapshot": {"id", "run_id,bvid"},
}


class SchemaValidationError(RuntimeError):
    """Raised when the hourly collector's two-table contract is not ready."""


def parse_view(response: dict[str, Any], requested_bvid: str, run_id: str,
               collected_at: datetime) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]:
    """Parse one /view response into dimension, metric and first-page identity."""
    metric = direct.parse_video_detail(response, requested_bvid)
    data = response.get("data") or {}
    pages = data.get("pages") or []
    owner = data.get("owner") or {}
    dimension = {
        "bvid": str(data.get("bvid") or requested_bvid),
        "aid": int(data["aid"]),
        "creator_uid": int(owner.get("mid") or direct.DEFAULT_UID),
        "title": data.get("title"),
        "description": data.get("desc"),
        "published_at": hourly.pubdate_beijing(data.get("pubdate")),
        "duration_seconds": data.get("duration"),
        "cover_url": data.get("pic"),
        "category_id": data.get("tid"),
        "category_name": data.get("tname"),
        "copyright_type": data.get("copyright"),
        "parts_count": len(pages),
        "status": "active",
        "first_seen_at": collected_at,
        "last_seen_at": collected_at,
        "last_run_id": run_id,
    }
    metric.update({"run_id": run_id, "snapshot_at": collected_at, "total_online_count": None})
    first_page = None
    if pages and pages[0].get("cid") is not None:
        first_page = {
            "bvid": dimension["bvid"], "aid": dimension["aid"],
            "cid": int(pages[0]["cid"]), "page_no": int(pages[0].get("page") or 1),
        }
    return dimension, metric, first_page


def collect(bvids: list[str]) -> dict[str, Any]:
    """Collect exactly one /view and at most one first-CID /online request per BV."""
    excluded = ignored_bvids()
    bvids = list(dict.fromkeys(str(value) for value in bvids if value and str(value) not in excluded))
    run_id = str(uuid.uuid4())
    started = beijing_now()
    workers = hourly.direct_workers()
    limiter = hourly.StartRateLimiter(hourly.direct_min_interval())
    api_calls = hourly.AtomicCounter()
    failures: list[dict[str, Any]] = []

    def before_attempt() -> None:
        limiter.wait()
        api_calls.increment()

    def fetch_one(bvid: str) -> dict[str, Any]:
        try:
            response = direct.request_json_with_retries(
                direct.VIDEO_VIEW_URL, {"bvid": bvid},
                retries=hourly.bounded_env_int("BILIBILI_VIEW_RETRIES", hourly.DEFAULT_VIEW_RETRIES, 0, 4),
                timeout=hourly.bounded_env_float("BILIBILI_VIEW_TIMEOUT", hourly.DEFAULT_VIEW_TIMEOUT, 2.0, 30.0),
                on_attempt=before_attempt,
            )
            dimension, metric, first_page = parse_view(response, bvid, run_id, beijing_now())
            online_failure = None
            if first_page is None:
                online_failure = {"stage": "online", "bvid": bvid, "cid": None,
                                  "error": "video has no first CID"}
            else:
                try:
                    live = online.fetch_online(
                        first_page,
                        retries=hourly.bounded_env_int("BILIBILI_ONLINE_RETRIES", hourly.DEFAULT_ONLINE_RETRIES, 0, 4),
                        timeout=hourly.bounded_env_float("BILIBILI_ONLINE_TIMEOUT", hourly.DEFAULT_ONLINE_TIMEOUT, 2.0, 30.0),
                        on_attempt=before_attempt,
                    )
                    total = live.get("total_online_count")
                    if total is None:
                        raise ValueError("online response has no total_online_count")
                    metric["total_online_count"] = total
                except Exception as exc:
                    online_failure = {"stage": "online", "bvid": bvid, "cid": first_page["cid"],
                                      "error": f"{type(exc).__name__}: {exc}"}
            return {"dimension": dimension, "metric": metric, "online_failure": online_failure,
                    "view_failure": None}
        except Exception as exc:
            return {"dimension": None, "metric": None, "online_failure": None,
                    "view_failure": {"stage": "view", "bvid": bvid, "cid": None,
                                     "error": f"{type(exc).__name__}: {exc}"}}

    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
        rows = list(executor.map(fetch_one, bvids))

    dimensions = [row["dimension"] for row in rows if row["dimension"]]
    metrics = [row["metric"] for row in rows if row["metric"]]
    for row in rows:
        if row["view_failure"]:
            failures.append(row["view_failure"])
        if row["online_failure"]:
            failures.append(row["online_failure"])
    dimensions.sort(key=lambda row: row["bvid"])
    metrics.sort(key=lambda row: row["bvid"])
    failures.sort(key=lambda row: (row["bvid"], row["stage"]))
    online_success_bvids = [row["bvid"] for row in metrics if row.get("total_online_count") is not None]
    view_success_bvids = [row["bvid"] for row in metrics]
    view_failed_bvids = sorted({row["bvid"] for row in failures if row["stage"] == "view"})
    online_failures = [row for row in failures if row["stage"] == "online"]
    finished = beijing_now()
    return {
        "source": "bilibili_final_video_test", "run_id": run_id,
        "started_at_bj": started.strftime("%Y-%m-%d %H:%M:%S"),
        "finished_at_bj": finished.strftime("%Y-%m-%d %H:%M:%S"),
        "elapsed_seconds": round((finished - started).total_seconds(), 3),
        "input_video_count": len(bvids), "video_success_count": len(metrics),
        "online_success_count": len(online_success_bvids),
        "view_failure_count": sum(row["stage"] == "view" for row in failures),
        "online_failure_count": sum(row["stage"] == "online" for row in failures),
        "failed_bvids": sorted({row["bvid"] for row in failures}),
        "view_success_bvids": view_success_bvids, "view_failed_bvids": view_failed_bvids,
        "online_success_bvids": online_success_bvids, "online_failures": online_failures,
        "ignored_bvids": sorted(excluded),
        "failures": failures, "direct_api_calls": api_calls.value,
        "workers": workers, "dimensions": dimensions, "metrics": metrics,
    }


def initialize_schema(connection: Any) -> None:
    """Create or reconcile only the two final tables during explicit setup.

    A missing NOT NULL/unique structure on a populated incompatible table is
    allowed to fail loudly instead of silently coercing or deleting historical
    rows. MySQL DDL can auto-commit, so callers must not describe failure as a
    transactional rollback.
    """
    with connection.cursor() as cursor:
        cursor.execute(CREATE_VIDEOS_SQL)
        cursor.execute(CREATE_METRICS_SQL)
        for table, statements in (
            ("videos", ALTER_VIDEOS_SQL),
            ("video_metric_snapshot", ALTER_METRICS_SQL),
        ):
            cursor.execute(
                "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s", (table,))
            existing_columns = {str(row[0]) for row in cursor.fetchall()}
            delayed_id_modify: str | None = None
            for statement in statements:
                match = re.search(r" MODIFY (`[^`]+`) (.+)$", statement)
                if match:
                    column_name = match.group(1).strip("`")
                    if table == "video_metric_snapshot" and column_name == "id":
                        # AUTO_INCREMENT is only legal after id is indexed.  On an
                        # old table without id, add a plain nullable column first,
                        # establish PK(id), then apply the final definition below.
                        if column_name not in existing_columns:
                            cursor.execute(
                                "ALTER TABLE `video_metric_snapshot` "
                                "ADD COLUMN `id` bigint unsigned COMMENT '自增主键'")
                            existing_columns.add(column_name)
                        delayed_id_modify = statement
                        continue
                    if column_name not in existing_columns:
                        cursor.execute(
                            f"ALTER TABLE `{table}` ADD COLUMN {match.group(1)} {match.group(2)}")
                        existing_columns.add(column_name)
                    cursor.execute(statement)
                else:
                    cursor.execute(statement)  # table-level Chinese comment

            cursor.execute(
                "SELECT INDEX_NAME, NON_UNIQUE, "
                "GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ',') "
                "FROM information_schema.STATISTICS "
                "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s "
                "GROUP BY INDEX_NAME, NON_UNIQUE", (table,))
            indexes = {str(row[0]): (int(row[1]), str(row[2])) for row in cursor.fetchall()}
            expected = {
                "videos": {
                    "PRIMARY": (0, "bvid", "ALTER TABLE `videos` ADD PRIMARY KEY (`bvid`)"),
                    "uk_videos_aid": (0, "aid", "ALTER TABLE `videos` ADD UNIQUE KEY `uk_videos_aid` (`aid`)"),
                    "idx_videos_published_at": (1, "published_at", "ALTER TABLE `videos` ADD KEY `idx_videos_published_at` (`published_at`)"),
                },
                "video_metric_snapshot": {
                    "PRIMARY": (0, "id", "ALTER TABLE `video_metric_snapshot` ADD PRIMARY KEY (`id`)"),
                    "uk_video_metric_run_bvid": (0, "run_id,bvid", "ALTER TABLE `video_metric_snapshot` ADD UNIQUE KEY `uk_video_metric_run_bvid` (`run_id`,`bvid`)"),
                    "idx_video_metric_bvid_time": (1, "bvid,snapshot_at", "ALTER TABLE `video_metric_snapshot` ADD KEY `idx_video_metric_bvid_time` (`bvid`,`snapshot_at`)"),
                },
            }[table]
            for name, (non_unique, columns, add_sql) in expected.items():
                if name not in indexes:
                    if table == "video_metric_snapshot" and name == "PRIMARY":
                        cursor.execute(
                            "SELECT `id` FROM `video_metric_snapshot` WHERE `id` IS NULL LIMIT 1")
                        if cursor.fetchone() is not None:
                            raise RuntimeError(
                                "cannot add PRIMARY KEY(id): existing video_metric_snapshot rows have NULL id")
                        cursor.execute(
                            "SELECT `id` FROM `video_metric_snapshot` "
                            "GROUP BY `id` HAVING COUNT(*) > 1 LIMIT 1")
                        if cursor.fetchone() is not None:
                            raise RuntimeError(
                                "cannot add PRIMARY KEY(id): existing video_metric_snapshot rows have duplicate id")
                    cursor.execute(add_sql)
                elif indexes[name] != (non_unique, columns):
                    raise RuntimeError(
                        f"existing index {table}.{name} is incompatible: "
                        f"actual={indexes[name]}, expected={(non_unique, columns)}")
            if delayed_id_modify:
                cursor.execute(delayed_id_modify)


def validate_schema(connection: Any) -> None:
    """Read-only validation for the hourly path; never creates or alters tables."""
    problems: list[str] = []
    with connection.cursor() as cursor:
        for table, required_columns in REQUIRED_SCHEMA_COLUMNS.items():
            cursor.execute(
                "SELECT COLUMN_NAME, IS_NULLABLE, EXTRA FROM information_schema.COLUMNS "
                "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s",
                (table,),
            )
            column_metadata = {
                str(row[0]): {
                    "is_nullable": str(row[1]),
                    "extra": str(row[2] or ""),
                }
                for row in cursor.fetchall()
            }
            actual_columns = set(column_metadata)
            missing_columns = sorted(required_columns - actual_columns)
            if missing_columns:
                problems.append(f"{table} missing columns: {','.join(missing_columns)}")
            if table == "video_metric_snapshot" and "id" in column_metadata:
                id_extra = column_metadata["id"]["extra"].lower()
                if "auto_increment" not in id_extra.split():
                    problems.append(
                        "video_metric_snapshot.id must be AUTO_INCREMENT because snapshot "
                        "inserts do not provide id"
                    )

            cursor.execute(
                "SELECT INDEX_NAME, "
                "GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ',') "
                "FROM information_schema.STATISTICS "
                "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=%s AND NON_UNIQUE=0 "
                "GROUP BY INDEX_NAME",
                (table,),
            )
            unique_columns = {str(row[1]) for row in cursor.fetchall()}
            missing_unique = sorted(REQUIRED_UNIQUE_COLUMNS[table] - unique_columns)
            if missing_unique:
                problems.append(
                    f"{table} missing unique keys on: {','.join(missing_unique)}"
                )
    if problems:
        raise SchemaValidationError(
            "Database schema is not ready: " + "; ".join(problems)
            + ". Run bilibili_final_video_test.py --init-schema first."
        )


def known_bvids(connection: Any, input_path: Path) -> list[str]:
    values: list[str] = []
    with connection.cursor() as cursor:
        for table in ("videos", "video_metric_snapshot"):
            try:
                cursor.execute(f"SELECT DISTINCT bvid FROM `{table}`")
                values.extend(str(row[0]) for row in cursor.fetchall() if row and row[0])
            except pymysql.MySQLError:
                connection.rollback()
    if input_path.exists():
        values.extend(online.load_bvids(input_path))
    return list(dict.fromkeys(values))


def discover(
    connection: Any, input_path: Path, token: str, limit: int | None = None
) -> dict[str, Any]:
    """Use TikHub once, then a complete dynamic-WBI shadow list before known-BV fallback."""
    known = known_bvids(connection, input_path)
    tikhub_warning = None
    try:
        tikhub_bvids = hourly.fetch_tikhub_latest_bvids(token)
        if not tikhub_bvids:
            tikhub_warning = "TikHub returned no BV on page 1"
    except Exception as exc:
        tikhub_bvids = []
        tikhub_warning = f"{type(exc).__name__}: {exc}"
    if tikhub_bvids:
        merged = tikhub_bvids + [
            bvid for bvid in known if bvid not in tikhub_bvids
        ]
        return {
            "bvids": merged[:limit] if limit else merged,
            "discovered_bvids": tikhub_bvids,
            "discovery_source": "tikhub_latest_page",
            "discovery_degraded": False,
            "discovery_error": None,
            "tikhub_warning": None,
            "wbi_shadow_used": False,
            "wbi_reported_count": 0,
            "wbi_fetched_count": 0,
            "wbi_pages_fetched": 0,
            "wbi_error": None,
        }

    try:
        shadow = direct.fetch_all_upload_bvids(uid=direct.DEFAULT_UID, page_size=42)
        wbi_bvids = list(shadow["bvids"])
        merged = wbi_bvids + [bvid for bvid in known if bvid not in wbi_bvids]
        return {
            "bvids": merged[:limit] if limit else merged,
            "discovered_bvids": wbi_bvids,
            "discovery_source": "wbi_shadow_fallback",
            "discovery_degraded": False,
            "discovery_error": None,
            "tikhub_warning": tikhub_warning,
            "wbi_shadow_used": True,
            "wbi_reported_count": int(shadow["reported_count"]),
            "wbi_fetched_count": int(shadow["fetched_count"]),
            "wbi_pages_fetched": int(shadow["pages_fetched"]),
            "wbi_error": None,
        }
    except Exception as exc:
        wbi_error = f"{type(exc).__name__}: {exc}"
    discovery_error = (
        f"TikHub discovery failed: {tikhub_warning}; "
        f"WBI shadow discovery failed: {wbi_error}"
    )
    return {
        "bvids": known[:limit] if limit else known,
        "discovered_bvids": [],
        "discovery_source": "known_bvid_fallback",
        "discovery_degraded": True,
        "discovery_error": discovery_error,
        "tikhub_warning": tikhub_warning,
        "wbi_shadow_used": True,
        "wbi_reported_count": 0,
        "wbi_fetched_count": 0,
        "wbi_pages_fetched": 0,
        "wbi_error": wbi_error,
    }


def save_to_db(result: dict[str, Any], connection: Any) -> None:
    with connection.cursor() as cursor:
        for row in result["dimensions"]:
            cursor.execute(
                """INSERT INTO videos
                (bvid,aid,creator_uid,title,description,published_at,duration_seconds,cover_url,
                 category_id,category_name,copyright_type,parts_count,status,first_seen_at,last_seen_at,last_run_id)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                ON DUPLICATE KEY UPDATE aid=VALUES(aid),creator_uid=VALUES(creator_uid),
                title=VALUES(title),description=VALUES(description),published_at=VALUES(published_at),
                duration_seconds=VALUES(duration_seconds),cover_url=VALUES(cover_url),
                category_id=VALUES(category_id),category_name=VALUES(category_name),
                copyright_type=VALUES(copyright_type),parts_count=VALUES(parts_count),
                status=VALUES(status),last_seen_at=VALUES(last_seen_at),last_run_id=VALUES(last_run_id)""",
                tuple(row[key] for key in (
                    "bvid", "aid", "creator_uid", "title", "description", "published_at",
                    "duration_seconds", "cover_url", "category_id", "category_name", "copyright_type",
                    "parts_count", "status", "first_seen_at", "last_seen_at", "last_run_id")),
            )
        for row in result["metrics"]:
            cursor.execute(
                """INSERT INTO video_metric_snapshot
                (run_id,bvid,snapshot_at,view_count,like_count,coin_count,favorite_count,
                 share_count,reply_count,danmaku_count,vt_count,total_online_count)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                ON DUPLICATE KEY UPDATE snapshot_at=VALUES(snapshot_at),view_count=VALUES(view_count),
                like_count=VALUES(like_count),coin_count=VALUES(coin_count),
                favorite_count=VALUES(favorite_count),share_count=VALUES(share_count),
                reply_count=VALUES(reply_count),danmaku_count=VALUES(danmaku_count),
                vt_count=VALUES(vt_count),total_online_count=VALUES(total_online_count)""",
                tuple(row.get(key) for key in (
                    "run_id", "bvid", "snapshot_at", "view_count", "like_count", "coin_count",
                    "favorite_count", "share_count", "reply_count", "danmaku_count", "vt_count",
                    "total_online_count")),
            )


def persist_transactionally(result: dict[str, Any], connection: Any) -> None:
    try:
        save_to_db(result, connection)
        connection.commit()
    except Exception:
        connection.rollback()
        raise


def collection_status(result: dict[str, Any], discovery_degraded: bool) -> str:
    """Only failed video collection or failure of both discovery routes is partial."""
    return "completed" if not result.get("failures") and not discovery_degraded else "partial"


def exit_code_for_status(status: str) -> int:
    return {"completed": 0, "partial": 2, "skipped_overlap": 4}.get(status, 3)


def acquire_lock(connection: Any) -> bool:
    with connection.cursor() as cursor:
        cursor.execute("SELECT GET_LOCK(%s, 0)", (LOCK_NAME,))
        row = cursor.fetchone()
    return bool(row and row[0] == 1)


def release_lock(connection: Any) -> None:
    with connection.cursor() as cursor:
        cursor.execute("SELECT RELEASE_LOCK(%s)", (LOCK_NAME,))


def cleanup_connection(connection: Any, locked: bool, result: dict[str, Any]) -> None:
    """Best-effort cleanup; cleanup failures must not suppress notification/output."""
    warnings = result.setdefault("cleanup_warnings", [])
    if locked:
        try:
            release_lock(connection)
        except Exception as exc:
            warnings.append(f"release_lock failed: {type(exc).__name__}: {exc}")
    try:
        connection.close()
    except Exception as exc:
        warnings.append(f"connection.close failed: {type(exc).__name__}: {exc}")


def send_feishu(result: dict[str, Any]) -> None:
    webhook = os.environ.get("FEISHU_WEBHOOK")
    if not webhook:
        raise RuntimeError("Missing required environment variable: FEISHU_WEBHOOK")
    db_write = result.get("db_write") or {"status": "not_attempted"}
    target_database = result.get("target_database") or os.environ.get("BILIBILI_DB_NAME", DATABASE)
    environment = os.environ.get("BILIBILI_ENVIRONMENT", "local-test")
    heading = "B站方案B整点采集" if environment.lower() in ("production", "prod") else "【最终两表测试】B站视频采集"
    server_label = os.environ.get("BILIBILI_SERVER_LABEL", "未配置服务器标签")
    input_video_count = int(result.get("input_video_count", 0) or 0)
    video_success_count = int(result.get("video_success_count", 0) or 0)
    estimated_direct_requests = input_video_count + video_success_count
    failed_bvids = ",".join(result.get("failed_bvids") or []) or "无"
    discovery_labels = {
        "tikhub_latest_page": "TikHub最新一页",
        "wbi_shadow_fallback": "WBI影子兜底",
        "known_bvid_fallback": "数据库已知BV兜底",
    }
    discovery_source = result.get("discovery_source", "未执行")
    lines = [
        heading,
        f"服务器：{server_label}",
        f"数据库：{target_database}",
        f"状态：{result.get('status', 'failed')}",
        f"run_id：{result.get('run_id', '-')}",
        f"北京时间：{result.get('started_at_bj', '-')} 至 {result.get('finished_at_bj', '-')}",
        f"耗时：{result.get('elapsed_seconds', '-')}秒",
        f"并发线程：{result.get('workers', hourly.direct_workers())}",
        f"B站直连预计请求数：{estimated_direct_requests}",
        f"B站直连请求数：{result.get('direct_api_calls', 0)}",
        f"指标行数：{video_success_count}",
        f"视频数：{input_video_count}",
        f"在线人数快照数：{result.get('online_success_count', 0)}",
        "TikHub用途：仅发现新增BV",
        f"TikHub调用次数：{result.get('tikhub_api_calls', 0)}",
        f"新增BV发现方式：{discovery_labels.get(discovery_source, discovery_source)}",
        "视频明细、第一分P在线：B站直连接口",
        f"失败BV：{failed_bvids}",
    ]
    if result.get("wbi_shadow_used") and result.get("wbi_fetched_count"):
        lines.append(
            "WBI影子兜底："
            f"{result.get('wbi_fetched_count', 0)}个视频，"
            f"{result.get('wbi_pages_fetched', 0)}页"
        )
    if result.get("tikhub_warning"):
        lines.append(f"TikHub警告：{result['tikhub_warning']}")
    if result.get("wbi_error"):
        lines.append(f"WBI兜底失败：{result['wbi_error']}")
    db_status = db_write.get("status", "not_attempted")
    if db_status != "committed":
        lines.append(f"数据库提交状态：{db_status}")
    error = result.get("error") or result.get("discovery_error")
    if error:
        lines.append(f"异常：{error}")
    text = "\n".join(lines)
    body = json.dumps({"msg_type": "text", "content": {"text": text}}, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(webhook, data=body, headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(request, timeout=10) as response:
        payload = json.loads(response.read().decode("utf-8"))
    if payload.get("code", payload.get("StatusCode", 0)) != 0:
        raise RuntimeError(f"Feishu notification rejected: {payload}")


def notification_failure_exit_code(current_exit_code: int) -> int:
    """A completed collection must still fail systemd when notification fails."""
    return 5 if current_exit_code == 0 else current_exit_code


def main() -> int:
    parser = argparse.ArgumentParser(description="Run the final two-table Bilibili Scheme B collector.")
    parser.add_argument("--input", default=str(DEFAULT_INPUT))
    parser.add_argument("--output")
    parser.add_argument("--limit-videos", type=int)
    parser.add_argument(
        "--init-schema",
        action="store_true",
        help="Acquire the collector lock and explicitly create/repair the two tables, then exit.",
    )
    args = parser.parse_args()
    output = Path(
        args.output
        or (DEFAULT_SCHEMA_OUTPUT if args.init_schema else DEFAULT_OUTPUT)
    )
    output.parent.mkdir(parents=True, exist_ok=True)
    mode = "schema_init" if args.init_schema else "collection"
    result: dict[str, Any] = {
        "source": "bilibili_final_video_test",
        "mode": mode,
        "status": "failed",
        "tikhub_api_calls": 0,
        "db_write": {"database": DATABASE, "status": "not_attempted"},
        "schema_init": {"status": "not_requested"},
        "schema_validation": {"status": "not_attempted"},
    }
    connection = None
    locked = False
    data_write_attempted = False
    exit_code = 3
    try:
        db_config = collector_db_config()
        result["target_database"] = db_config["database"]
        result["db_write"]["database"] = db_config["database"]
        connection = pymysql.connect(**db_config)
        locked = acquire_lock(connection)
        if not locked:
            result.update({"status": "skipped_overlap", "error": "collector lock is already held"})
            if args.init_schema:
                result["schema_init"] = {"status": "skipped_overlap"}
            exit_code = 4
        elif args.init_schema:
            result["schema_init"] = {
                "status": "running",
                "transactionality": "MySQL DDL may auto-commit and is not rollback-safe",
            }
            initialize_schema(connection)
            result["schema_init"]["status"] = "completed"
            result["status"] = "completed"
            exit_code = 0
        else:
            result["schema_validation"] = {"status": "checking"}
            validate_schema(connection)
            result["schema_validation"] = {"status": "ready"}
            token = os.environ.get("TIKHUB_API_KEY")
            if not token:
                raise RuntimeError("Missing required environment variable: TIKHUB_API_KEY")
            discovery = discover(
                connection, Path(args.input), token, args.limit_videos
            )
            result = collect(discovery["bvids"])
            result.update({"mode": mode, "tikhub_api_calls": 1,
                           "tikhub_returned_bvid_count":
                               len(discovery["discovered_bvids"])
                               if discovery["discovery_source"] == "tikhub_latest_page"
                               else 0,
                           "tikhub_returned_bvids":
                               discovery["discovered_bvids"]
                               if discovery["discovery_source"] == "tikhub_latest_page"
                               else [],
                           "target_database": db_config["database"],
                           "schema_init": {"status": "not_requested"},
                           "schema_validation": {"status": "ready"},
                           **{key: value for key, value in discovery.items()
                              if key != "bvids"}})
            data_write_attempted = True
            persist_transactionally(result, connection)
            result["status"] = collection_status(
                result, bool(discovery["discovery_degraded"])
            )
            result["db_write"] = {"database": db_config["database"], "tables": ["videos", "video_metric_snapshot"],
                                  "status": "committed"}
            exit_code = exit_code_for_status(result["status"])
    except Exception as exc:
        if data_write_attempted and connection:
            try:
                connection.rollback()
            except Exception:
                pass
        result["error"] = f"{type(exc).__name__}: {exc}"
        if args.init_schema:
            result["schema_init"] = {
                "status": "failed",
                "transactionality": "MySQL DDL may have auto-committed; inspect schema before retrying",
            }
        elif result.get("schema_validation", {}).get("status") == "checking":
            result["schema_validation"] = {"status": "failed"}
        result["db_write"] = {
            "database": result.get("target_database", DATABASE),
            "tables": ["videos", "video_metric_snapshot"],
            "status": "rolled_back" if data_write_attempted else "not_attempted",
        }
    finally:
        if connection:
            cleanup_connection(connection, locked, result)
    if args.init_schema:
        result["notification"] = "not_applicable"
    else:
        try:
            send_feishu(result)
            result["notification"] = "sent"
        except Exception as exc:
            result["notification"] = f"failed: {type(exc).__name__}: {exc}"
            exit_code = notification_failure_exit_code(exit_code)
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
    print(f"run={result.get('run_id', '-')} videos={result.get('video_success_count', 0)} "
          f"online={result.get('online_success_count', 0)} tikhub={result.get('tikhub_api_calls', 0)} "
          f"failures={len(result.get('failures') or [])} output={output}")
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
