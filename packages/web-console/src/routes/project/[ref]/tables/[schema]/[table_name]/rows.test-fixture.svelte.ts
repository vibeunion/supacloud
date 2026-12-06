import type { ApiRequestInit } from "../../../../../../lib/api";
import en from "../../../../../../lib/i18n/locales/en.json";

export const page = $state({ params: { ref: "a", schema: "public", table_name: "users" } });
export const fixture = $state({ tenant: { tenantId: "a" } });
export const columns = [
  {
    column_name: "id", data_type: "text", udt_name: "text", is_nullable: "NO",
    column_default: null, is_primary_key: true, primary_key_position: 1,
  },
  {
    column_name: "payload", data_type: "jsonb", udt_name: "jsonb", is_nullable: "YES",
    column_default: null, is_primary_key: false, primary_key_position: null,
  },
];
export function apiClient(url: string, options: ApiRequestInit = {}): Promise<Response> {
  return fetch(new URL(url, window.location.origin), options);
}
export function resolve(path: string, params: { ref: string }): string {
  return path.replace("[ref]", encodeURIComponent(params.ref));
}
export const t = {
  subscribe(run: (fn: (key: string, options?: { default?: string }) => string) => void) {
    run((key, options) => {
      const [section, name] = key.split(".");
      const group: unknown = Object.entries(en).find(([k]) => k === section)?.[1];
      if (typeof group !== "object" || group === null) return options?.default ?? key;
      const value: unknown = Object.entries(group).find(([k]) => k === name)?.[1];
      return typeof value === "string" ? value : options?.default ?? key;
    });
    return () => {};
  },
};
