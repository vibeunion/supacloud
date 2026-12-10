// Health of one tenant's Postrust runtime, as the reconcile sweep and the
// generation attestation both need to read it.

// Postrust answers readiness by reading `SELECT 1` through the tenant pool, so
// a pool that cannot hand a connection out -- every permit held by a request
// that will never finish -- answers 503 here while the process is still up and
// the root path still answers. Probing the root alone reported such a tenant
// healthy, and the reconcile sweep never restarted it: the tenant stayed down
// until an operator restarted Postrust by hand.
const POSTRUST_READINESS_PATH = "/_/ready";

// What an older Postrust, one without `/_/ready`, has to answer.
const POSTRUST_LEGACY_HEALTH_PATHS = ["/"] as const;

// Longer than the tenant's `db-pool-acquisition-timeout` (10s by default) so a
// wedged pool reports its own 503 instead of the probe giving up first, and
// still short enough that one unreachable tenant cannot hold up the sweep.
const POSTRUST_HEALTH_TIMEOUT_MS = 15_000;

type PostrustProbe = { kind: "ready" } | { kind: "absent" } | { kind: "failed"; detail: string };

async function probePostrustPath(
    port: number,
    path: string,
    fetcher: typeof fetch,
): Promise<PostrustProbe> {
    try {
        const res = await fetcher(`http://127.0.0.1:${port}${path}`, {
            signal: AbortSignal.timeout(POSTRUST_HEALTH_TIMEOUT_MS),
        });
        if (res.status >= 500) return { kind: "failed", detail: `${path} HTTP ${res.status}` };
        // A binary without the readiness route answers 404 there, and a client
        // error on the API's own path is the runtime telling us it is up --
        // the same answer the root probe has always taken as healthy.
        return res.status === 404 ? { kind: "absent" } : { kind: "ready" };
    } catch (error: unknown) {
        return {
            kind: "failed",
            detail: `${path} ${error instanceof Error ? error.message : String(error)}`,
        };
    }
}

export async function probePostrustHealth(
    port: number,
    fetcher: typeof fetch = fetch,
): Promise<{ healthy: boolean; last_error: string | null }> {
    const readiness = await probePostrustPath(port, POSTRUST_READINESS_PATH, fetcher);
    if (readiness.kind === "failed") {
        // Readiness failing is the answer. Trying a path that does not touch
        // the database would only hide a tenant that cannot serve requests.
        return {
            healthy: false,
            last_error: `Postrust health checks failed: ${readiness.detail}`,
        };
    }

    const failures: string[] = [];
    // A binary older than `/_/ready` answers 404 there and is still healthy
    // when its own root path answers below 500: a client error is a runtime
    // response, not a fault, which is how this probe has always read it.
    for (const path of readiness.kind === "absent" ? POSTRUST_LEGACY_HEALTH_PATHS : []) {
        const legacy = await probePostrustPath(port, path, fetcher);
        if (legacy.kind === "failed") failures.push(legacy.detail);
    }

    return failures.length === 0
        ? { healthy: true, last_error: null }
        : { healthy: false, last_error: `Postrust health checks failed: ${failures.join("; ")}` };
}
