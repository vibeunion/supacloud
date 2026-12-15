import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface LiteBackendHandle {
    readonly anonKey?: string;
    fetch(req: Request | string, init?: RequestInit): Promise<Response>;
    close(): Promise<void>;
}

export type LiteScopedQuery = <T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
) => Promise<{ rows: T[] }>;

export interface LiteDatabaseHandle {
    exec(sql: string): Promise<void>;
    query<T>(sql: string): Promise<{ rows: T[] }>;
    withContext<R>(
        ctx: { readonly role: string; readonly claims?: Readonly<Record<string, unknown>> },
        fn: (query: LiteScopedQuery) => Promise<R>,
    ): Promise<R>;
    close(): Promise<void>;
}

export async function loadLiteCreateBackend(): Promise<
    (opts: { host: string; log: () => void }) => Promise<LiteBackendHandle>
> {
    const liteRuntimePath = resolve(import.meta.dir, "../../../../supacloud-lite/src/runtime/index.ts");
    const mod = (await import(pathToFileURL(liteRuntimePath).href)) as {
        createBackend: (opts: { host: string; log: () => void }) => Promise<LiteBackendHandle>;
    };
    return mod.createBackend;
}

export async function loadLiteDatabase(): Promise<{
    create(dataDir: string): Promise<LiteDatabaseHandle>;
}> {
    const liteDbPath = resolve(import.meta.dir, "../../../../supacloud-lite/src/runtime/db/database.ts");
    const mod = (await import(pathToFileURL(liteDbPath).href)) as {
        Database: {
            create(dataDir: string): Promise<LiteDatabaseHandle>;
        };
    };
    return mod.Database;
}
