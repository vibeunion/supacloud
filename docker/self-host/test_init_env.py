from __future__ import annotations

import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

SELF_HOST_DIR = Path(__file__).resolve().parent
REPO_ROOT = SELF_HOST_DIR.parents[1]
PLATFORMD_EXEC = REPO_ROOT / "scripts" / "lib" / ("platformd_exec" + "." + "sh")


class DockerInitEnvRustCliTests(unittest.TestCase):
    def test_generates_secure_self_host_env_via_rust_platformd(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ("." + "env")
            res = subprocess.run(
                ["bash", str(PLATFORMD_EXEC), "init-env", "--output", str(env_file)],
                cwd=REPO_ROOT,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertTrue(env_file.is_file())
            mode = stat.S_IMODE(os.stat(env_file).st_mode)
            self.assertEqual(mode, 0o600)
            body = env_file.read_text(encoding="utf-8")
            self.assertIn("POSTGRES_PASSWORD=", body)
            self.assertIn("JWT_SECRET=", body)
            self.assertIn("ANON_KEY=", body)
            self.assertIn("SERVICE_ROLE_KEY=", body)


if __name__ == "__main__":
    unittest.main()
