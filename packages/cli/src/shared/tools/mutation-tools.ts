import { Type } from "typebox";
import {
    fetchMutationStatus,
    isMutationId,
} from "../mutation-protocol";
import { projectRefPathSegment } from "../project-ref";
import { optional, stringEnum, withDescription } from "../schema";
import type { ToolSchema } from "../schema";
import type { HttpTransport } from "../transports/http";
import { registerTool, type ToolServer } from "../tool-server";
import {
    releaseControlFailure,
    releaseControlSuccess,
    type ReleaseControlToolResponse,
} from "./release-control-response";

function requiredText(args: Record<string, unknown>, name: string): string {
    const candidate = args[name];
    if (typeof candidate !== "string" || !candidate.trim()) throw new Error(`'${name}' is required for 'status'`);
    return candidate.trim();
}

async function mutationStatus(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredText(args, "ref");
    projectRefPathSegment(ref, "Mutations");
    const mutationId = requiredText(args, "mutation_id");
    if (!isMutationId(mutationId)) throw new Error("'mutation_id' must be a UUIDv4");
    const readback = await fetchMutationStatus(http, ref, mutationId);
    if (readback.kind === "unavailable") {
        return releaseControlFailure("mutations.status", "HTTP_ERROR", readback.httpStatus);
    }
    if (readback.kind === "invalid") {
        return releaseControlFailure("mutations.status", "INVALID_RESPONSE", null);
    }
    if (readback.mutation.status !== "succeeded") {
        return releaseControlFailure("mutations.status", "MUTATION_NOT_SUCCEEDED", null, {
            project_ref: ref,
            mutation: readback.mutation,
        });
    }
    return releaseControlSuccess("mutations.status", { project_ref: ref, mutation: readback.mutation });
}

export function registerMutationTools(
    server: ToolServer,
    http: HttpTransport,
    options: { projectRef?: string } = {},
): void {
    registerTool(server, "mutations", "Durable mutation status readback", MUTATION_TOOL_SCHEMA,
        (args) => mutationStatus(http, args.ref === undefined && options.projectRef ? { ...args, ref: options.projectRef } : args));
}

const MUTATION_TOOL_SCHEMA = {
    action: withDescription(stringEnum(["status"]), "Action"),
    ref: optional(Type.String(), "[status] Project ref (defaults to linked project)"),
    mutation_id: withDescription(Type.String(), "[status] Client mutation UUID"),
};
