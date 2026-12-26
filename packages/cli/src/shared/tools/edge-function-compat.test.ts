import { describe, expect, test } from "bun:test";
import {
    confirmedFunctionConfigMutation,
    projectedFunctionIdentity,
    projectedFunctionList,
} from "./edge-function-response";

describe("CLI Edge Function runtime compatibility projection & CAS confirmation", () => {
    test("preserves legacy unannotated function identity payloads and projects compat fields when configured", () => {
        const legacy = projectedFunctionIdentity({
            project_ref: "proj_demo",
            slug: "hello",
            active_version: "1",
            version: "1",
            activation_id: "11111111-1111-4111-8111-111111111111",
            verify_jwt: true,
            background_routes: [],
        }, "proj_demo", "hello");
        expect(legacy).not.toBeNull();
        expect(legacy?.compat_epoch).toBeUndefined();
        expect(legacy?.compat_flags).toBeUndefined();

        const modern = projectedFunctionIdentity({
            project_ref: "proj_demo",
            slug: "hello",
            active_version: "2",
            version: "2",
            activation_id: "22222222-2222-4222-8222-222222222222",
            verify_jwt: false,
            compat_epoch: 2,
            compat_flags: ["strict_response_type", "allow_shared_fetch_cache"],
            background_routes: [],
        }, "proj_demo", "hello");
        expect(modern?.compat_epoch).toBe(2);
        expect(modern?.compat_flags).toEqual(["allow_shared_fetch_cache", "strict_response_type"]);

        const retiredEpoch1 = projectedFunctionIdentity({
            project_ref: "proj_demo",
            slug: "hello",
            active_version: "2",
            version: "2",
            activation_id: "22222222-2222-4222-8222-222222222222",
            verify_jwt: false,
            compat_epoch: 1,
            background_routes: [],
        }, "proj_demo", "hello");
        expect(retiredEpoch1).toBeNull();

        const retiredFlag = projectedFunctionIdentity({
            project_ref: "proj_demo",
            slug: "hello",
            active_version: "2",
            version: "2",
            activation_id: "22222222-2222-4222-8222-222222222222",
            verify_jwt: false,
            compat_epoch: 2,
            compat_flags: ["legacy_json_response_coercion"],
            background_routes: [],
        }, "proj_demo", "hello");
        expect(retiredFlag).toBeNull();

        const conflicting = projectedFunctionIdentity({
            project_ref: "proj_demo",
            slug: "hello",
            active_version: "2",
            version: "2",
            activation_id: "22222222-2222-4222-8222-222222222222",
            verify_jwt: false,
            compat_epoch: 2,
            compat_flags: ["strict_fetch_cache_mode", "allow_shared_fetch_cache"],
            background_routes: [],
        }, "proj_demo", "hello");
        expect(conflicting).toBeNull();
    });

    test("verifies CAS activation ID rotation and normalized compat_flags in confirmedFunctionConfigMutation", () => {
        const confirmed = confirmedFunctionConfigMutation({
            success: true,
            project_ref: "proj_demo",
            slug: "hello",
            expected_activation_id: "11111111-1111-4111-8111-111111111111",
            activation_id: "22222222-2222-4222-8222-222222222222",
            verify_jwt: true,
            compat_epoch: 2,
            compat_flags: ["strict_fetch_cache_mode", "strict_response_type"],
            background_routes: [],
        }, {
            projectRef: "proj_demo",
            slug: "hello",
            expectedActivationId: "11111111-1111-4111-8111-111111111111",
            config: {
                compat_epoch: 2,
                compat_flags: ["strict_response_type", "strict_fetch_cache_mode"],
            },
        });
        expect(confirmed).not.toBeNull();
        expect(confirmed?.compat_epoch).toBe(2);
        expect(confirmed?.compat_flags).toEqual(["strict_fetch_cache_mode", "strict_response_type"]);
    });

    test("validates compat_epoch, compat_flags, and rejects legacy sentinel activation_id on projectedFunctionList entries", () => {
        expect(projectedFunctionList([{
            slug: "fn-legacy",
            version: 1,
            activation_id: "legacy",
            compat_epoch: 2,
        }])).toBeNull();

        const list = projectedFunctionList([{
            slug: "fn-a",
            version: 3,
            activation_id: "33333333-3333-4333-8333-333333333333",
            compat_epoch: 2,
            compat_flags: ["strict_response_type"],
        }]);
        expect(list).toEqual([{
            slug: "fn-a",
            version: 3,
            activation_id: "33333333-3333-4333-8333-333333333333",
            compat_epoch: 2,
            compat_flags: ["strict_response_type"],
        }]);
    });

    test("confirms clearing compat_flags when the server omits empty flags", () => {
        const confirmed = confirmedFunctionConfigMutation({
            success: true,
            project_ref: "proj_demo",
            slug: "hello",
            expected_activation_id: "11111111-1111-4111-8111-111111111111",
            activation_id: "22222222-2222-4222-8222-222222222222",
            verify_jwt: true,
            compat_epoch: 2,
            background_routes: [],
        }, {
            projectRef: "proj_demo",
            slug: "hello",
            expectedActivationId: "11111111-1111-4111-8111-111111111111",
            config: { compat_epoch: 2, compat_flags: [] },
        });
        expect(confirmed).not.toBeNull();
        expect(confirmed?.compat_flags).toBeUndefined();
    });
});
