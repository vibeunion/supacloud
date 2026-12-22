import { expect, test } from "bun:test";
import { projectFunctionEnvironment } from "./function-environment";

const env = {
  APP_EXAMPLE_DATABASE_URL: "scoped-app-login",
  APP_OTHER_DATABASE_URL: "another-app-login",
  DATABASE_URL: "legacy-custom-secret",
  SUPABASE_URL: "project-api",
  SUPABASE_ANON_KEY: "project-anon-key",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_demo_key",
  SUPABASE_SERVICE_ROLE_KEY: "project-server-key",
  SUPABASE_SECRET_KEY: "sb_secret_demo_key",
  SUPACLOUD_INTERNAL_REST_URL: "project-rest",
  SUPACLOUD_IMAGE_TRANSFORM_URL: "project-image-transform",
  JWT_SECRET: "signing-secret",
  EXAMPLE_SUPAUTH_ISSUER: "central-auth",
};

test("Functions using legacy environment injection do not receive app database bindings", () => {
  const { APP_EXAMPLE_DATABASE_URL, APP_OTHER_DATABASE_URL, ...legacy } = env;
  expect(projectFunctionEnvironment(env, {})).toEqual(legacy);
});

test("trusted scoped Functions can bind one database and opt into the existing project API including opaque keys", () => {
  const secrets = ["APP_EXAMPLE_DATABASE_URL", "EXAMPLE_SUPAUTH_ISSUER"];
  expect(projectFunctionEnvironment(env, { secrets })).toEqual({
    APP_EXAMPLE_DATABASE_URL: env.APP_EXAMPLE_DATABASE_URL,
    EXAMPLE_SUPAUTH_ISSUER: env.EXAMPLE_SUPAUTH_ISSUER,
  });
  expect(projectFunctionEnvironment(env, { secrets, bindings: ["project_api"] })).toEqual({
    APP_EXAMPLE_DATABASE_URL: env.APP_EXAMPLE_DATABASE_URL,
    EXAMPLE_SUPAUTH_ISSUER: env.EXAMPLE_SUPAUTH_ISSUER,
    SUPABASE_URL: env.SUPABASE_URL,
    SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY,
    SUPABASE_PUBLISHABLE_KEY: env.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SERVICE_ROLE_KEY: env.SUPABASE_SERVICE_ROLE_KEY,
    SUPABASE_SECRET_KEY: env.SUPABASE_SECRET_KEY,
    SUPACLOUD_INTERNAL_REST_URL: env.SUPACLOUD_INTERNAL_REST_URL,
    SUPACLOUD_IMAGE_TRANSFORM_URL: env.SUPACLOUD_IMAGE_TRANSFORM_URL,
  });
});
