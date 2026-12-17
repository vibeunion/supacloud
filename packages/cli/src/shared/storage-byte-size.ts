export function parseStorageByteSize(value: unknown): number | null {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value === "number") {
        return Number.isSafeInteger(value) && value > 0 ? value : null;
    }
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
        const numeric = Number(trimmed);
        return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
    }
    const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(b|bytes?|kb|kib|mb|mib|gb|gib|tb|tib)$/i);
    if (!match || !match[1] || !match[2]) return null;
    const amount = Number.parseFloat(match[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unit = match[2].toLowerCase();
    const multiplier =
        unit === "kb" || unit === "kib"
            ? 1024
            : unit === "mb" || unit === "mib"
                ? 1024 ** 2
                : unit === "gb" || unit === "gib"
                    ? 1024 ** 3
                    : unit === "tb" || unit === "tib"
                        ? 1024 ** 4
                        : 1;
    const bytes = Math.floor(amount * multiplier);
    return Number.isFinite(bytes) && bytes > 0 && bytes <= Number.MAX_SAFE_INTEGER ? bytes : null;
}
