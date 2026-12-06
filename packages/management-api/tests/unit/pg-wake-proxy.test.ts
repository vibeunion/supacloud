import { afterEach, describe, expect, test } from "bun:test";
import {
  encodePgErrorResponse,
  encodePgSslRequestPacket,
  encodePgStartupPacket,
  parsePgStartupPacket,
  PgWakeProxy,
} from "../../src/services/pg-wake-proxy.service";

const serversToClose: Array<{ stop(closeActiveConnections?: boolean): void }> = [];

afterEach(() => {
  while (serversToClose.length > 0) {
    serversToClose.pop()?.stop(true);
  }
});

describe("PG wire-protocol transparent cold-wake proxy", () => {
  test("parses SSLRequest, StartupMessage, and encodes ErrorResponse", () => {
    const sslPkt = parsePgStartupPacket(encodePgSslRequestPacket());
    expect(sslPkt).toEqual({ kind: "ssl_request", packetLength: 8 });

    const startupBytes = encodePgStartupPacket({ user: "postgres", database: "supa_demo123" });
    const parsed = parsePgStartupPacket(startupBytes);
    expect(parsed.kind).toBe("startup");
    if (parsed.kind === "startup") {
      expect(parsed.database).toBe("supa_demo123");
      expect(parsed.user).toBe("postgres");
    }

    const err = encodePgErrorResponse("57P03", "Project sleeping");
    expect(err.toString("ascii", 0, 1)).toBe("E");
    expect(err.toString("utf8")).toContain("57P03");
    expect(err.toString("utf8")).toContain("Project sleeping");
  });

  test("handles SSLRequest -> N, wakes project on StartupMessage, and replays startup bytes upstream", async () => {
    const upstreamReceived: Buffer[] = [];
    const upstream = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, chunk) {
          upstreamReceived.push(Buffer.from(chunk));
          // Send synthetic AuthenticationOk ('R', len=8, auth=0)
          const ok = Buffer.from([0x52, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00]);
          socket.write(ok);
        },
        open() {},
        close() {},
        error() {},
      },
    });
    serversToClose.push(upstream);

    const wokeRefs: string[] = [];
    const proxy = new PgWakeProxy({
      bindHost: "127.0.0.1",
      listenPort: 0,
      upstreamHost: "127.0.0.1",
      upstreamPort: upstream.port,
      onBeforeConnect: async (ref) => {
        wokeRefs.push(ref);
        return { allowed: true };
      },
    });
    const proxyPort = proxy.start();
    serversToClose.push(proxy);

    const replies: Buffer[] = [];
    const done = new Promise<void>((resolve, reject) => {
      void Bun.connect({
        hostname: "127.0.0.1",
        port: proxyPort,
        socket: {
          open(sock) {
            sock.write(encodePgSslRequestPacket());
          },
          data(sock, raw) {
            const buf = Buffer.from(raw);
            replies.push(buf);
            if (replies.length === 1 && buf.toString("ascii") === "N") {
              sock.write(encodePgStartupPacket({ user: "authenticator", database: "supa_alpha99" }));
              return;
            }
            sock.end();
            resolve();
          },
          error(_s, err) {
            reject(err);
          },
          connectError(_s, err) {
            reject(err);
          },
        },
      });
    });

    await done;
    expect(wokeRefs).toEqual(["alpha99"]);
    expect(replies[0]?.toString("ascii")).toBe("N");
    expect(replies[1]?.subarray(0, 1).toString("ascii")).toBe("R");
    const joinedUpstream = Buffer.concat(upstreamReceived);
    const replayed = parsePgStartupPacket(joinedUpstream);
    expect(replayed.kind).toBe("startup");
    if (replayed.kind === "startup") {
      expect(replayed.database).toBe("supa_alpha99");
    }
  });

  test("returns PG ErrorResponse 57P03 when project wake is denied", async () => {
    const proxy = new PgWakeProxy({
      bindHost: "127.0.0.1",
      listenPort: 0,
      upstreamHost: "127.0.0.1",
      upstreamPort: 1, // never dialed
      onBeforeConnect: async () => ({ allowed: false, reason: "PROJECT_SLEEPING" }),
    });
    const proxyPort = proxy.start();
    serversToClose.push(proxy);

    const reply = await new Promise<Buffer>((resolve, reject) => {
      void Bun.connect({
        hostname: "127.0.0.1",
        port: proxyPort,
        socket: {
          open(sock) {
            sock.write(encodePgStartupPacket({ user: "postgres", database: "supa_sleepy1" }));
          },
          data(sock, raw) {
            const buf = Buffer.from(raw);
            sock.end();
            resolve(buf);
          },
          error(_s, err) {
            reject(err);
          },
          connectError(_s, err) {
            reject(err);
          },
        },
      });
    });

    expect(reply.toString("ascii", 0, 1)).toBe("E");
    expect(reply.toString("utf8")).toContain("57P03");
    expect(reply.toString("utf8")).toContain("PROJECT_SLEEPING");
  });
});
