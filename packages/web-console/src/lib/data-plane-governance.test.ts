import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	analyzeContractSnapshotPreflight,
	buildOutboxDlqReplaySql,
	buildSoftDeleteRecycleInspectionSql,
	buildSoftDeleteRestoreSql,
	summarizeOutboxBacklog,
} from "./data-plane-governance";

describe("web-console data-plane governance helpers", () => {
	test("summarizes Outbox backlog lag & health tone and builds SQL-injection-safe DLQ replay SQL", () => {
		const summary = summarizeOutboxBacklog(
			[
				{
					queueName: "expense_events",
					pendingCount: 12,
					deliveredCount: 480,
					dlqCount: 2,
					oldestPendingCreatedAt: "2026-12-15T03:55:00.000Z",
				},
				{
					queueName: "audit_webhooks",
					pendingCount: 3,
					deliveredCount: 190,
					dlqCount: 0,
					oldestPendingCreatedAt: "2026-12-15T03:59:30.000Z",
				},
			],
			Date.parse("2026-12-15T04:00:00.000Z"),
		);

		expect(summary.totalPending).toBe(15);
		expect(summary.totalDlq).toBe(2);
		expect(summary.maxOldestLagSeconds).toBe(300);
		expect(summary.healthTone).toBe("critical");
		expect(summary.queues[0]?.queueName).toBe("expense_events");

		const sql = buildOutboxDlqReplaySql({
			queueName: "expense_events",
			eventIds: ["101", "102"],
			limit: 50,
		});
		expect(sql).toContain(`"queue_name" = 'expense_events'`);
		expect(sql).toContain(`"event_id" IN (101, 102)`);
		expect(sql).toContain(`SET "status" = 'pending'`);

		expect(() => buildOutboxDlqReplaySql({ queueName: "bad; DROP TABLE x" })).toThrow();
		expect(() => buildOutboxDlqReplaySql({ eventIds: ["101 OR 1=1"] })).toThrow();
	});

	test("builds transaction-local Soft-Delete recycle inspection and restore RPC SQL safely", () => {
		const inspectSql = buildSoftDeleteRecycleInspectionSql({
			table: "expense_claims",
			limit: 25,
		});
		expect(inspectSql).toContain(`set_config('supacloud.include_deleted', 'on', true)`);
		expect(inspectSql).toContain(`WHERE "deleted_at" IS NOT NULL`);

		const restoreSql = buildSoftDeleteRestoreSql({
			table: "expense_claims",
			recordId: "exp_1'quoted",
		});
		expect(restoreSql).toBe(`SELECT "public"."restore_expense_claims"('exp_1''quoted');`);
	});

	test("classifies breaking vs additive changes across contract snapshots and verifies bilingual i18n parity", () => {
		const report = analyzeContractSnapshotPreflight(
			{
				models: [
					{
						name: "ExpenseClaim",
						table: "expense_claims",
						fields: [
							{ name: "id", type: "String" },
							{ name: "amount", type: "Float" },
						],
					},
				],
				routes: [{ method: "GET", path: "/expenses" }],
				commands: [{ name: "expense.submit", idempotency: "required" }],
			},
			{
				models: [
					{
						name: "ExpenseClaim",
						table: "expense_claims",
						fields: [
							{ name: "id", type: "String" },
							{ name: "amount", type: "String" }, // breaking type change
							{ name: "note", type: "String", optional: true }, // additive optional field
						],
					},
				],
				routes: [
					{ method: "GET", path: "/expenses" },
					{ method: "POST", path: "/expenses/submit" },
				],
				commands: [{ name: "expense.submit", idempotency: "none" }], // breaking weakened idempotency
			},
		);

		expect(report.safeToPromote).toBe(false);
		expect(report.breakingCount).toBe(2);
		expect(report.additiveCount).toBe(2);

		const en = JSON.parse(
			readFileSync(new URL("./i18n/locales/en.json", import.meta.url), "utf8"),
		) as Record<string, Record<string, string>>;
		const zh = JSON.parse(
			readFileSync(new URL("./i18n/locales/zh.json", import.meta.url), "utf8"),
		) as Record<string, Record<string, string>>;

		for (const finding of report.findings) {
			const [section, key] = finding.summaryKey.split(".") as [string, string];
			expect(typeof en[section]?.[key]).toBe("string");
			expect(typeof zh[section]?.[key]).toBe("string");
		}
	});
});
