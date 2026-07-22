from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "export_bilibili_test_dashboard.py"
SPEC = importlib.util.spec_from_file_location("dashboard_exporter", SCRIPT)
exporter = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(exporter)

V2_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "export_bilibili_data_v2_dashboard.py"
V2_SPEC = importlib.util.spec_from_file_location("dashboard_exporter_v2", V2_SCRIPT)
v2_exporter = importlib.util.module_from_spec(V2_SPEC)
assert V2_SPEC and V2_SPEC.loader
V2_SPEC.loader.exec_module(v2_exporter)


class FakeCursor:
    def __init__(self):
        self.queries = []
        self.rows = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def execute(self, query):
        self.queries.append(query)
        if "FROM `videos`" in query:
            self.rows = [{"bvid": "BV1A", "title": "标题", "published_at": datetime(2026, 7, 20, 17, 0)}]
        elif "FROM `video_metric_snapshot_test`" in query:
            self.rows = [
                {"run_id": "r1", "collected_at": datetime(2026, 7, 21, 12, 18), "bvid": "BV1A", "view_count": 10},
                {"run_id": "r2", "collected_at": datetime(2026, 7, 21, 13, 18), "bvid": "BV1A", "view_count": 15},
            ]
        else:
            raise AssertionError(f"unexpected query: {query}")

    def fetchall(self):
        return self.rows


class FakeConnection:
    def __init__(self):
        self.fake_cursor = FakeCursor()

    def cursor(self):
        return self.fake_cursor


class FakeV2Cursor(FakeCursor):
    def execute(self, query):
        self.queries.append(query)
        if query == v2_exporter.VIDEOS_SQL:
            self.rows = [{"bvid": "BV2A", "aid": 2001, "title": "V2标题", "published_at": datetime(2026, 7, 22, 9, 0), "cover_url": "https://i.example/cover.jpg"}]
        elif query == v2_exporter.SNAPSHOTS_SQL:
            self.rows = [
                {"run_id": "v2-r1", "snapshot_at": datetime(2026, 7, 22, 12, 30), "bvid": "BV2A", "view_count": 20, "like_count": 3, "coin_count": 2, "favorite_count": 1, "share_count": 0, "reply_count": 4, "danmaku_count": 5, "total_online_count": 6},
                {"run_id": "v2-r2", "snapshot_at": datetime(2026, 7, 22, 13, 30), "bvid": "BV2A", "view_count": 25, "like_count": 4, "coin_count": 2, "favorite_count": 2, "share_count": 1, "reply_count": 4, "danmaku_count": 7, "total_online_count": None},
            ]
        else:
            raise AssertionError(f"unexpected V2 query: {query}")


class FakeV2Connection:
    def __init__(self):
        self.fake_cursor = FakeV2Cursor()

    def cursor(self):
        return self.fake_cursor


class ExporterTests(unittest.TestCase):
    def test_config_requires_dedicated_legacy_variables_and_forces_database(self):
        config = exporter.database_config({
            "LEGACY_TEST_DB_HOST": "legacy.example",
            "LEGACY_TEST_DB_USER": "readonly",
            "LEGACY_TEST_DB_PASSWORD": "legacy-secret",
            "BILIBILI_DB_HOST": "new-rds.example",
            "BILIBILI_DB_NAME": "production",
            "BILIBILI_DB_PASSWORD": "new-secret",
        })
        self.assertEqual(config["host"], "legacy.example")
        self.assertEqual(config["user"], "readonly")
        self.assertEqual(config["database"], "bilibili_test")
        self.assertEqual(config["password"], "legacy-secret")

    def test_config_rejects_missing_legacy_host_or_user(self):
        with self.assertRaises(RuntimeError):
            exporter.database_config({"LEGACY_TEST_DB_PASSWORD": "legacy-secret"})

    def test_payload_only_selects_two_legacy_tables_and_excludes_secrets(self):
        connection = FakeConnection()
        payload = exporter.build_payload(connection, datetime(2026, 7, 21, 21, 5, tzinfo=exporter.BEIJING))
        self.assertEqual(len(connection.fake_cursor.queries), 2)
        self.assertTrue(all(query.lstrip().upper().startswith("SELECT") for query in connection.fake_cursor.queries))
        self.assertEqual(payload["source"]["dataKind"], "database_export")
        self.assertEqual(payload["source"]["tables"], ["videos", "video_metric_snapshot_test"])
        serialized = json.dumps(payload, ensure_ascii=False).lower()
        for forbidden in ("password", "host", "user", "raw_json", "legacy-secret"):
            self.assertNotIn(forbidden, serialized)

    def test_atomic_write_replaces_target_without_leaving_temp_file(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "dashboard.json"
            output.write_text("old", encoding="utf-8")
            exporter.atomic_write_json({"ok": True}, output)
            self.assertEqual(json.loads(output.read_text(encoding="utf-8")), {"ok": True})
            self.assertEqual(list(output.parent.glob(f".{output.name}.*.tmp")), [])


class V2ExporterTests(unittest.TestCase):
    def test_v2_config_accepts_only_target_namespace_and_forces_database(self):
        config = v2_exporter.database_config({
            "TARGET_V2_DB_HOST": "v2-rds.example",
            "TARGET_V2_DB_PORT": "3307",
            "TARGET_V2_DB_USER": "readonly",
            "TARGET_V2_DB_PASSWORD": "v2-secret",
            "LEGACY_TEST_DB_HOST": "legacy.example",
            "LEGACY_TEST_DB_PASSWORD": "legacy-secret",
            "BILIBILI_DB_HOST": "production.example",
            "BILIBILI_DB_PASSWORD": "production-secret",
        })
        self.assertEqual(config["host"], "v2-rds.example")
        self.assertEqual(config["port"], 3307)
        self.assertEqual(config["user"], "readonly")
        self.assertEqual(config["password"], "v2-secret")
        self.assertEqual(config["database"], "bilibili_data_v2")
        with self.assertRaises(RuntimeError):
            v2_exporter.database_config({"LEGACY_TEST_DB_PASSWORD": "legacy-secret", "BILIBILI_DB_PASSWORD": "production-secret"})

    def test_v2_payload_executes_only_two_selects_and_maps_snapshot_at(self):
        connection = FakeV2Connection()
        payload = v2_exporter.build_payload(connection, datetime(2026, 7, 22, 14, 0, tzinfo=v2_exporter.BEIJING))
        self.assertEqual(connection.fake_cursor.queries, [v2_exporter.VIDEOS_SQL, v2_exporter.SNAPSHOTS_SQL])
        self.assertTrue(all(query.lstrip().upper().startswith("SELECT") for query in connection.fake_cursor.queries))
        self.assertEqual(payload["source"], {
            "dataKind": "database_export_v2",
            "database": "bilibili_data_v2",
            "tables": ["videos", "video_metric_snapshot"],
            "exportedAt": "2026-07-22T14:00:00+08:00",
            "expectedVideoCount": 1,
            "videoCount": 1,
            "snapshotCount": 2,
            "runCount": 2,
        })
        self.assertEqual(payload["videos"], [{"bvid": "BV2A", "aid": 2001, "title": "V2标题", "publishedAt": "2026-07-22T09:00:00+08:00", "coverUrl": "https://i.example/cover.jpg"}])
        self.assertEqual(payload["snapshots"][0], {"runId": "v2-r1", "collectedAt": "2026-07-22T12:30:00+08:00", "bvid": "BV2A", "viewCount": 20, "likeCount": 3, "coinCount": 2, "favoriteCount": 1, "shareCount": 0, "replyCount": 4, "danmakuCount": 5, "totalOnlineCount": 6})
        serialized = json.dumps(payload, ensure_ascii=False).lower()
        for forbidden in ("password", "host", "user", "raw_json", "v2-secret", "v2-rds.example", "legacy-secret", "production-secret"):
            self.assertNotIn(forbidden, serialized)

    def test_v2_atomic_write_replaces_target_without_temp_files(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "v2-dashboard.json"
            output.write_text('{"stale":true}', encoding="utf-8")
            v2_exporter.atomic_write_json({"fresh": True}, output)
            self.assertEqual(json.loads(output.read_text(encoding="utf-8")), {"fresh": True})
            self.assertEqual(list(output.parent.glob(f".{output.name}.*.tmp")), [])


if __name__ == "__main__":
    unittest.main()
