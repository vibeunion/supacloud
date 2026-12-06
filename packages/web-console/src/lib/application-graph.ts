import type { DevelopmentContext } from "./application-development";

export type ArchNodeKind = "route" | "command" | "job" | "module" | "resource";

export interface ArchPipelineStage {
  readonly label: string;
  readonly kind: "aspect" | "command" | "rpc" | "runtime";
}

export interface ArchGraphNode {
  readonly id: string;
  readonly kind: ArchNodeKind;
  readonly key: string;
  readonly label: string;
  readonly sublabel: string;
  readonly module: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly stages: readonly ArchPipelineStage[];
  readonly metadata: Readonly<Record<string, string>>;
}

export interface ArchGraphEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly label?: string;
}

export interface ApplicationArchitectureGraphModel {
  readonly nodes: readonly ArchGraphNode[];
  readonly edges: readonly ArchGraphEdge[];
  readonly width: number;
  readonly height: number;
}

const COLUMN_X: Record<number, number> = {
  0: 24,   // Routes
  1: 290,  // Commands & Jobs
  2: 560,  // Modules
  3: 820,  // Resources
};

const NODE_WIDTH = 220;
const NODE_HEIGHT = 56;
const ROW_GAP = 16;
const TOP_PAD = 44;

function classifyStage(raw: string): ArchPipelineStage {
  if (raw.includes(".aspect[")) return { label: raw, kind: "aspect" };
  if (raw.startsWith("rpc:")) return { label: raw, kind: "rpc" };
  if (["authorize", "idempotency", "transaction", "handler", "audit", "commandExecutor", "jobExecutor"].includes(raw)) {
    return { label: raw, kind: "command" };
  }
  return { label: raw, kind: "runtime" };
}

function stagesFor(
  context: DevelopmentContext,
  kind: "route" | "command" | "job",
  moduleName: string,
  name: string,
): ArchPipelineStage[] {
  const plan = context.executionPlans.find(
    (item) => item.module === moduleName && item.kind === kind && item.name === name,
  );
  return (plan?.stages ?? []).map(classifyStage);
}

/**
 * Computes a deterministic 4-column layered topology (`Routes -> Commands/Jobs -> Modules -> Resources`)
 * plus compiled static AOP/execution pipeline stages from a verified `DevelopmentContext`.
 */
export function buildApplicationArchitectureGraph(
  context: DevelopmentContext,
): ApplicationArchitectureGraphModel {
  const nodes: ArchGraphNode[] = [];
  const edges: ArchGraphEdge[] = [];
  const rowCounts = [0, 0, 0, 0];

  const nextPos = (col: 0 | 1 | 2 | 3) => {
    const idx = rowCounts[col]!;
    rowCounts[col] = idx + 1;
    return {
      x: COLUMN_X[col]!,
      y: TOP_PAD + idx * (NODE_HEIGHT + ROW_GAP),
    };
  };

  for (const mod of context.modules) {
    const pos = nextPos(2);
    nodes.push({
      id: `module:${mod.name}`,
      kind: "module",
      key: mod.name,
      label: mod.name,
      sublabel: `${mod.providers.length} providers · ${mod.controllers.length} ctrl`,
      module: mod.name,
      ...pos,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      stages: [],
      metadata: {
        className: mod.className,
        providers: mod.providers.join(", ") || "none",
        controllers: mod.controllers.join(", ") || "none",
        file: mod.file ?? "—",
      },
    });
  }

  for (const res of context.resources) {
    const pos = nextPos(3);
    nodes.push({
      id: `resource:${res.name}`,
      kind: "resource",
      key: res.name,
      label: res.name,
      sublabel: res.kind,
      module: "",
      ...pos,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      stages: [],
      metadata: { kind: res.kind },
    });
  }

  for (const cmd of context.commands) {
    const pos = nextPos(1);
    const id = `command:${cmd.module}.${cmd.name}`;
    nodes.push({
      id,
      kind: "command",
      key: `${cmd.module}.${cmd.name}`,
      label: `cmd: ${cmd.name}`,
      sublabel: `tx=${cmd.transaction} · idem=${cmd.idempotency}`,
      module: cmd.module,
      ...pos,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      stages: stagesFor(context, "command", cmd.module, cmd.name),
      metadata: {
        permission: cmd.permission ?? "none",
        transaction: cmd.transaction,
        idempotency: cmd.idempotency,
        audit: cmd.audit ?? "default",
      },
    });
    edges.push({ id: `${id}->module:${cmd.module}`, from: id, to: `module:${cmd.module}` });
    for (const use of cmd.resources) {
      edges.push({
        id: `${id}->resource:${use.resource}`,
        from: id,
        to: `resource:${use.resource}`,
        label: use.operations.join(","),
      });
    }
  }

  for (const job of context.jobs) {
    const pos = nextPos(1);
    const id = `job:${job.module}.${job.name}`;
    nodes.push({
      id,
      kind: "job",
      key: `${job.module}.${job.name}`,
      label: `job: ${job.name}`,
      sublabel: job.mode ?? "task",
      module: job.module,
      ...pos,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      stages: stagesFor(context, "job", job.module, job.name),
      metadata: { mode: job.mode ?? "task" },
    });
    edges.push({ id: `${id}->module:${job.module}`, from: id, to: `module:${job.module}` });
    for (const use of job.resources) {
      edges.push({
        id: `${id}->resource:${use.resource}`,
        from: id,
        to: `resource:${use.resource}`,
        label: use.operations.join(","),
      });
    }
  }

  for (const route of context.routes) {
    const pos = nextPos(0);
    const id = `route:${route.method}:${route.path}`;
    const routeStageName = `${route.method} ${route.path}`;
    nodes.push({
      id,
      kind: "route",
      key: `${route.method}:${route.path}`,
      label: routeStageName,
      sublabel: `${route.controller}.${route.handler}`,
      module: route.module,
      ...pos,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      stages: stagesFor(context, "route", route.module, routeStageName),
      metadata: {
        controller: route.controller,
        handler: route.handler,
        command: route.command ?? "none",
        idempotency: route.idempotency ?? "none",
        aspects: route.aspects.join(", ") || "none",
      },
    });
    if (route.command) {
      edges.push({
        id: `${id}->command:${route.module}.${route.command}`,
        from: id,
        to: `command:${route.module}.${route.command}`,
      });
    } else {
      edges.push({
        id: `${id}->module:${route.module}`,
        from: id,
        to: `module:${route.module}`,
      });
    }
  }

  const maxRows = Math.max(1, ...rowCounts);
  return {
    nodes,
    edges,
    width: COLUMN_X[3]! + NODE_WIDTH + 24,
    height: TOP_PAD + maxRows * (NODE_HEIGHT + ROW_GAP) + 24,
  };
}

export function exportArchitectureMermaid(context: DevelopmentContext): string {
  const graph = buildApplicationArchitectureGraph(context);
  const sanitize = (id: string) => id.replace(/[^A-Za-z0-9_]/g, "_");
  const lines = ["flowchart LR"];
  for (const node of graph.nodes) {
    const label = `${node.label} (${node.sublabel})`.replace(/"/g, "'");
    lines.push(`  ${sanitize(node.id)}["${label}"]`);
  }
  for (const edge of graph.edges) {
    const labelPart = edge.label ? `|${edge.label}|` : "";
    lines.push(`  ${sanitize(edge.from)} -->${labelPart} ${sanitize(edge.to)}`);
  }
  return lines.join("\n");
}
