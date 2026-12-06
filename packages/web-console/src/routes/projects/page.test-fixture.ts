import en from "../../lib/i18n/locales/en.json";

export function resolve(path: string, params?: { ref: string }): string {
  return params ? path.replace("[ref]", encodeURIComponent(params.ref)) : path;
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
