export type RecordedFerrisKeyCall = { url: string; method: string; body: unknown };
export const recordedCalls: RecordedFerrisKeyCall[] = [];
let activeHandler: ((url: string, options?: RequestInit) => Promise<Response>) | null = null;

export function setFerrisKeyTestHandler(
  handler: (url: string, options?: RequestInit) => Promise<Response>,
): void {
  recordedCalls.length = 0;
  activeHandler = handler;
}

export async function apiClient(url: string, options?: RequestInit): Promise<Response> {
  recordedCalls.push({
    url,
    method: options?.method ?? "GET",
    body: typeof options?.body === "string" ? JSON.parse(options.body) : null,
  });
  if (!activeHandler) return new Response("uninitialized", { status: 500 });
  return activeHandler(url, options);
}
