import json
import os
import urllib.parse
import urllib.error
import unittest
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock, patch

import bilibili_direct as direct
import bilibili_final_video_test as final
import bilibili_hourly_direct as hourly
import bilibili_online_test as online
import collection_config
from time_utils import beijing_now, epoch_to_beijing


class RuntimeHelperTests(unittest.TestCase):
    def test_tikhub_request_uses_page_not_pn(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(
            {"code": 200, "data": {"code": 0, "data": {"list": {"vlist": []}}}}
        ).encode()
        with patch.object(hourly.urllib.request, "urlopen", return_value=response) as urlopen:
            hourly.fetch_tikhub_latest_bvids("token")
        query = urllib.parse.parse_qs(
            urllib.parse.urlparse(urlopen.call_args.args[0].full_url).query
        )
        self.assertEqual(query["page"], ["1"])
        self.assertNotIn("pn", query)

    def test_tikhub_retries_transient_http_400(self):
        failed = urllib.error.HTTPError(
            "https://example.invalid", 400, "Bad Request", {}, None
        )
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(
            {
                "code": 200,
                "data": {
                    "code": 0,
                    "data": {"list": {"vlist": [{"bvid": "BVRETRY0001"}]}},
                },
            }
        ).encode()
        with patch.object(
            hourly.urllib.request, "urlopen", side_effect=[failed, response]
        ) as urlopen, patch.object(hourly.time, "sleep") as sleep:
            result = hourly.fetch_tikhub_latest_bvids("token")
        self.assertEqual(result, ["BVRETRY0001"])
        self.assertEqual(urlopen.call_count, 2)
        sleep.assert_called_once_with(2)

    def test_wbi_shadow_fetches_every_page_and_verifies_count(self):
        keys = direct.WbiKeys("7cd084941338484aae1ad9425b84077c", "4932caff0ff746eab6f01bf08b70ac45")
        pages = [
            {"reported_count": 3, "bvids": ["BV1", "BV2"]},
            {"reported_count": 3, "bvids": ["BV3"]},
        ]
        with patch.object(direct, "fetch_wbi_keys", return_value=keys), \
             patch.object(direct, "fetch_upload_page", side_effect=pages) as fetch, \
             patch.object(direct.time, "sleep"):
            result = direct.fetch_all_upload_bvids(uid=86758610, page_size=2)
        self.assertEqual(result["bvids"], ["BV1", "BV2", "BV3"])
        self.assertEqual(result["reported_count"], 3)
        self.assertEqual(result["pages_fetched"], 2)
        self.assertEqual(fetch.call_count, 2)

    def test_wbi_shadow_rejects_incomplete_result(self):
        keys = direct.WbiKeys("7cd084941338484aae1ad9425b84077c", "4932caff0ff746eab6f01bf08b70ac45")
        with patch.object(direct, "fetch_wbi_keys", return_value=keys), \
             patch.object(
                 direct,
                 "fetch_upload_page",
                 return_value={"reported_count": 3, "bvids": ["BV1", "BV2"]},
             ), patch.object(direct.time, "sleep"):
            with self.assertRaises(direct.BilibiliDirectError):
                direct.fetch_all_upload_bvids(uid=86758610, page_size=2)

    def test_database_config_requires_explicit_deployment_variables(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(RuntimeError):
                final.collector_db_config()

        expected = {
            "BILIBILI_DB_HOST": "db.example.invalid",
            "BILIBILI_DB_USER": "collector_test_user",
            "BILIBILI_DB_PASSWORD": "TEST_PASSWORD_SENTINEL",
            "BILIBILI_DB_NAME": "collector_test_db",
        }
        with patch.dict(os.environ, expected, clear=True):
            config = final.collector_db_config()
        self.assertEqual(config["host"], expected["BILIBILI_DB_HOST"])
        self.assertEqual(config["user"], expected["BILIBILI_DB_USER"])
        self.assertEqual(config["database"], expected["BILIBILI_DB_NAME"])

    def test_tikhub_parser_deduplicates_page_one_bvids(self):
        payload = {
            "code": 200,
            "data": {
                "code": 0,
                "data": {
                    "list": {
                        "vlist": [
                            {"bvid": "BVTEST00001"},
                            {"bvid": "BVTEST00001"},
                            {"bvid": "BVTEST00002"},
                        ]
                    }
                },
            },
        }
        self.assertEqual(
            hourly.parse_tikhub_post_bvids(payload),
            ["BVTEST00001", "BVTEST00002"],
        )

    def test_direct_retry_stops_on_risk_control_response(self):
        with patch.object(
            direct,
            "request_json",
            return_value={"code": -352, "message": "risk control"},
        ) as request:
            with self.assertRaises(direct.BilibiliDirectError):
                direct.request_json_with_retries("https://example.invalid", retries=3)
        request.assert_called_once()

    def test_online_helper_uses_aid_and_first_cid(self):
        response = {"code": 0, "data": {"total": 8, "count": 3}}
        with patch.object(direct, "request_json_with_retries", return_value=response) as request:
            parsed = online.fetch_online(
                {"bvid": "BVTEST00001", "aid": 10, "cid": 20},
                retries=1,
                timeout=5,
            )
        self.assertEqual(parsed["total_online_count"], 8)
        request.assert_called_once_with(
            online.ONLINE_TOTAL_URL,
            {"aid": 10, "cid": 20},
            retries=1,
            timeout=5,
        )

    def test_ignored_bvids_are_additive(self):
        with patch.dict(
            os.environ,
            {"BILIBILI_IGNORED_BVIDS": "BVTEST00001, BVTEST00002"},
            clear=True,
        ):
            ignored = collection_config.ignored_bvids()
        self.assertIn("BVTEST00001", ignored)
        self.assertIn("BVTEST00002", ignored)
        self.assertTrue(collection_config.DEFAULT_IGNORED_BVIDS.issubset(ignored))

    def test_beijing_time_helpers_return_naive_database_values(self):
        self.assertEqual(epoch_to_beijing(1), datetime(1970, 1, 1, 8, 0, 1))
        self.assertIsNone(beijing_now().tzinfo)

    def test_optional_local_snapshot_can_seed_known_bvids_without_exports_in_repo(self):
        connection = MagicMock()
        cursor = connection.cursor.return_value.__enter__.return_value
        cursor.fetchall.side_effect = [[("BVDB000001",)], [("BVDB000002",)]]
        with TemporaryDirectory() as directory:
            snapshot = Path(directory) / "seed.json"
            snapshot.write_text(
                '{"metrics":[{"bvid":"BVLOCAL001"}]}', encoding="utf-8"
            )
            values = final.known_bvids(connection, snapshot)
        self.assertEqual(values, ["BVDB000001", "BVDB000002", "BVLOCAL001"])
        queries = [call.args[0] for call in cursor.execute.call_args_list]
        self.assertEqual(
            queries,
            [
                "SELECT DISTINCT bvid FROM `videos`",
                "SELECT DISTINCT bvid FROM `video_metric_snapshot`",
            ],
        )


if __name__ == "__main__":
    unittest.main()
