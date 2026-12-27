"""讓 CI 跑到 Node 寫的行為測試（tests/frontend_behaviour.js）。

那份測試把真正的 app.js 載進 Node，逐一釘住前端修過的 bug。找不到 node 時要失敗而不是跳過：
悄悄跳過的測試等於沒有。
"""
import shutil
import subprocess
import unittest
from pathlib import Path


class FrontendBehaviourTests(unittest.TestCase):
    def test_node_suite_passes(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "這份測試需要 node")
        run = subprocess.run([node, str(Path(__file__).with_name("frontend_behaviour.js"))],
                             capture_output=True, text=True, timeout=120)
        summary = [line for line in run.stdout.splitlines() if line.lstrip("#ℹ ").startswith(("tests ", "pass ", "fail "))]
        print("\nnode:", " / ".join(line.lstrip("#ℹ ") for line in summary))
        self.assertEqual(run.returncode, 0, run.stdout[-6000:] + run.stderr[-2000:])


if __name__ == "__main__":
    unittest.main()
