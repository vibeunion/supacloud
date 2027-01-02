export const page = $state<{ params: { ref: string | undefined } }>({ params: { ref: "a" } });
export const t = {
  subscribe(run: (translate: (key: string, options?: { values?: Record<string, unknown> }) => string) => void) {
    run((key, options) => (options?.values ? `${key} ${Object.values(options.values).join(" ")}` : key));
    return () => {};
  },
};
export async function goto(_path: string): Promise<void> {}
