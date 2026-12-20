const JSON_SECRET_PATTERN = /("(?:db_password|password|jwt_secret|secret)"\s*:\s*")([^"\\]*)(")/gi;
const URI_PASSWORD_PATTERN = /\b(postgres(?:ql)?|redis(?:s)?|amqp(?:s)?|http(?:s)?):\/\/([^:\s/@]*):([^@\s/]+)@/gi;
const INLINE_JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const HEADER_QUERY_SECRET_PATTERN =
  /\b(proxy-authorization|authorization|set-cookie|cookie|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|client[_-]?secret|x-supacloud-internal-auth)(\s*[:=]\s*)(?:Bearer\s+)?([^\s"',;&]+)/gi;

export function redactLogMessage(message: string): string {
  return message
    .replace(URI_PASSWORD_PATTERN, "$1://$2:[REDACTED]@")
    .replace(INLINE_JWT_PATTERN, "[REDACTED_JWT]")
    .replace(HEADER_QUERY_SECRET_PATTERN, "$1$2[REDACTED]");
}

export function redactLoggedSecrets(text: string, secrets: readonly string[] = []): string {
  let redacted = redactLogMessage(text).replace(JSON_SECRET_PATTERN, "$1[REDACTED]$3");
  for (const secret of secrets) {
    if (secret.length < 12) continue;
    redacted = redacted.split(secret).join("[REDACTED]");
  }\n  return redacted;
}
