# README Diagrams and Maintenance

[English](readme-visuals.md) | [简体中文](readme-visuals.zh-CN.md) · [English homepage](../README.md) · [中文首页](../README.zh-CN.md) · [Translation policy](translation-policy.md)

## Source of truth

`assets/readme/labels.json` contains English, Simplified Chinese, and Spanish diagram labels, while `benchmarks/framework-comparison-latest.json` stores the latest normalized Cloud CI HTTP framework benchmark medians. `scripts/readme-diagrams.mjs` owns shared SVG geometry, node order, edges, and horizontal benchmark bars, and `scripts/update-readme-benchmark.mjs` synchronizes both the SVGs and the `<!-- benchmark-table:start --> ... <!-- benchmark-table:end -->` tables across all three homepages. The twelve generated SVGs are checked into Git so the README renders cleanly without a build step, using system font fallbacks and zero scripts, embedded fonts, or remote assets.

| Figure Set | Meaning | Do not imply |
| --- | --- | --- |
| `overview.{en,zh-CN,es-ES}.svg` | Full Platform as the primary multi-project product, optional static application engineering, and single-file Standalone runtime | Three interchangeable editions or automatic deployment parity |
| `build-runtime.{en,zh-CN,es-ES}.svg` | Compile-time static AOT artifacts vs. `@supacloud/host` (`Bun.serve`) execution and Stage-2 `derive-binary` tiers | Arbitrary HTTP framework support or business correctness from compilation alone |
| `project-storage.{en,zh-CN,es-ES}.svg` | Project-scoped authorization and one dedicated S3 binding per project | Bucket-level backend mixing, cross-region replication, or silent global fallback |
| `framework-benchmark.{en,zh-CN,es-ES}.svg` | Same-contract loopback HTTP validation throughput and P95 latency on a 4-vCPU Cloud CI runner | Production SLA, database/TLS/auth capacity, or cross-runner hardware equivalence |

Regenerate and verify from the repository root using Node.js 22 or newer:

```bash
node scripts/update-readme-benchmark.mjs
node scripts/update-readme-benchmark.mjs --check
node scripts/readme-diagrams.mjs --check
node --test scripts/readme-docs.test.mjs
node scripts/check-readme-docs.mjs
```

After core framework/runtime releases (or manual `workflow_dispatch` runs on `main` with `sync_readme=true`), `.github/workflows/framework-comparison.yml` normalizes the fresh cloud `report.json` via `node scripts/update-readme-benchmark.mjs --from-report ...` and opens or updates the `automation/sync-framework-benchmark` pull request.

The checker validates the three homepages and the core operations/baseline/maintenance documents: local inline Markdown link targets and heading fragments, non-empty image alt text, matching English/Chinese/Spanish code blocks and section markers, benchmark table freshness, and deterministic SVG output.

## Review before submission

Inspect all three languages to confirm text fits cleanly inside SVG cards without overlapping arrows or bars and remains legible on GitHub light and dark themes (each SVG renders an explicit white background). Key architectural boundaries and benchmark numbers are also stated in Markdown below each figure for accessibility.

## Documentation boundaries

The homepages are concise entrypoints rather than full runbooks. Detailed installation, release verification, observation-timeout, and rollback procedures live in [platform operations](platform-operations.md) / [平台安装与运维手册](platform-operations.zh-CN.md) and the [documentation hub](README.md). Keep repository code, published artifacts, and dated host acceptance records distinct.
