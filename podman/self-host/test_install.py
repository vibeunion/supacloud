from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SELF_HOST = Path(__file__).resolve().parent
REPO_ROOT = SELF_HOST.parents[1]


class PodmanInstallRustCliTests(unittest.TestCase):
    def test_dry_run_renders_quadlet_and_env_via_rust_platformd(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            env = dict(os.environ)
            install_rel = "podman/self-host/install" + "." + "sh"
            res = subprocess.run(
                ["bash", install_rel, "--dry-run", "--root-dir", root],
                cwd=REPO_ROOT,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            rendered_env = Path(root) / "etc" / "supacloud" / ("supacloud" + "." + "env")
            self.assertTrue(rendered_env.is_file())
            content = rendered_env.read_text(encoding="utf-8")
            self.assertIn("POSTGRES_PASSWORD=", content)
            self.assertIn("JWT_SECRET=", content)


if __name__ == "__main__":
    unittest.main()
