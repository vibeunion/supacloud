import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import {
  createApplication,
  type ApplicationOptions,
} from "./index";

export interface BunAotApplication {
  readonly app: AnyElysia;
  readonly fetch: (request: Request) => Response | Promise<Response>;
  readonly start: (options: BunAotServeOptions) => BunAotServer;
  readonly destroy: () => Promise<void>;
}
export interface BunAotServeOptions {
  hostname?: string;
  port: number;
}

export interface BunAotServer {
  readonly url: string;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

type BunServe = (options: {
  hostname?: string;
  port: number;
  fetch: (request: Request) => Response | Promise<Response>;
}) => { url: URL | string; stop(closeActiveConnections?: boolean): void | Promise<void> };

function bunServe(): BunServe {
  const runtime = (globalThis as unknown as { Bun?: { serve: BunServe } }).Bun;
  if (!runtime?.serve) throw new Error("SupaCloud Bun AOT adapter requires Bun.serve");
  return runtime.serve.bind(runtime);
}

export function createBunAotApplication<const Http extends AnyElysia = Elysia, RequestContext = unknown>(
  options: ApplicationOptions<Http, RequestContext>,
): BunAotApplication {
  const app = createApplication(options);
  const fetch = app.fetch;
  return {
    app,
    fetch,
    start: ({ hostname = "127.0.0.1", port }) => {
      const server = bunServe()({ hostname, port, fetch });
      let stopPromise: Promise<void> | undefined;
      return {
        url: String(server.url),
        stop: (closeActiveConnections = true) => {
          stopPromise ??= Promise.resolve(server.stop(closeActiveConnections)).then(() => app.destroy());
          return stopPromise;
        },
      };
    },
    destroy: () => app.destroy(),
  };
}

export {
  BUN_NATIVE_HTTP_METHODS,
  BunNativeApplicationError,
  createBunNativeApplication,
  createBunNativeRouter,
  defaultBunNativeErrorResponse,
  executeBunNativeJob,
} from "./bun-native";
export type {
  BunNativeApplication,
  BunNativeApplicationOptions,
  BunNativeAspect,
  BunNativeAspectContext,
  BunNativeAspectPipeline,
  BunNativeCommandExecutor,
  BunNativeCommandGovernance,
  BunNativeCommandInvocation,
  BunNativeCompiledCommand,
  BunNativeCompiledCommandBranch,
  BunNativeCompiledController,
  BunNativeCompiledJob,
  BunNativeCompiledModule,
  BunNativeCompiledPatternSegment,
  BunNativeCompiledRoute,
  BunNativeErrorContext,
  BunNativeErrorMapper,
  BunNativeHttpContext,
  BunNativeHttpMethod,
  BunNativeJobExecutor,
  BunNativeJobInvocation,
  BunNativeRequestContextFactory,
  BunNativeRouteAuthContext,
  BunNativeRouteAuthorizer,
  BunNativeRouteHandler,
  BunNativeRouteRegistrar,
  BunNativeRouter,
  BunNativeRouterContext,
  BunNativeRouterOptions,
  BunNativeRouterRouteOptions,
  BunNativeServeOptions,
  BunNativeServer,
  CompiledJobValidators,
  CompiledParamsDecoder,
  CompiledQueryDecoder,
  CompiledResponseSerializer,
  CompiledRouteDecoders,
  CompiledRouteSerializers,
  CompiledRouteValidators,
  CompiledValueValidator,
  ExtractBunNativeRouteParams,
  TypedValueValidator,
} from "./bun-native";
