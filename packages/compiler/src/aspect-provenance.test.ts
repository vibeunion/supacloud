import { describe, expect, test } from "bun:test";
import {
  createExecutionPlans,
  formatAspectInspectionText,
  inspectApplicationAspects,
  type AspectBindingProvenance,
} from "./inspect";
import { renderExpandedStaticPipeline } from "./lsp";
import type { ApplicationGraph, AspectRefNode } from "./types";

const ref = (
  name: string,
  provenance: Pick<AspectRefNode, "binding" | "declaredBy"> = {},
): AspectRefNode => ({
  name,
  expression: name,
  importPath: `./aspects/${name}`,
  ...provenance,
});

const graph = {
  externalTokens: [],
  modules: [
    {
      name: "case",
      className: "CaseModule",
      file: "features/case/case.module.ts",
      line: 1,
      imports: [],
      exports: [],
      providers: [],
      aspects: [ref("moduleAudit")],
      queries: [],
      controllers: [
        {
          className: "CaseController",
          path: "/cases",
          file: "features/case/case.module.ts",
          importPath: "./features/case/case.module",
          line: 2,
          scope: "request" as const,
          deps: [],
          routes: [
            {
              method: "GET" as const,
              path: "/:id",
              handler: "get",
              line: 4,
              command: "case.read",
              aspects: [
                ref("defaultTrace", { binding: "default", declaredBy: "defaultAspects" }),
                ref("routeGuard"),
              ],
            },
          ],
        },
      ],
      commands: [
        {
          className: "ReadCase",
          name: "case.read",
          file: "features/case/case.commands.ts",
          line: 2,
          permission: "case:read",
          transaction: "required" as const,
          idempotency: "required" as const,
          aspects: [
            ref("commandDefault", { binding: "default", declaredBy: "defaultAspects" }),
            ref("commandAudit"),
          ],
        },
      ],
      jobs: [
        {
          className: "CaseJob",
          name: "case.job",
          serviceKey: "caseJob",
          scope: "job" as const,
          aspects: [ref("jobRetry")],
        },
      ],
    },
  ],
} as unknown as ApplicationGraph;

const routeChain: AspectBindingProvenance[] = [
  { name: "moduleAudit", binding: "explicit", declaredBy: "module", boundary: "module" },
  { name: "defaultTrace", binding: "default", declaredBy: "defaultAspects", boundary: "route" },
  { name: "routeGuard", binding: "explicit", declaredBy: "route", boundary: "route" },
  { name: "commandDefault", binding: "default", declaredBy: "defaultAspects", boundary: "command" },
  { name: "commandAudit", binding: "explicit", declaredBy: "command", boundary: "command" },
];

describe("static aspect binding provenance", () => {
  test("execution plans expose ordered aspect bindings for routes, commands, and jobs", () => {
    const plans = createExecutionPlans(graph);
    const route = plans.find((plan) => plan.kind === "route" && plan.name === "GET /cases/:id");
    const command = plans.find((plan) => plan.kind === "command" && plan.name === "case.read");
    const job = plans.find((plan) => plan.kind === "job" && plan.name === "case.job");

    expect(route?.aspectProvenance).toEqual(routeChain);
    expect(command?.aspectProvenance).toEqual([
      { name: "moduleAudit", binding: "explicit", declaredBy: "module", boundary: "module" },
      { name: "commandDefault", binding: "default", declaredBy: "defaultAspects", boundary: "command" },
      { name: "commandAudit", binding: "explicit", declaredBy: "command", boundary: "command" },
    ]);
    expect(job?.aspectProvenance).toEqual([
      { name: "moduleAudit", binding: "explicit", declaredBy: "module", boundary: "module" },
      { name: "jobRetry", binding: "explicit", declaredBy: "job", boundary: "job" },
    ]);
  });

  test("inspection keeps compatible default/explicit fields and reports module and bound command aspects", () => {
    const report = inspectApplicationAspects(graph, {
      defaultAspects: {
        route: [{ name: "defaultTrace", from: "@supacloud/app/aspects" }],
        command: [{ name: "commandDefault", from: "@supacloud/app/aspects" }],
        job: [{ name: "jobDefault", from: "@supacloud/app/aspects" }],
      },
    });
    const route = report.operations.find((operation) => operation.kind === "route");
    const command = report.operations.find((operation) => operation.kind === "command");
    const job = report.operations.find((operation) => operation.kind === "job");

    expect(route?.defaultAspects).toEqual(["defaultTrace", "commandDefault"]);
    expect(route?.explicitAspects).toEqual(["moduleAudit", "routeGuard", "commandAudit"]);
    expect(route?.aspectProvenance).toEqual(routeChain);
    expect(command?.defaultAspects).toEqual(["commandDefault"]);
    expect(command?.explicitAspects).toEqual(["moduleAudit", "commandAudit"]);
    expect(job?.defaultAspects).toEqual([]);
    expect(job?.explicitAspects).toEqual(["moduleAudit", "jobRetry"]);

    const text = formatAspectInspectionText(report);
    expect(text).toContain("defaultTrace [default/defaultAspects]");
    expect(text).toContain("moduleAudit [explicit/module]");
  });

  test("expanded preview shows provenance and resolves controller route paths with prefixes", () => {
    const controllerPreview = renderExpandedStaticPipeline(graph, "CaseController");
    expect(controllerPreview).toContain("GET /:id [mode=strict-ledger] -> [");
    expect(controllerPreview).toContain("module:case.aspect[0]:moduleAudit");
    expect(controllerPreview).toContain("moduleAudit (explicit/module)");
    expect(controllerPreview).toContain("commandDefault (default/defaultAspects)");

    const commandPreview = renderExpandedStaticPipeline(graph, "ReadCase");
    expect(commandPreview).toContain("Compiled aspect chain:");
    expect(commandPreview).toContain("moduleAudit (explicit/module)");
    expect(commandPreview).toContain("commandAudit (explicit/command)");

    const jobPreview = renderExpandedStaticPipeline(graph, "CaseJob");
    expect(jobPreview).toContain("Aspects: moduleAudit (explicit/module)");
  });
});
