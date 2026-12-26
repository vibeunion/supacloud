/**
 * SQL static lint backed by comment/string-safe lexical masking (`lintSql`)
 * and `libpg-query` PostgreSQL 18 AST verification (`lintSqlAst` / `lintModule`).
 */

import type { Node } from 'libpg-query';
import type { DatabaseModule } from './module.js';

export interface LintIssue {
  severity: 'error' | 'warn';
  code: string;
  message: string;
  file: string;
  line?: number;
}

const SECURITY_DEFINER_RE = /\bsecurity\s+definer\b/i;
const SET_SEARCH_PATH_RE = /\bset\s+search_path\b/i;
const GRANT_TO_PUBLIC_RE = /\bgrant\b[^;]*\bto\s+public\b/i;
const DROP_WITHOUT_IF_EXISTS_RE = /\bdrop\s+(?:table|column)\s+(?!if\s+exists\b)/i;
const ENABLE_RLS_RE = /\benable\s+row\s+level\s+security\b/i;
const CREATE_POLICY_RE = /\bcreate\s+policy\b/i;
const DROP_POLICY_IF_EXISTS_RE = /\bdrop\s+policy\s+if\s+exists\b/i;

function lineOf(sql: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < sql.length; i += 1) {
    if (sql.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function byteOffsetToLine(buf: Buffer, byteOffset: number | undefined): number {
  if (byteOffset === undefined || byteOffset <= 0) return 1;
  const limit = Math.min(byteOffset, buf.length);
  let line = 1;
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 10) line += 1;
  }
  return line;
}

/**
 * Masks SQL comments (`-- ...`, `/* ... * /`), single-quoted string payloads (`'...'`),
 * and dollar-quoted function bodies (`$$ ... $$`, `$tag$ ... $tag$`) with spaces while
 * preserving exact byte/character offsets and newline positions.
 */
export function maskSqlCommentsAndLiterals(sql: string): string {
  const chars = sql.split('');
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;
    if (ch === '-' && chars[i + 1] === '-') {
      while (i < chars.length && chars[i] !== '\n') {
        chars[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && chars[i + 1] === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < chars.length && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') chars[i] = ' ';
        i += 1;
      }
      if (i < chars.length) {
        chars[i] = ' ';
        if (i + 1 < chars.length) chars[i + 1] = ' ';
        i += 2;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < chars.length) {
        if (chars[i] === "'" && chars[i + 1] === "'") {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (chars[i] === "'") {
          i += 1;
          break;
        }
        if (chars[i] !== '\n') chars[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '$') {
      const tagMatch = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        i += tag.length;
        while (i < chars.length && !sql.startsWith(tag, i)) {
          if (chars[i] !== '\n') chars[i] = ' ';
          i += 1;
        }
        if (i < chars.length) {
          i += tag.length;
        }
        continue;
      }
    }
    i += 1;
  }
  return chars.join('');
}

/**
 * Synchronous lexical SQL static check immune to SQL comments, string literals,
 * and dollar-quoted function bodies.
 */
export function lintSql(sql: string, file: string): LintIssue[] {
  const issues: LintIssue[] = [];
  const masked = maskSqlCommentsAndLiterals(sql);

  const definer = SECURITY_DEFINER_RE.exec(masked);
  if (definer && !SET_SEARCH_PATH_RE.test(masked)) {
    issues.push({
      severity: 'error',
      code: 'definer-no-search-path',
      message: 'security definer 函数必须显式 set search_path，避免 search_path 劫持',
      file,
      line: lineOf(sql, definer.index),
    });
  }

  const grantPublic = GRANT_TO_PUBLIC_RE.exec(masked);
  if (grantPublic) {
    issues.push({
      severity: 'error',
      code: 'grant-to-public',
      message: '禁止将权限授予 PUBLIC 角色',
      file,
      line: lineOf(sql, grantPublic.index),
    });
  }

  const drop = DROP_WITHOUT_IF_EXISTS_RE.exec(masked);
  if (drop) {
    issues.push({
      severity: 'warn',
      code: 'drop-without-if-exists',
      message: 'drop table/column 建议使用 if exists，保证迁移可重入',
      file,
      line: lineOf(sql, drop.index),
    });
  }

  const createPolicy = CREATE_POLICY_RE.exec(masked);
  if (createPolicy) {
    const dropPolicy = DROP_POLICY_IF_EXISTS_RE.exec(masked);
    if (!dropPolicy || dropPolicy.index > createPolicy.index) {
      issues.push({
        severity: 'warn',
        code: 'non-idempotent-policy',
        message: 'create policy 前缺少 drop policy if exists，策略不可重复执行',
        file,
        line: lineOf(sql, createPolicy.index),
      });
    }
  }

  return issues;
}

function extractDroppedPolicyKey(stmt: Node): string | undefined {
  if (!('DropStmt' in stmt) || stmt.DropStmt.removeType !== 'OBJECT_POLICY') return undefined;
  if (!stmt.DropStmt.missing_ok) return undefined;
  const firstObj = stmt.DropStmt.objects?.[0];
  if (!firstObj || !('List' in firstObj) || !firstObj.List.items) return undefined;
  const parts = firstObj.List.items
    .map((item) => ('String' in item && typeof item.String.sval === 'string' ? item.String.sval : ''))
    .filter(Boolean);
  if (parts.length === 2) return `public.${parts[0]!.toLowerCase()}:${parts[1]!.toLowerCase()}`;
  if (parts.length === 3) return `${parts[0]!.toLowerCase()}.${parts[1]!.toLowerCase()}:${parts[2]!.toLowerCase()}`;
  return undefined;
}

/**
 * PostgreSQL 18 AST-backed SQL linter powered by `libpg-query`.
 * Eliminates regex ambiguity across multi-statement files, comments, and quoted bodies.
 */
export async function lintSqlAst(sql: string, file: string): Promise<{
  readonly issues: LintIssue[];
  readonly enablesRls: boolean;
}> {
  const { loadModule, parse } = await import('libpg-query');
  if (typeof loadModule === 'function') {
    await loadModule();
  }
  let parsed;
  try {
    parsed = await parse(sql);
  } catch {
    return {
      issues: lintSql(sql, file),
      enablesRls: ENABLE_RLS_RE.test(maskSqlCommentsAndLiterals(sql)),
    };
  }

  const buf = Buffer.from(sql, 'utf8');
  const issues: LintIssue[] = [];
  const droppedPolicies = new Set<string>();
  let enablesRls = false;

  for (const rawStmt of parsed.stmts ?? []) {
    const stmt = rawStmt.stmt;
    if (!stmt) continue;
    const stmtLine = byteOffsetToLine(buf, rawStmt.stmt_location);

    if ('CreateFunctionStmt' in stmt) {
      const options = stmt.CreateFunctionStmt.options ?? [];
      let isSecDef = false;
      let hasSearchPath = false;
      let securityLocation: number | undefined;
      for (const opt of options) {
        if (!('DefElem' in opt)) continue;
        const defname = (opt.DefElem.defname ?? '').toLowerCase();
        if (defname === 'security') {
          const arg = opt.DefElem.arg;
          const boolVal =
            (arg && 'Boolean' in arg && arg.Boolean.boolval === true)
            || (arg && 'Integer' in arg && arg.Integer.ival === 1);
          if (boolVal) {
            isSecDef = true;
            securityLocation = opt.DefElem.location;
          }
        } else if (defname === 'set' && opt.DefElem.arg && 'VariableSetStmt' in opt.DefElem.arg) {
          if ((opt.DefElem.arg.VariableSetStmt.name ?? '').toLowerCase() === 'search_path') {
            hasSearchPath = true;
          }
        }
      }
      if (isSecDef && !hasSearchPath) {
        issues.push({
          severity: 'error',
          code: 'definer-no-search-path',
          message: 'security definer 函数必须显式 set search_path，避免 search_path 劫持',
          file,
          line: byteOffsetToLine(buf, securityLocation ?? rawStmt.stmt_location),
        });
      }
      continue;
    }

    if ('GrantStmt' in stmt) {
      const gs = stmt.GrantStmt;
      if (gs.is_grant) {
        const grantsToPublic = (gs.grantees ?? []).some(
          (g) => 'RoleSpec' in g && g.RoleSpec.roletype === 'ROLESPEC_PUBLIC',
        );
        if (grantsToPublic) {
          issues.push({
            severity: 'error',
            code: 'grant-to-public',
            message: '禁止将权限授予 PUBLIC 角色',
            file,
            line: stmtLine,
          });
        }
      }
      continue;
    }

    if ('DropStmt' in stmt) {
      const droppedPolKey = extractDroppedPolicyKey(stmt);
      if (droppedPolKey) {
        droppedPolicies.add(droppedPolKey);
      } else if (stmt.DropStmt.removeType === 'OBJECT_TABLE' && !stmt.DropStmt.missing_ok) {
        issues.push({
          severity: 'warn',
          code: 'drop-without-if-exists',
          message: 'drop table/column 建议使用 if exists，保证迁移可重入',
          file,
          line: stmtLine,
        });
      }
      continue;
    }

    if ('AlterTableStmt' in stmt) {
      for (const cmd of stmt.AlterTableStmt.cmds ?? []) {
        if (!('AlterTableCmd' in cmd)) continue;
        const subtype = cmd.AlterTableCmd.subtype;
        if (subtype === 'AT_EnableRowSecurity') {
          enablesRls = true;
        } else if (subtype === 'AT_DropColumn' && !cmd.AlterTableCmd.missing_ok) {
          issues.push({
            severity: 'warn',
            code: 'drop-without-if-exists',
            message: 'drop table/column 建议使用 if exists，保证迁移可重入',
            file,
            line: stmtLine,
          });
        }
      }
      continue;
    }

    if ('CreatePolicyStmt' in stmt) {
      const cp = stmt.CreatePolicyStmt;
      const schema = (cp.table?.schemaname || 'public').toLowerCase();
      const table = (cp.table?.relname || '').toLowerCase();
      const polName = (cp.policy_name || '').toLowerCase();
      const polKey = `${schema}.${table}:${polName}`;
      if (!droppedPolicies.has(polKey)) {
        issues.push({
          severity: 'warn',
          code: 'non-idempotent-policy',
          message: 'create policy 前缺少 drop policy if exists，策略不可重复执行',
          file,
          line: stmtLine,
        });
      }
    }
  }

  return { issues, enablesRls };
}

export async function lintModule(
  module: DatabaseModule,
  readFile: (path: string) => Promise<string>,
): Promise<LintIssue[]> {
  const issues: LintIssue[] = [];

  const sources = new Set<string>();
  for (const decl of [
    ...module.policies,
    ...module.functions,
    ...module.triggers,
    ...module.grants,
  ]) {
    sources.add(decl.source);
  }
  const contents = new Map<string, string>();
  await Promise.all(
    [...sources].map(async (path) => {
      contents.set(path, await readFile(path));
    }),
  );

  const rlsEnabledByFile = new Map<string, boolean>();
  for (const [file, sql] of contents) {
    const astResult = await lintSqlAst(sql, file);
    issues.push(...astResult.issues);
    rlsEnabledByFile.set(file, astResult.enablesRls);
  }

  const firstPolicy = module.policies[0];
  if (firstPolicy) {
    const anyEnable = module.policies.some((policy) => rlsEnabledByFile.get(policy.source) === true);
    if (!anyEnable) {
      issues.push({
        severity: 'warn',
        code: 'missing-rls-enable',
        message: `模块 ${module.name} 声明了 ${module.policies.length} 条策略，但所有策略源文件都没有 enable row level security`,
        file: firstPolicy.source,
      });
    }
  }

  for (const policy of module.policies) {
    if (!policy.tests || policy.tests.length === 0) {
      issues.push({
        severity: 'warn',
        code: 'policy-without-test',
        message: `策略 ${policy.name} 未声明测试文件`,
        file: policy.source,
      });
    }
  }
  for (const fn of module.functions) {
    if (!fn.tests || fn.tests.length === 0) {
      issues.push({
        severity: 'warn',
        code: 'policy-without-test',
        message: `函数 ${fn.name} 未声明测试文件`,
        file: fn.source,
      });
    }
  }

  return issues;
}
