import { Cron } from "croner";

const CRON_FIELD_MAX_ITEMS = [60, 24, 31, 12, 8] as const;
const MAX_CRON_EXPRESSION_LENGTH = 256;

export function validScheduledFunctionCron(expression: string): boolean {
    if (!expression || expression.length > MAX_CRON_EXPRESSION_LENGTH) return false;
    const trimmed = expression.trim();
    if (!trimmed || /[?#]/.test(trimmed)) return false;
    const fields = trimmed.split(/\s+/);
    if (fields.length !== CRON_FIELD_MAX_ITEMS.length) return false;
    for (let index = 0; index < fields.length; index += 1) {
        const field = fields[index]!;
        const maxItems = CRON_FIELD_MAX_ITEMS[index]!;
        const parts = field.split(",");
        if (parts.length > maxItems || parts.some((part) => part.length === 0)) {
            return false;
        }
    }
    try {
        const job = new Cron(trimmed, { paused: true, legacyMode: false });
        const reachable = job.nextRun() !== null;
        job.stop();
        return reachable;
    } catch {
        return false;
    }
}
