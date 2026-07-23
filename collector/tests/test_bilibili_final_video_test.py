import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import bilibili_final_video_test as final


def view_payload(pages=None):
    return {"code": 0, "data": {
        "bvid": "BV1TEST", "aid": 123, "title": "标题", "desc": "简介",
        "pubdate": 1, "duration": 90, "pic": "https://example/cover.jpg",
        "tid": 201, "tname": "科学科普", "copyright": 1,
        "owner": {"mid": 86758610},
        "stat": {"view": 10, "like": 9, "coin": 8, "favorite": 7,
                 "share": 6, "reply": 5, "danmaku": 4, "vt": 3},
        "pages": pages if pages is not None else [
            {"cid": 111, "page": 1, "part": "P1", "duration": 40},
            {"cid": 222, "page": 2, "part": "P2", "duration": 50},
        ],
    }}


def discovery_outcome(bvids=None, source="tikhub_latest_page", degraded=False):
    values = list(bvids or ["BV1TEST"])
    return {
        "bvids": values,
        "discovered_bvids": values,
        "discovery_source": source,
        "discovery_degraded": degraded,
        "discovery_error": None,
        "tikhub_warning": None,
        "wbi_shadow_used": source == "wbi_shadow_fallback",
        "wbi_reported_count": len(values) if source == "wbi_shadow_fallback" else 0,
        "wbi_fetched_count": len(values) if source == "wbi_shadow_fallback" else 0,
        "wbi_pages_fetched": 1 if source == "wbi_shadow_fallback" else 0,
        "wbi_error": None,
    }


class FinalVideoCollectorTests(unittest.TestCase):
    def test_multi_part_calls_view_once_and_online_only_for_first_cid(self):
        with patch.dict(final.os.environ, {"BILIBILI_DIRECT_MIN_INTERVAL": "0"}), \
             patch.object(final.direct, "request_json_with_retries", return_value=view_payload()) as view, \
             patch.object(final.online, "fetch_online", return_value={"total_online_count": 12}) as live:
            result = final.collect(["BV1TEST", "BV1TEST"])
        self.assertEqual(view.call_count, 1)
        self.assertEqual(live.call_count, 1)
        self.assertEqual(live.call_args.args[0]["cid"], 111)
        self.assertEqual(result["metrics"][0]["total_online_count"], 12)
        self.assertEqual(result["direct_api_calls"], 0)  # mocks do not invoke on_attempt
        self.assertEqual(result["dimensions"][0]["parts_count"], 2)

    def test_online_total_is_not_summed_across_parts(self):
        with patch.dict(final.os.environ, {"BILIBILI_DIRECT_MIN_INTERVAL": "0"}), \
             patch.object(final.direct, "request_json_with_retries", return_value=view_payload()), \
             patch.object(final.online, "fetch_online", return_value={"total_online_count": 19}) as live:
            result = final.collect(["BV1TEST"])
        self.assertEqual(live.call_count, 1)
        self.assertEqual(result["metrics"][0]["total_online_count"], 19)

    def test_online_failure_keeps_metric_and_stores_null(self):
        with patch.dict(final.os.environ, {"BILIBILI_DIRECT_MIN_INTERVAL": "0"}), \
             patch.object(final.direct, "request_json_with_retries", return_value=view_payload()), \
             patch.object(final.online, "fetch_online", side_effect=TimeoutError("late")):
            result = final.collect(["BV1TEST"])
        self.assertEqual(result["video_success_count"], 1)
        self.assertIsNone(result["metrics"][0]["total_online_count"])
        self.assertEqual(result["online_failure_count"], 1)
        self.assertEqual(result["failures"][0]["cid"], 111)

    def test_online_missing_total_is_failure_and_metric_remains(self):
        with patch.dict(final.os.environ, {"BILIBILI_DIRECT_MIN_INTERVAL": "0"}), \
             patch.object(final.direct, "request_json_with_retries", return_value=view_payload()), \
             patch.object(final.online, "fetch_online", return_value={"total_online_count": None}):
            result = final.collect(["BV1TEST"])
        self.assertEqual(result["video_success_count"], 1)
        self.assertIsNone(result["metrics"][0]["total_online_count"])
        self.assertEqual(result["online_failure_count"], 1)
        self.assertIn("no total_online_count", result["online_failures"][0]["error"])

    def test_schema_is_exactly_two_clean_chinese_business_tables(self):
        ddl = final.CREATE_VIDEOS_SQL + final.CREATE_METRICS_SQL
        self.assertIn("一行代表一个BV视频稿件", final.CREATE_VIDEOS_SQL)
        self.assertIn("一行代表一个采集批次中的一个BV视频", final.CREATE_METRICS_SQL)
        self.assertIn("使用该视频第一分P CID查询得到的采集时点在线人数，不累加各分P，不是累计人数", ddl)
        self.assertIn("varchar(1000) DEFAULT NULL COMMENT '视频标题；最长1000字符，与历史正式表兼容'", ddl)
        self.assertIn("COMMENT '采集批次UUID'", ddl)
        self.assertNotIn("raw_json", ddl)
        self.assertNotIn("cid`", ddl.lower())
        self.assertNotIn("FOREIGN KEY", ddl.upper())
        self.assertIn("UNIQUE KEY `uk_video_metric_run_bvid` (`run_id`,`bvid`)", ddl)

    def test_initialize_schema_repairs_comments_on_existing_tables(self):
        cursor = MagicMock()
        cursor.fetchone.return_value = None
        connection = MagicMock()
        connection.cursor.return_value.__enter__.return_value = cursor
        final.initialize_schema(connection)
        statements = [call.args[0] for call in cursor.execute.call_args_list]
        self.assertEqual(statements[0], final.CREATE_VIDEOS_SQL)
        self.assertEqual(statements[1], final.CREATE_METRICS_SQL)
        self.assertTrue(any("MODIFY `title`" in sql and "视频标题" in sql for sql in statements))
        self.assertTrue(any("MODIFY `total_online_count`" in sql and "不是累计人数" in sql
                            for sql in statements))
        self.assertTrue(any("ALTER TABLE `videos` COMMENT=" in sql for sql in statements))
        self.assertTrue(any("ALTER TABLE `video_metric_snapshot` COMMENT=" in sql for sql in statements))
        self.assertTrue(any("ADD COLUMN `title`" in sql for sql in statements))
        self.assertTrue(any("ADD UNIQUE KEY `uk_videos_aid`" in sql for sql in statements))
        self.assertTrue(any("ADD UNIQUE KEY `uk_video_metric_run_bvid`" in sql for sql in statements))
        add_id = next(i for i, sql in enumerate(statements)
                      if "ADD COLUMN `id` bigint unsigned" in sql)
        add_pk = next(i for i, sql in enumerate(statements)
                      if "ADD PRIMARY KEY (`id`)" in sql)
        modify_id = next(i for i, sql in enumerate(statements)
                         if "MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT" in sql)
        self.assertLess(add_id, add_pk)
        self.assertLess(add_pk, modify_id)
        self.assertNotIn("AUTO_INCREMENT", statements[add_id])
        connection.commit.assert_not_called()
        connection.rollback.assert_not_called()

    def test_initialize_schema_does_not_duplicate_compatible_indexes(self):
        cursor = MagicMock()
        video_columns = [(name,) for name in (
            "bvid", "aid", "creator_uid", "title", "description", "published_at",
            "duration_seconds", "cover_url", "category_id", "category_name", "copyright_type",
            "parts_count", "status", "first_seen_at", "last_seen_at", "last_run_id")]
        metric_columns = [(name,) for name in (
            "id", "run_id", "bvid", "snapshot_at", "view_count", "like_count", "coin_count",
            "favorite_count", "share_count", "reply_count", "danmaku_count", "vt_count",
            "total_online_count")]
        cursor.fetchall.side_effect = [
            video_columns,
            [("PRIMARY", 0, "bvid"), ("uk_videos_aid", 0, "aid"),
             ("idx_videos_published_at", 1, "published_at")],
            metric_columns,
            [("PRIMARY", 0, "id"), ("uk_video_metric_run_bvid", 0, "run_id,bvid"),
             ("idx_video_metric_bvid_time", 1, "bvid,snapshot_at")],
        ]
        connection = MagicMock()
        connection.cursor.return_value.__enter__.return_value = cursor
        final.initialize_schema(connection)
        sql = "\n".join(str(call.args[0]) for call in cursor.execute.call_args_list)
        self.assertNotIn("ADD UNIQUE KEY", sql)
        self.assertNotIn("ADD PRIMARY KEY", sql)

    def test_validate_schema_is_read_only_and_accepts_required_contract(self):
        cursor = MagicMock()
        cursor.fetchall.side_effect = [
            [(name, "YES", "") for name in final.REQUIRED_SCHEMA_COLUMNS["videos"]],
            [("PRIMARY", "bvid"), ("uk_videos_aid", "aid")],
            [
                (name, "NO" if name == "id" else "YES", "auto_increment" if name == "id" else "")
                for name in final.REQUIRED_SCHEMA_COLUMNS["video_metric_snapshot"]
            ],
            [("PRIMARY", "id"), ("uk_video_metric_run_bvid", "run_id,bvid")],
        ]
        connection = MagicMock()
        connection.cursor.return_value.__enter__.return_value = cursor
        final.validate_schema(connection)
        sql = "\n".join(str(call.args[0]) for call in cursor.execute.call_args_list)
        self.assertNotIn("CREATE TABLE", sql)
        self.assertNotIn("ALTER TABLE", sql)
        self.assertNotIn("INSERT INTO", sql)
        connection.commit.assert_not_called()
        connection.rollback.assert_not_called()

    def test_validate_schema_rejects_snapshot_id_without_auto_increment(self):
        cursor = MagicMock()
        cursor.fetchall.side_effect = [
            [(name, "YES", "") for name in final.REQUIRED_SCHEMA_COLUMNS["videos"]],
            [("PRIMARY", "bvid"), ("uk_videos_aid", "aid")],
            [
                (name, "NO" if name == "id" else "YES", "")
                for name in final.REQUIRED_SCHEMA_COLUMNS["video_metric_snapshot"]
            ],
            [("PRIMARY", "id"), ("uk_video_metric_run_bvid", "run_id,bvid")],
        ]
        connection = MagicMock()
        connection.cursor.return_value.__enter__.return_value = cursor
        with self.assertRaisesRegex(
            final.SchemaValidationError,
            "id must be AUTO_INCREMENT.*--init-schema",
        ):
            final.validate_schema(connection)

    def test_validate_schema_rejects_missing_columns_and_unique_keys(self):
        cursor = MagicMock()
        cursor.fetchall.side_effect = [[], [], [], []]
        connection = MagicMock()
        connection.cursor.return_value.__enter__.return_value = cursor
        with self.assertRaisesRegex(final.SchemaValidationError, "--init-schema"):
            final.validate_schema(connection)

    def test_save_writes_only_videos_and_metric_snapshot(self):
        cursor = MagicMock()
        connection = MagicMock()
        connection.cursor.return_value.__enter__.return_value = cursor
        _, metric, _ = final.parse_view(view_payload(), "BV1TEST", "r" * 36, final.beijing_now())
        dimension, _, _ = final.parse_view(view_payload(), "BV1TEST", "r" * 36, final.beijing_now())
        final.save_to_db({"dimensions": [dimension], "metrics": [metric]}, connection)
        sql = "\n".join(call.args[0] for call in cursor.execute.call_args_list)
        self.assertIn("INSERT INTO videos", sql)
        self.assertIn("INSERT INTO video_metric_snapshot", sql)
        self.assertNotIn("video_parts", sql)
        self.assertNotIn("online_snapshot", sql)

    def test_transaction_commits_and_rolls_back_on_error(self):
        connection = MagicMock()
        with patch.object(final, "save_to_db"):
            final.persist_transactionally({}, connection)
        connection.commit.assert_called_once()
        with patch.object(final, "save_to_db", side_effect=RuntimeError("db")):
            with self.assertRaises(RuntimeError):
                final.persist_transactionally({}, connection)
        connection.rollback.assert_called_once()

    def test_discovery_calls_tikhub_once_and_merges_known(self):
        connection = MagicMock()
        with patch.object(final, "known_bvids", return_value=["BVDB"]), \
             patch.object(final.hourly, "fetch_tikhub_latest_bvids", return_value=["BVLIVE"]) as fetch, \
             patch.object(final.direct, "fetch_all_upload_bvids") as shadow:
            outcome = final.discover(connection, Path("unused"), "token")
        self.assertEqual(outcome["bvids"], ["BVLIVE", "BVDB"])
        self.assertEqual(outcome["discovered_bvids"], ["BVLIVE"])
        self.assertEqual(outcome["discovery_source"], "tikhub_latest_page")
        self.assertFalse(outcome["discovery_degraded"])
        self.assertIsNone(outcome["discovery_error"])
        fetch.assert_called_once_with("token")
        shadow.assert_not_called()

    def test_default_ignored_bvid_is_filtered_before_http(self):
        with patch.object(final.direct, "request_json_with_retries") as view:
            result = final.collect(["BV1xm421L7XN"])
        view.assert_not_called()
        self.assertEqual(result["input_video_count"], 0)
        self.assertIn("BV1xm421L7XN", result["ignored_bvids"])

    def test_degraded_tikhub_forces_partial_status(self):
        self.assertEqual(final.collection_status({"failures": []}, True), "partial")
        self.assertEqual(final.collection_status({"failures": []}, False), "completed")

    def test_tikhub_400_uses_complete_wbi_shadow_and_keeps_completed_status(self):
        with patch.object(final, "known_bvids", return_value=["BVDB"]), \
             patch.object(
                 final.hourly, "fetch_tikhub_latest_bvids",
                 side_effect=RuntimeError("TikHub HTTP 400"),
             ) as fetch, \
             patch.object(final.direct, "fetch_all_upload_bvids", return_value={
                 "reported_count": 2,
                 "fetched_count": 2,
                 "pages_fetched": 1,
                 "bvids": ["BVNEW", "BVDB"],
             }) as shadow:
            outcome = final.discover(MagicMock(), Path("unused"), "token")
        self.assertEqual(outcome["bvids"], ["BVNEW", "BVDB"])
        self.assertEqual(outcome["discovery_source"], "wbi_shadow_fallback")
        self.assertFalse(outcome["discovery_degraded"])
        self.assertIn("HTTP 400", outcome["tikhub_warning"])
        self.assertEqual(outcome["wbi_fetched_count"], 2)
        self.assertEqual(final.collection_status({"failures": []}, False), "completed")
        fetch.assert_called_once_with("token")
        shadow.assert_called_once_with(uid=final.direct.DEFAULT_UID, page_size=42)

    def test_empty_tikhub_uses_wbi_shadow(self):
        with patch.object(final, "known_bvids", return_value=["BVDB"]), \
             patch.object(final.hourly, "fetch_tikhub_latest_bvids", return_value=[]), \
             patch.object(final.direct, "fetch_all_upload_bvids", return_value={
                 "reported_count": 1,
                 "fetched_count": 1,
                 "pages_fetched": 1,
                 "bvids": ["BVNEW"],
             }):
            outcome = final.discover(MagicMock(), Path("unused"), "token")
        self.assertEqual(outcome["bvids"], ["BVNEW", "BVDB"])
        self.assertEqual(outcome["discovery_source"], "wbi_shadow_fallback")
        self.assertIn("no BV", outcome["tikhub_warning"])
        self.assertFalse(outcome["discovery_degraded"])

    def test_both_discovery_routes_fail_and_known_bvids_are_partial_fallback(self):
        with patch.object(final, "known_bvids", return_value=["BVDB"]), \
             patch.object(
                 final.hourly, "fetch_tikhub_latest_bvids",
                 side_effect=RuntimeError("TikHub HTTP 400"),
             ), \
             patch.object(
                 final.direct, "fetch_all_upload_bvids",
                 side_effect=final.direct.BilibiliDirectError("HTTP 412"),
             ):
            outcome = final.discover(MagicMock(), Path("unused"), "token")
        self.assertEqual(outcome["bvids"], ["BVDB"])
        self.assertEqual(outcome["discovery_source"], "known_bvid_fallback")
        self.assertTrue(outcome["discovery_degraded"])
        self.assertIn("TikHub", outcome["discovery_error"])
        self.assertIn("WBI", outcome["discovery_error"])

    def test_independent_lock_name_is_used(self):
        cursor = MagicMock()
        cursor.fetchone.return_value = (1,)
        connection = MagicMock()
        connection.cursor.return_value.__enter__.return_value = cursor
        self.assertTrue(final.acquire_lock(connection))
        self.assertIn("final_video_test", final.LOCK_NAME)
        self.assertNotEqual(final.LOCK_NAME, final.hourly.DIRECT_LOCK_NAME)
        self.assertEqual(cursor.execute.call_args.args[1], (final.LOCK_NAME,))
        final.release_lock(connection)

    def test_cleanup_errors_are_recorded_without_raising(self):
        connection = MagicMock()
        connection.close.side_effect = RuntimeError("socket closed")
        result = {}
        with patch.object(final, "release_lock", side_effect=RuntimeError("connection lost")):
            final.cleanup_connection(connection, True, result)
        self.assertEqual(len(result["cleanup_warnings"]), 2)
        self.assertIn("release_lock failed", result["cleanup_warnings"][0])
        self.assertIn("connection.close failed", result["cleanup_warnings"][1])

    def test_exit_code_matches_final_status(self):
        self.assertEqual(final.exit_code_for_status("completed"), 0)
        self.assertEqual(final.exit_code_for_status("partial"), 2)
        self.assertNotEqual(final.exit_code_for_status("failed"), 0)

    def test_production_feishu_summary_has_exact_order_values_and_retry_counts(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps({"code": 0}).encode()
        result = {
            "status": "completed", "run_id": "run-1", "tikhub_api_calls": 1,
            "video_success_count": 170, "input_video_count": 170,
            "online_success_count": 168, "direct_api_calls": 343,
            "failed_bvids": ["BVVIEWFAIL", "BVONLINEFAIL"], "workers": 6,
            "started_at_bj": "2026-07-21 15:30:00",
            "finished_at_bj": "2026-07-21 15:30:12",
            "elapsed_seconds": 12.5, "target_database": "bilibili_data_v2",
            "db_write": {"status": "committed"},
        }
        env = {
            "FEISHU_WEBHOOK": "https://example/hook",
            "BILIBILI_ENVIRONMENT": "production",
            "BILIBILI_SERVER_LABEL": "阿里云生产机",
        }
        with patch.dict(final.os.environ, env, clear=True), \
             patch.object(final.urllib.request, "urlopen", return_value=response) as urlopen:
            final.send_feishu(result)
        body = json.loads(urlopen.call_args.args[0].data.decode("utf-8"))
        self.assertEqual(body["content"]["text"].splitlines(), [
            "B站方案B整点采集",
            "服务器：阿里云生产机",
            "数据库：bilibili_data_v2",
            "状态：completed",
            "run_id：run-1",
            "北京时间：2026-07-21 15:30:00 至 2026-07-21 15:30:12",
            "耗时：12.5秒",
            "并发线程：6",
            "B站直连预计请求数：340",
            "B站直连请求数：343",
            "指标行数：170",
            "视频数：170",
            "在线人数快照数：168",
            "TikHub用途：仅发现新增BV",
            "TikHub调用次数：1",
            "新增BV发现方式：未执行",
            "视频明细、第一分P在线：B站直连接口",
            "失败BV：BVVIEWFAIL,BVONLINEFAIL",
        ])

    def test_feishu_reports_successful_wbi_shadow_without_an_exception(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps({"code": 0}).encode()
        result = {
            "status": "completed",
            "input_video_count": 171,
            "video_success_count": 171,
            "online_success_count": 171,
            "failed_bvids": [],
            "db_write": {"status": "committed"},
            "discovery_source": "wbi_shadow_fallback",
            "wbi_shadow_used": True,
            "wbi_fetched_count": 171,
            "wbi_pages_fetched": 5,
            "tikhub_warning": "RuntimeError: TikHub HTTP 400",
        }
        with patch.dict(
            final.os.environ, {"FEISHU_WEBHOOK": "https://example/hook"}, clear=True
        ), patch.object(
            final.urllib.request, "urlopen", return_value=response
        ) as urlopen:
            final.send_feishu(result)
        text = json.loads(
            urlopen.call_args.args[0].data.decode("utf-8")
        )["content"]["text"]
        self.assertIn("新增BV发现方式：WBI影子兜底", text)
        self.assertIn("WBI影子兜底：171个视频，5页", text)
        self.assertIn("TikHub警告：RuntimeError: TikHub HTTP 400", text)
        self.assertNotIn("异常：", text)

    def test_feishu_uses_none_when_there_are_no_failed_bvids(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps({"code": 0}).encode()
        result = {"status": "completed", "input_video_count": 1, "video_success_count": 1,
                  "failed_bvids": [], "db_write": {"status": "committed"}}
        with patch.dict(final.os.environ, {"FEISHU_WEBHOOK": "https://example/hook"}, clear=True), \
             patch.object(final.urllib.request, "urlopen", return_value=response) as urlopen:
            final.send_feishu(result)
        text = json.loads(urlopen.call_args.args[0].data.decode("utf-8"))["content"]["text"]
        self.assertEqual(text.splitlines()[-1], "失败BV：无")

    def test_feishu_does_not_claim_commit_after_db_failure(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps({"code": 0}).encode()
        result = {"status": "failed", "run_id": "run-fail", "tikhub_api_calls": 1,
                  "input_video_count": 170, "video_success_count": 0,
                  "direct_api_calls": 3, "failed_bvids": ["BVFAIL"],
                  "error": "MySQL commit failed", "db_write": {"status": "rolled_back"}}
        with patch.dict(final.os.environ, {"FEISHU_WEBHOOK": "https://example/hook"}), \
             patch.object(final.urllib.request, "urlopen", return_value=response) as urlopen:
            final.send_feishu(result)
        text = json.loads(urlopen.call_args.args[0].data.decode("utf-8"))["content"]["text"]
        self.assertIn("失败BV：BVFAIL", text)
        self.assertIn("数据库提交状态：rolled_back", text)
        self.assertIn("异常：MySQL commit failed", text)
        self.assertNotIn("数据库提交状态：committed", text)

    def test_production_feishu_heading_and_notification_exit_code(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps({"code": 0}).encode()
        with patch.dict(final.os.environ, {
                "FEISHU_WEBHOOK": "https://example/hook", "BILIBILI_ENVIRONMENT": "production"}), \
             patch.object(final.urllib.request, "urlopen", return_value=response) as urlopen:
            final.send_feishu({"status": "completed", "db_write": {"status": "committed"}})
        text = json.loads(urlopen.call_args.args[0].data.decode("utf-8"))["content"]["text"]
        self.assertTrue(text.startswith("B站方案B整点采集\n"))
        self.assertNotIn("测试", text.splitlines()[0])
        self.assertEqual(final.notification_failure_exit_code(0), 5)
        self.assertEqual(final.notification_failure_exit_code(2), 2)

    def test_default_main_locks_validates_and_never_runs_schema_ddl(self):
        events = []
        connection = MagicMock()
        env = {
            "BILIBILI_DB_HOST": "db.example.invalid",
            "BILIBILI_DB_USER": "collector",
            "BILIBILI_DB_PASSWORD": "TEST_PASSWORD_SENTINEL",
            "BILIBILI_DB_NAME": "collector_test_db",
            "TIKHUB_API_KEY": "TEST_TOKEN_SENTINEL",
        }
        collected = {
            "source": "bilibili_final_video_test",
            "run_id": "run-1",
            "failures": [],
            "failed_bvids": [],
            "input_video_count": 1,
            "video_success_count": 1,
            "online_success_count": 1,
            "direct_api_calls": 2,
        }
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "result.json"
            with patch.dict(os.environ, env, clear=True), \
                 patch.object(sys, "argv", ["collector", "--output", str(output)]), \
                 patch.object(final.pymysql, "connect", return_value=connection), \
                 patch.object(final, "acquire_lock", side_effect=lambda _c: events.append("lock") or True), \
                 patch.object(final, "validate_schema", side_effect=lambda _c: events.append("validate")), \
                 patch.object(final, "initialize_schema") as initialize, \
                 patch.object(final, "discover", return_value=discovery_outcome()), \
                 patch.object(final, "collect", return_value=collected), \
                 patch.object(final, "persist_transactionally") as persist, \
                 patch.object(final, "cleanup_connection"), \
                 patch.object(final, "send_feishu"):
                code = final.main()
            payload = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(code, 0)
        self.assertEqual(events, ["lock", "validate"])
        initialize.assert_not_called()
        persist.assert_called_once()
        self.assertEqual(payload["schema_validation"]["status"], "ready")
        self.assertEqual(payload["db_write"]["status"], "committed")

    def test_init_schema_acquires_lock_before_ddl_and_skips_collection(self):
        events = []
        connection = MagicMock()
        env = {
            "BILIBILI_DB_HOST": "db.example.invalid",
            "BILIBILI_DB_USER": "collector",
            "BILIBILI_DB_PASSWORD": "TEST_PASSWORD_SENTINEL",
            "BILIBILI_DB_NAME": "collector_test_db",
        }
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "schema.json"
            with patch.dict(os.environ, env, clear=True), \
                 patch.object(sys, "argv", ["collector", "--init-schema", "--output", str(output)]), \
                 patch.object(final.pymysql, "connect", return_value=connection), \
                 patch.object(final, "acquire_lock", side_effect=lambda _c: events.append("lock") or True), \
                 patch.object(final, "initialize_schema", side_effect=lambda _c: events.append("ddl")), \
                 patch.object(final, "discover") as discover, \
                 patch.object(final, "release_lock", side_effect=lambda _c: events.append("release")), \
                 patch.object(final, "send_feishu") as notify:
                code = final.main()
            payload = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(code, 0)
        self.assertEqual(events, ["lock", "ddl", "release"])
        connection.close.assert_called_once()
        discover.assert_not_called()
        notify.assert_not_called()
        self.assertEqual(payload["schema_init"]["status"], "completed")
        self.assertEqual(payload["db_write"]["status"], "not_attempted")

    def test_missing_schema_rejects_collection_before_discovery(self):
        connection = MagicMock()
        env = {
            "BILIBILI_DB_HOST": "db.example.invalid",
            "BILIBILI_DB_USER": "collector",
            "BILIBILI_DB_PASSWORD": "TEST_PASSWORD_SENTINEL",
            "BILIBILI_DB_NAME": "collector_test_db",
            "TIKHUB_API_KEY": "TEST_TOKEN_SENTINEL",
        }
        error = final.SchemaValidationError(
            "Database schema is not ready. Run bilibili_final_video_test.py --init-schema first."
        )
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "missing.json"
            with patch.dict(os.environ, env, clear=True), \
                 patch.object(sys, "argv", ["collector", "--output", str(output)]), \
                 patch.object(final.pymysql, "connect", return_value=connection), \
                 patch.object(final, "acquire_lock", return_value=True), \
                 patch.object(final, "validate_schema", side_effect=error), \
                 patch.object(final, "discover") as discover, \
                 patch.object(final, "collect") as collect, \
                 patch.object(final, "cleanup_connection"), \
                 patch.object(final, "send_feishu"):
                code = final.main()
            payload = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(code, 3)
        discover.assert_not_called()
        collect.assert_not_called()
        self.assertEqual(payload["schema_validation"]["status"], "failed")
        self.assertEqual(payload["db_write"]["status"], "not_attempted")
        self.assertIn("--init-schema", payload["error"])

    def test_init_schema_failure_never_claims_transactional_rollback(self):
        connection = MagicMock()
        env = {
            "BILIBILI_DB_HOST": "db.example.invalid",
            "BILIBILI_DB_USER": "collector",
            "BILIBILI_DB_PASSWORD": "TEST_PASSWORD_SENTINEL",
            "BILIBILI_DB_NAME": "collector_test_db",
        }
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "schema-failed.json"
            with patch.dict(os.environ, env, clear=True), \
                 patch.object(sys, "argv", ["collector", "--init-schema", "--output", str(output)]), \
                 patch.object(final.pymysql, "connect", return_value=connection), \
                 patch.object(final, "acquire_lock", return_value=True), \
                 patch.object(final, "initialize_schema", side_effect=RuntimeError("DDL failed")), \
                 patch.object(final, "release_lock") as release:
                code = final.main()
            payload = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(code, 3)
        connection.rollback.assert_not_called()
        self.assertEqual(payload["schema_init"]["status"], "failed")
        self.assertEqual(payload["db_write"]["status"], "not_attempted")
        self.assertNotIn("rolled_back", json.dumps(payload))
        release.assert_called_once_with(connection)


if __name__ == "__main__":
    unittest.main()
