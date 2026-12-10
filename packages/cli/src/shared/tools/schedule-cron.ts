const CRON_PART_PATTERN = /^(\*|([0-9]+)(?:-([0-9]+))?)(?:\/([0-9]+))?$/;
const CRON_FIELD_BOUNDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
const MAX_CRON_EXPRESSION_LENGTH = 256;

function boundedCronInteger(input: string, minimum: number, maximum: number): boolean {
    const parsed = Number(input);
    return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum;
}

function validCronPart(part: string, minimum: number, maximum: number): boolean {
    const match = CRON_PART_PATTERN.exec(part);
    if (!match) return false;
    const start = match[1] === "*" ? minimum : Number(match[2]);
    const end = match[1] === "*" ? maximum : Number(match[3] ?? match[2]);
    const step = Number(match[4] ?? "1");
    return boundedCronInteger(String(start), minimum, maximum)
        && boundedCronInteger(String(end), minimum, maximum) && start <= end
        && boundedCronInteger(String(step), 1, maximum - minimum + 1);
}

function validCronField(field: string, minimum: number, maximum: number): boolean {
    const parts = field.split(",");
    return parts.length <= maximum - minimum + 1
        && parts.every((part) => part.length > 0 && validCronPart(part, minimum, maximum));
}

export function validScheduledFunctionCron(expression: string): boolean {
    if (!expression || expression.length > MAX_CRON_EXPRESSION_LENGTH) return false;
    const fields = expression.trim().split(/\s+/);
    return fields.length === CRON_FIELD_BOUNDS.length
        && fields.every((field, index) => {
            const [minimum, maximum] = CRON_FIELD_BOUNDS[index]!;
            return validCronField(field, minimum, maximum);
        });
}
