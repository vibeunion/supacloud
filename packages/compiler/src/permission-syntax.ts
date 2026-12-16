import type { PermissionSyntax } from "./types";

/**
 * Explicitly converts an authority separator for migration tooling.
 * Runtime permission checks never rewrite tokens implicitly, so manifests and
 * issued tokens keep their exact declared spelling until code is migrated.
 */
export function normalizePermissionSyntax(permission: string, target: PermissionSyntax): string {
  const trimmed = permission.trim();
  if (target === "colon") {
    if (trimmed.includes(":")) return trimmed;
    const separator = trimmed.indexOf(".");
    return separator === -1
      ? trimmed
      : `${trimmed.slice(0, separator)}:${trimmed.slice(separator + 1)}`;
  }
  if (trimmed.includes(".")) return trimmed;
  const separator = trimmed.indexOf(":");
  return separator === -1
    ? trimmed
    : `${trimmed.slice(0, separator)}.${trimmed.slice(separator + 1)}`;
}
