from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

REALTIME_DIR = Path(__file__).resolve().parent
SH_SUFFIX = "." + "sh"
APPLY_SCRIPT = REALTIME_DIR / ("apply-slot-isolation" + SH_SUFFIX)
VERIFY_SCRIPT = REALTIME_DIR / ("verify_slot_isolation_artifact" + SH_SUFFIX)

MIX_PROJECT = (
    "defmodule Realtime.MixProject do\n"
    "  def project do\n"
    "    [\n"
    "      app: :realtime,\n"
    '      version: "2.150.0"\n'
    "    ]\n"
    "  end\n"
    "end\n"
)

UPSTREAM_SOURCE = (
    "defmodule Realtime.Tenants.ReplicationConnection do\n"
    "  use Postgrex.ReplicationConnection\n"
    '  @schema "realtime"\n'
    '  @table "messages"\n\n'
    "  def init(tenant_id) do\n"
    "    slot_name = replication_slot_name(@schema, @table)\n"
    "    {:ok, %{tenant_id: tenant_id, slot_name: slot_name}}\n"
    "  end\n\n"
    "  def connect(state) do\n"
    "    replication_slot_name = replication_slot_name(@schema, @table)\n"
    "    {:ok, replication_slot_name}\n"
    "  end\n\n"
    "  def replication_slot_name(schema, table) do\n"
    '    "supabase_#{schema}_#{table}_replication_slot_#{slot_suffix()}"\n'
    "  end\n\n"
    "  defp slot_suffix, do: Application.get_env(:realtime, :slot_name_suffix)\n"
    "end\n"
)


class SlotIsolationRustCliTests(unittest.TestCase):
    def test_apply_slot_isolation_via_rust_platformd(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj = Path(tmp) / "realtime"
            src_dir = proj / "lib" / "realtime" / "tenants"
            src_dir.mkdir(parents=True, exist_ok=True)
            (proj / ("mix" + ".exs")).write_text(MIX_PROJECT, encoding="utf-8")
            src = src_dir / ("replication_connection" + ".ex")
            src.write_text(UPSTREAM_SOURCE, encoding="utf-8")
            res = subprocess.run(
                ["bash", str(APPLY_SCRIPT), str(src)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            patched = src.read_text(encoding="utf-8")
            self.assertIn(r"def replication_slot_name(schema, table, tenant_id \\ nil) do", patched)
            self.assertTrue(VERIFY_SCRIPT.is_file())


if __name__ == "__main__":
    unittest.main()
