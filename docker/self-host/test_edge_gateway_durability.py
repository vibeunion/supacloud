import unittest
from pathlib import Path

SELF_HOST_DIR = Path(__file__).resolve().parent


class EdgeGatewayDurabilityTests(unittest.TestCase):
    def test_edge_gateway_compose_contract_is_autonomous_and_durable(self) -> None:
        compose = (SELF_HOST_DIR / "docker-compose.yml").read_text(encoding="utf-8")
        dockerfile = (SELF_HOST_DIR / "edge-gateway.Dockerfile").read_text(encoding="utf-8")

        self.assertIn("SUPACLOUD_GATEWAY_ADMIN_URL: http://edge-gateway:2019", compose)
        self.assertIn("SUPACLOUD_GATEWAY_CONFIG_PATH: /etc/supacloud/pingap/pingap.toml", compose)
        self.assertIn("SUPACLOUD_GATEWAY_STATE_DIR: /var/lib/supacloud/pingap", compose)
        self.assertIn("pingap-managed-config:/etc/supacloud/pingap", compose)
        self.assertIn("pingap-managed-state:/var/lib/supacloud/pingap", compose)

        gw_start = compose.index("\n  edge-gateway:\n")
        gw_end = compose.index("\nvolumes:\n", gw_start)
        gw_block = compose[gw_start:gw_end]
        self.assertNotIn("depends_on:", gw_block)
        self.assertIn("${GATEWAY_HTTP_PORT:-8000}:80", gw_block)
        self.assertIn("${GATEWAY_HTTPS_PORT:-8443}:443", gw_block)
        self.assertIn("http://127.0.0.1:2019/health", gw_block)

        self.assertIn("SUPACLOUD_GATEWAY_ADMIN_ADDR=0.0.0.0:2019", dockerfile)
        self.assertIn("/usr/local/bin/supacloud-edge-gateway", dockerfile)


if __name__ == "__main__":
    unittest.main()
