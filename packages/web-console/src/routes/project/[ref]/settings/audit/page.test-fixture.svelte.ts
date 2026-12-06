import { readable } from "svelte/store";
import en from "../../../../../lib/i18n/locales/en.json";

export const toast = {
  success: (_message: string) => {},
  error: (_message: string) => {},
  info: (_message: string) => {},
};

export const page = $state({
  params: { ref: "demo-app" },
  url: new URL("http://localhost/project/demo-app/settings/audit"),
});

export const t = readable((key: string, opts?: { values?: Record<string, unknown> }) => {
  const [section, name] = key.split(".");
  const group = en[section as keyof typeof en];
  let template = (group as Record<string, string> | undefined)?.[name!] ?? key;
  if (opts?.values) {
    for (const [k, v] of Object.entries(opts.values)) {
      template = template.replaceAll(`{${k}}`, String(v));
    }
  }
  return template;
});
