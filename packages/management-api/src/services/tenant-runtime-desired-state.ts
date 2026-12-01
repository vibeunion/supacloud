import type { ProjectStatus } from "../db";

type DesiredState = "running" | "stopped";
const legacyDesired = new Map<string, DesiredState>(Object.entries({
  active: "running",
  creating: "stopped",
  paused: "stopped",
  deleted: "stopped",
} satisfies Record<ProjectStatus, DesiredState>));

export class InvalidPostrustDesiredStateError extends Error {
  constructor() {
    super("Invalid persisted Postrust desired state");
    this.name = "InvalidPostrustDesiredStateError";
  }
}

function ownValue(project: object, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(project, key);
  if (!property) return undefined;
  if (!("value" in property)) throw new InvalidPostrustDesiredStateError();
  return property.value;
}

export function parsePostrustDesiredState(project: unknown): DesiredState {
  try {
    if (!project || typeof project !== "object" || Array.isArray(project)) {
      throw new InvalidPostrustDesiredStateError();
    }
    const prototype: unknown = Object.getPrototypeOf(project);
    if (prototype !== null && prototype !== Object.prototype) throw new InvalidPostrustDesiredStateError();
    const desired = ownValue(project, "postrust_desired");
    if (desired === "running" || desired === "stopped") return desired;
    if (desired !== undefined && desired !== null) throw new InvalidPostrustDesiredStateError();
    const status = ownValue(project, "status");
    const fallback = typeof status === "string" ? legacyDesired.get(status) : undefined;
    if (fallback === undefined) throw new InvalidPostrustDesiredStateError();
    return fallback;
  } catch {
    throw new InvalidPostrustDesiredStateError();
  }
}
