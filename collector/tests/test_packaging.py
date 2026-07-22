import ast
import unittest
from pathlib import Path


COLLECTOR_ROOT = Path(__file__).resolve().parents[1]
RUNTIME_FILES = {
    "bilibili_final_video_test.py",
    "bilibili_direct.py",
    "bilibili_hourly_direct.py",
    "bilibili_online_test.py",
    "collection_config.py",
    "time_utils.py",
}


class PackagingTests(unittest.TestCase):
    def test_runtime_import_closure_is_present(self):
        local_modules = {path.stem for path in COLLECTOR_ROOT.glob("*.py")}
        for filename in RUNTIME_FILES:
            source = (COLLECTOR_ROOT / filename).read_text(encoding="utf-8")
            tree = ast.parse(source)
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        if alias.name.startswith("bilibili_") or alias.name in {
                            "collection_config",
                            "time_utils",
                        }:
                            self.assertIn(alias.name, local_modules)
                elif isinstance(node, ast.ImportFrom) and node.module in {
                    "collection_config",
                    "time_utils",
                }:
                    self.assertIn(node.module, local_modules)

    def test_entry_only_writes_the_two_approved_business_tables(self):
        source = (COLLECTOR_ROOT / "bilibili_final_video_test.py").read_text(
            encoding="utf-8"
        )
        self.assertIn("INSERT INTO videos", source)
        self.assertIn("INSERT INTO video_metric_snapshot", source)
        self.assertNotIn("video_metric_snapshot_test", source)
        self.assertNotIn("video_parts_test", source)
        self.assertNotIn("online_snapshot_test", source)

    def test_deployment_has_no_implicit_timer_activation(self):
        install_script = (
            COLLECTOR_ROOT / "deploy" / "install_server.sh"
        ).read_text(encoding="utf-8")
        self.assertNotIn("enable --now", install_script)
        self.assertNotIn("start bilibili-collector.timer", install_script)


if __name__ == "__main__":
    unittest.main()
