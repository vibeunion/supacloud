import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { spawn } from "bun";

const REPO_ROOT = join(import.meta.dir, "../../../..");

export interface ImageGatewayHandle {
    url: string;
    port: number;
    stop: () => Promise<void>;
}

export function findImageGatewayBinary(): string {
    const candidates = [
        join(REPO_ROOT, "dist/supacloud-image"),
        join(REPO_ROOT, "crates/target/release/supacloud-image"),
        join(REPO_ROOT, "crates/target/debug/supacloud-image"),
        join(REPO_ROOT, "crates/image-gateway/target/release/supacloud-image"),
        join(REPO_ROOT, "crates/image-gateway/target/debug/supacloud-image"),
    ];
    for (const candidate of candidates) {
        if (existsSync(candidate)) {
            return candidate;
        }
    }
    throw new Error(
        `Rust supacloud-image binary not found. Checked: ${candidates.join(", ")}. Run bash scripts/build_supacloud_image.sh first.`,
    );
}

async function allocateEphemeralPort(): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
        const srv = createServer();
        srv.unref();
        srv.on("error", reject);
        srv.listen(0, "127.0.0.1", () => {
            const addr = srv.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            srv.close((err) => {
                if (err) reject(err);
                else resolve(port);
            });
        });
    });
}

export async function startImageGateway(
    envOverrides: Record<string, string> = {},
): Promise<ImageGatewayHandle> {
    const bin = findImageGatewayBinary();
    const port = await allocateEphemeralPort();
    const url = `http://127.0.0.1:${port}`;

    const cleanEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !key.startsWith("IMGPROXY_")) {
            cleanEnv[key] = value;
        }
    }
    cleanEnv.IMAGE_SERVICE_HOST = "127.0.0.1";
    cleanEnv.IMAGE_SERVICE_PORT = String(port);
    for (const [key, value] of Object.entries(envOverrides)) {
        cleanEnv[key] = value;
    }

    const proc = spawn({
        cmd: [bin],
        cwd: REPO_ROOT,
        env: cleanEnv,
        stdout: "ignore",
        stderr: "pipe",
    });

    const deadline = Date.now() + 10_000;
    let healthy = false;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`${url}/healthcheck`);
            if (res.status === 200) {
                healthy = true;
                break;
            }
        } catch {
            // waiting for listener
        }
        if (proc.exitCode !== null) {
            break;
        }
        await Bun.sleep(40);
    }

    if (!healthy) {
        const stderrText = proc.stderr ? await new Response(proc.stderr).text() : "";
        proc.kill();
        await proc.exited;
        throw new Error(`supacloud-image failed healthcheck at ${url}: ${stderrText}`);
    }

    return {
        url,
        port,
        stop: async () => {
            if (proc.exitCode === null) {
                proc.kill("SIGTERM");
                await proc.exited;
            }
        },
    };
}

export function signImgproxyPath(
    path: string,
    key: Buffer,
    salt: Buffer,
    signatureSize = 32,
): string {
    const digest = createHmac("sha256", key)
        .update(salt)
        .update(path)
        .digest();
    return digest.subarray(0, Math.min(signatureSize, digest.length)).toString("base64url");
}
