/**
 * Reconciliation: Compares declarative Manifest (DatabaseModule) with PostgreSQL live Catalog.
 */

import type { DatabaseCatalog } from './catalog.js';
import type { DatabaseModule } from './module.js';
import type { EmittedPolicyRls } from './policy-rls.js';

export interface ReconcileIssue {
  severity: 'error' | 'warn';
  code: string;
  message: string;
  /** Target object name */
  object: string;
}

export interface ReconcileReport {
  module: string;
  issues: ReconcileIssue[];
  /** True if no error-level issues */
  ok: boolean;
}

/** 'public.cases' -> ['public', 'cases']; defaults to public when schema prefix is absent */
export function splitQualifiedName(name: string): [string, string] {
  const dot = name.indexOf('.');
  if (dot === -1) return ['public', name];
  return [name.slice(0, dot), name.slice(dot + 1)];
}

/**
 * Checks explicit path configuration, not schema ACL safety.
 * An empty path is allowed; mixed empty elements and dynamic schemas are rejected.
 */
function isFixedSearchPath(searchPath: string | null): boolean {
  if (searchPath === null) return false;
  if (searchPath.trim() === '' || searchPath.trim() === '""') return true;
  const parts = searchPath.split(',').map((part) => part.trim().replace(/^"|"$/g, ''));
  return parts.every((part) =>
    part !== '' &&
    part.toLowerCase() !== 'pg_temp' &&
    part.toLowerCase() !== '$user',
  );
}

export function reconcileModule(
  module: DatabaseModule,
  catalog: DatabaseCatalog,
): ReconcileReport {
  const issues: ReconcileIssue[] = [];
  const ownedTables = new Set(module.tables);

  const push = (
    severity: ReconcileIssue['severity'],
    code: string,
    object: string,
    message: string,
  ) => issues.push({ severity, code, object, message });

  // missing-policy: Declared policy does not exist in catalog
  for (const policy of module.policies) {
    const [schema, table] = splitQualifiedName(policy.table);
    const found = catalog.policies.find(
      (cp) => cp.schema === schema && cp.table === table && cp.name === policy.name,
    );
    if (!found) {
      push(
        'error',
        'missing-policy',
        `${policy.table}.${policy.name}`,
        `声明的策略 ${policy.name} 在表 ${policy.table} 的 catalog 中不存在`,
      );
    } else {
      if (found.command !== policy.operation) {
        push(
          'error',
          'policy-command-mismatch',
          `${policy.table}.${policy.name}`,
          `策略 ${policy.name} 声明为 ${policy.operation}，catalog 实际为 ${found.command}`,
        );
      }
      if (!sameRoles(policy.roles, found.roles)) {
        push(
          'error',
          'policy-roles-mismatch',
          `${policy.table}.${policy.name}`,
          `策略 ${policy.name} 声明角色与 catalog 不一致`,
        );
      }
      if (policy.usingExpr !== undefined &&
        policy.usingExpr !== (found.usingExpr ?? null)) {
        push(
          'error',
          'policy-using-mismatch',
          `${policy.table}.${policy.name}`,
          `策略 ${policy.name} 的 USING 表达式与 catalog 不一致`,
        );
      }
      if (policy.checkExpr !== undefined &&
        policy.checkExpr !== (found.checkExpr ?? null)) {
        push(
          'error',
          'policy-check-mismatch',
          `${policy.table}.${policy.name}`,
          `策略 ${policy.name} 的 WITH CHECK 表达式与 catalog 不一致`,
        );
      }
    }
  }

  // undeclared-policy: Policy exists in catalog on owned table but is not declared in manifest (drift warning)
  const declaredPolicyKeys = new Set(module.policies.map((p) => `${p.table}::${p.name}`));
  for (const cp of catalog.policies) {
    const qualified = `${cp.schema}.${cp.table}`;
    if (ownedTables.has(qualified) && !declaredPolicyKeys.has(`${qualified}::${cp.name}`)) {
      push(
        'warn',
        'undeclared-policy',
        `${qualified}.${cp.name}`,
        `归属表 ${qualified} 上存在未声明的策略 ${cp.name}，可能发生漂移`,
      );
    }
  }

  // missing-function / security-mismatch / definer-without-search-path
  for (const fn of module.functions) {
    const [schema, name] = splitQualifiedName(fn.name);
    const candidates = catalog.functions.filter((f) => f.schema === schema && f.name === name);
    if (candidates.length === 0) {
      push(
        'error',
        'missing-function',
        fn.name,
        `声明的函数 ${fn.name} 在 catalog 中不存在`,
      );
      continue;
    }
    const cf = fn.signature !== undefined
      ? candidates.find((candidate) => functionSignature(candidate) === fn.signature)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    if (!cf) {
      push(
        'error',
        fn.signature !== undefined ? 'missing-function' : 'ambiguous-function-overload',
        fn.name,
        fn.signature !== undefined
          ? `声明的函数签名 ${fn.signature} 在 catalog 中不存在或缺少签名元数据`
          : `函数 ${fn.name} 存在多个重载，声明必须包含完整 signature`,
      );
      continue;
    }
    if (cf.security !== fn.security) {
      push(
        'warn',
        'security-mismatch',
        fn.name,
        `函数 ${fn.name} 声明为 security ${fn.security}，catalog 实际为 ${cf.security}`,
      );
    }
    const effectiveDefiner = fn.security === 'definer' || cf.security === 'definer';
    if (effectiveDefiner && !isFixedSearchPath(cf.searchPath)) {
      push(
        'error',
        'definer-without-search-path',
        fn.name,
        `security definer 函数 ${fn.name} 未设置固定 search_path（当前: ${cf.searchPath ?? '未设置'}）`,
      );
    }
  }

  // missing-trigger: Declared trigger does not exist in catalog (matched by schema.table + name)
  for (const trigger of module.triggers) {
    const [schema, table] = splitQualifiedName(trigger.table);
    const found = catalog.triggers.find(
      (ct) => ct.schema === schema && ct.table === table && ct.name === trigger.name,
    );
    if (!found) {
      push(
        'error',
        'missing-trigger',
        `${trigger.table}.${trigger.name}`,
        `声明的触发器 ${trigger.name} 在表 ${trigger.table} 的 catalog 中不存在`,
      );
    } else if (found.enabled !== (trigger.enabled ?? true)) {
      push(
        'error',
        found.enabled ? 'trigger-enabled-mismatch' : 'disabled-trigger',
        `${trigger.table}.${trigger.name}`,
        `声明的触发器 ${trigger.name} 的启用状态与 catalog 不一致`,
      );
    }
  }

  // undeclared-trigger: Trigger exists in catalog on owned table but is not declared in manifest
  // (including disabled ones, which are also drift requiring declaration or cleanup)
  const declaredTriggerKeys = new Set(module.triggers.map((t) => `${t.table}::${t.name}`));
  for (const ct of catalog.triggers) {
    const qualified = `${ct.schema}.${ct.table}`;
    if (ownedTables.has(qualified) && !declaredTriggerKeys.has(`${qualified}::${ct.name}`)) {
      push(
        'warn',
        'undeclared-trigger',
        `${qualified}.${ct.name}`,
        `归属表 ${qualified} 上存在未声明的触发器 ${ct.name}${ct.enabled ? '' : '（已禁用）'}，可能发生漂移`,
      );
    }
  }

  // rls-disabled: Row Level Security is not enabled on owned table
  for (const table of module.tables) {
    const [schema, name] = splitQualifiedName(table);
    const ct = catalog.tables.find((t) => t.schema === schema && t.name === name);
    if (!ct) {
      push(
        'error',
        'missing-table',
        table,
        `声明的表 ${table} 在 catalog 中不存在`,
      );
    } else if (!ct.rlsEnabled) {
      push(
        'error',
        'rls-disabled',
        table,
        `归属表 ${table} 未开启行级安全（relrowsecurity = false）`,
      );
    }
  }

  // wildcard-grant: Permissions granted to PUBLIC role exist on owned table
  for (const grant of catalog.grants) {
    const qualified = `${grant.objectSchema}.${grant.objectName}`;
    if (ownedTables.has(qualified) && grant.grantee.toUpperCase() === 'PUBLIC') {
      push(
        'error',
        'wildcard-grant',
        qualified,
        `归属表 ${qualified} 存在授予 PUBLIC 的 ${grant.privilege} 权限`,
      );
    }
  }

  // grant-drift: Declared grant does not exist in catalog
  for (const grant of module.grants) {
    const [schema, name] = splitQualifiedName(grant.object);
    const found = catalog.grants.some(
      (cg) =>
        cg.objectSchema === schema &&
        cg.objectName === name &&
        cg.privilege.toLowerCase() === grant.privilege.toLowerCase() &&
        cg.grantee.toLowerCase() === grant.role.toLowerCase(),
    );
    if (!found) {
      push(
        'warn',
        'grant-drift',
        grant.object,
        `声明的授权 ${grant.privilege} ON ${grant.object} TO ${grant.role} 在 catalog 中不存在`,
      );
    }
  }

  return {
    module: module.name,
    issues,
    ok: !issues.some((issue) => issue.severity === 'error'),
  };
}

function sameRoles(expected: string[], actual: string[]): boolean {
  const normalize = (roles: string[]) => [...new Set(roles)].sort();
  return JSON.stringify(normalize(expected)) === JSON.stringify(normalize(actual));
}

function functionSignature(
  functionEntry: DatabaseCatalog['functions'][number],
): string | undefined {
  if (functionEntry.identityArguments === undefined) return undefined;
  return `${functionEntry.schema}.${functionEntry.name}(${functionEntry.identityArguments})`;
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  let quote: "'" | '"' | undefined;
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote) {
      if (char === quote && text[index + 1] === quote) {
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function unwrapDoubleParens(text: string): string {
  let current = text;
  let changed = true;
  while (changed) {
    changed = false;
    let out = '';
    for (let index = 0; index < current.length; index += 1) {
      if (current[index] === '(' && current[index + 1] === '(') {
        const outerClose = findMatchingParen(current, index);
        const innerClose = findMatchingParen(current, index + 1);
        if (outerClose !== -1 && innerClose === outerClose - 1) {
          const prev = index > 0 ? current[index - 1]! : '';
          if (!/[A-Za-z0-9_]/.test(prev)) {
            out += current.slice(index + 1, outerClose);
            index = outerClose;
            changed = true;
            continue;
          }
        }
      }
      out += current[index];
    }
    current = out;
  }
  return current;
}

function stripOuterParens(text: string): string {
  let current = text.trim();
  while (current.startsWith('(') && current.endsWith(')')) {
    if (findMatchingParen(current, 0) !== current.length - 1) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function foldPgArrayQuantifiers(input: string): string {
  let current = input;
  let changed = true;
  while (changed) {
    changed = false;
    const match = /(?:(=\s*any)|(<>|!=)\s*all)\s*\(\s*array\s*\[/i.exec(current);
    if (!match) break;
    const bracketStart = match.index + match[0].length - 1;
    let depth = 0;
    let inQuote = false;
    let bracketEnd = -1;
    for (let i = bracketStart; i < current.length; i += 1) {
      const ch = current[i]!;
      if (inQuote) {
        if (ch === "'" && current[i + 1] === "'") {
          i += 1;
          continue;
        }
        if (ch === "'") inQuote = false;
        continue;
      }
      if (ch === "'") {
        inQuote = true;
        continue;
      }
      if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) {
          bracketEnd = i;
          break;
        }
      }
    }
    if (bracketEnd === -1) break;
    let closeParen = bracketEnd + 1;
    while (closeParen < current.length && /\s/.test(current[closeParen]!)) closeParen += 1;
    if (current[closeParen] !== ')') break;
    const inner = current.slice(bracketStart + 1, bracketEnd).trim();
    const replacement = match[1] ? `in (${inner})` : `not in (${inner})`;
    current = `${current.slice(0, match.index)}${replacement}${current.slice(closeParen + 1)}`;
    changed = true;
  }
  return current;
}

/**
 * Canonicalizes emitted SQL policy predicates and PostgreSQL `pg_get_expr` output
 * while preserving string literals cleanly so online policy proof can match
 * functionally identical expressions regardless of Postgres pretty-printing,
 * enum casts, `= ANY (ARRAY[...])` rewrites, or `(SELECT auth.jwt())` InitPlans.
 */
export function normalizePgPolicyExpr(expr: string): string {
  const parts: string[] = [];
  let index = 0;
  let pendingWhitespace = false;
  while (index < expr.length) {
    const char = expr[index]!;
    if (char === "'" || char === '"') {
      if (pendingWhitespace && parts.length > 0) parts.push(' ');
      pendingWhitespace = false;
      const start = index;
      const quote = char;
      index += 1;
      while (index < expr.length) {
        if (expr[index] === quote) {
          if (expr[index + 1] === quote) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      const token = expr.slice(start, index);
      if (quote === '"' && /^"[a-z_][a-z0-9_]*"$/.test(token)) {
        parts.push(token.slice(1, -1));
      } else {
        parts.push(token);
      }
      continue;
    }
    if (/\s/.test(char)) {
      pendingWhitespace = true;
      index += 1;
      continue;
    }
    if (pendingWhitespace && parts.length > 0) {
      parts.push(' ');
    }
    pendingWhitespace = false;
    parts.push(char);
    index += 1;
  }

  const joined = parts.join('');

  // Transform SQL syntax & casts strictly outside single-quoted string literals.
  let out = '';
  let pos = 0;
  while (pos < joined.length) {
    if (joined[pos] === "'") {
      const start = pos;
      pos += 1;
      while (pos < joined.length) {
        if (joined[pos] === "'") {
          if (joined[pos + 1] === "'") {
            pos += 2;
            continue;
          }
          pos += 1;
          break;
        }
        pos += 1;
      }
      out += joined.slice(start, pos);
    } else {
      const start = pos;
      while (pos < joined.length && joined[pos] !== "'") pos += 1;
      const chunk = joined
        .slice(start, pos)
        .replace(
          /\s*::\s*(?:character\s+varying|double\s+precision|timestamp\s+with(?:out)?\s+time\s+zone|(?:[a-z_][a-z0-9_]*\s*\.\s*)?(?:"[^"]+"|[a-z_][a-z0-9_]*))(?:\s*\[\s*\])?/gi,
          '',
        )
        .replace(/\(\s+/g, '(')
        .replace(/\s+\)/g, ')')
        .replace(/\s*\.\s*/g, '.')
        .replace(/\s*->>\s*/g, '->>')
        .replace(/\s*,\s*/g, ', ')
        .replace(/!=/g, '<>')
        .replace(
          /\b(AND|OR|NOT|IS|NULL|EXISTS|SELECT|FROM|WHERE|AS|TRUE|FALSE|IN|ANY|ALL|ARRAY)\b/gi,
          (kw) => kw.toLowerCase(),
        );
      out += chunk;
    }
  }

  // Fold PostgreSQL `= any (array[...])` / `<> all (array[...])` and `(select auth.jwt() / current_setting() ...)` InitPlans.
  let folded = foldPgArrayQuantifiers(out.replace(/\s+/g, ' ').trim());
  folded = folded
    .replace(/\bpg_catalog\.current_setting\s*\(/gi, 'current_setting(')
    .replace(/\bcoalesce\s*\(/gi, 'coalesce(')
    .replace(/\bcurrent_setting\s*\(/gi, 'current_setting(')
    .replace(/\(\s*select\s+auth\.jwt\(\)(?:\s+as\s+[a-z_][a-z0-9_]*)?\s*\)/g, 'auth.jwt()')
    .replace(/\(\s*select\s+auth\.uid\(\)(?:\s+as\s+[a-z_][a-z0-9_]*)?\s*\)/gi, 'auth.uid()')
    .replace(
      /\(\s*select\s+\(?\s*auth\.jwt\(\)->>('(?:''|[^'])*')\s*\)?(?:\s+as\s+[a-z_][a-z0-9_]*)?\s*\)/g,
      '(auth.jwt()->>$1)',
    )
    .replace(
      /\(\s*select\s+(coalesce\s*\(\s*current_setting\s*\(\s*'(?:''|[^'])*'\s*(?:,\s*(?:true|false))?\s*\)\s*,\s*'(?:''|[^'])*'\s*\))(?:\s+as\s+[a-z_][a-z0-9_]*)?\s*\)/gi,
      '$1',
    )
    .replace(
      /\(\s*select\s+(current_setting\s*\(\s*'(?:''|[^'])*'\s*(?:,\s*(?:true|false))?\s*\))(?:\s+as\s+[a-z_][a-z0-9_]*)?\s*\)/gi,
      '$1',
    )
    .replace(/\bfrom\s+([a-z_][a-z0-9_.]*)\s+as\s+([a-z_][a-z0-9_]*)\b/g, 'from $1 $2');

  let prev = '';
  let simplified = unwrapDoubleParens(folded.replace(/\s+/g, ' ').trim());
  while (simplified !== prev) {
    prev = simplified;
    simplified = unwrapDoubleParens(
      simplified.replace(
        /(^|[\s(])\(\s*([a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*|'[^']*'|[0-9]+)\s*\)/g,
        (full, lead: string, atom: string, offset: number, str: string) => {
          const before = str.slice(0, offset + lead.length);
          if (/\bin\s*$/.test(before)) return full;
          return `${lead}${atom}`;
        },
      ),
    );
  }
  return flattenAssociativeBoolExpr(stripOuterParens(simplified));
}

function splitTopLevelBoolOp(expr: string, op: 'and' | 'or'): string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  const needle = ` ${op} `;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!;
    if (inQuote) {
      if (ch === "'" && expr[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") inQuote = false;
      continue;
    }
    if (ch === "'") {
      inQuote = true;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (depth === 0 && expr.startsWith(needle, i)) {
      parts.push(expr.slice(start, i).trim());
      start = i + needle.length;
      i += needle.length - 1;
    }
  }
  if (parts.length === 0) return undefined;
  parts.push(expr.slice(start).trim());
  return parts;
}

function normalizeWhereInsideExists(expr: string): string {
  const match = /^exists\s*\(\s*select\s+1\s+from\s+([a-z_][a-z0-9_.]*\s+[a-z_][a-z0-9_]*)\s+where\s+([\s\S]+)\)$/.exec(expr);
  if (!match) return expr;
  return `exists (select 1 from ${match[1]!} where ${flattenAssociativeBoolExpr(stripOuterParens(match[2]!))})`;
}

function flattenAssociativeBoolExpr(raw: string): string {
  const stripped = stripOuterParens(raw);
  const orParts = splitTopLevelBoolOp(stripped, 'or');
  if (orParts) {
    const flattened: string[] = [];
    for (const part of orParts) {
      const inner = stripOuterParens(part);
      const nestedOr = splitTopLevelBoolOp(inner, 'or');
      if (nestedOr) {
        for (const sub of splitTopLevelBoolOp(flattenAssociativeBoolExpr(inner), 'or') ?? [flattenAssociativeBoolExpr(inner)]) {
          flattened.push(sub);
        }
      } else {
        const norm = normalizeWhereInsideExists(flattenAssociativeBoolExpr(inner));
        flattened.push(`(${norm})`);
      }
    }
    return flattened.join(' or ');
  }
  const andParts = splitTopLevelBoolOp(stripped, 'and');
  if (andParts) {
    const flattened: string[] = [];
    for (const part of andParts) {
      const inner = stripOuterParens(part);
      const hasTopOr = splitTopLevelBoolOp(inner, 'or') !== undefined;
      const nestedAnd = !hasTopOr ? splitTopLevelBoolOp(inner, 'and') : undefined;
      if (nestedAnd) {
        for (const sub of splitTopLevelBoolOp(flattenAssociativeBoolExpr(inner), 'and') ?? [flattenAssociativeBoolExpr(inner)]) {
          flattened.push(sub);
        }
      } else {
        const norm = normalizeWhereInsideExists(flattenAssociativeBoolExpr(inner));
        flattened.push(`(${norm})`);
      }
    }
    return flattened.join(' and ');
  }
  if (stripped.startsWith('not ')) {
    const inner = stripOuterParens(stripped.slice(4));
    return `not (${flattenAssociativeBoolExpr(inner)})`;
  }
  return normalizeWhereInsideExists(stripped);
}

/**
 * Online proof comparing projected ZModel RLS specs (`EmittedPolicyRls`) against
 * live PostgreSQL `pg_policy` catalog entries read via `pg_get_expr`.
 */
export function reconcilePolicyRls(
  emitted: EmittedPolicyRls,
  catalog: DatabaseCatalog,
  options?: { requireForceRls?: boolean },
): ReconcileReport {
  const issues: ReconcileIssue[] = [];
  const push = (
    severity: ReconcileIssue['severity'],
    code: string,
    object: string,
    message: string,
  ) => issues.push({ severity, code, object, message });

  const requireForced = options?.requireForceRls ?? emitted.forceRls;
  const seenTables = new Set<string>();
  for (const spec of emitted.policies) {
    const qualified = `${spec.schema}.${spec.table}`;
    if (!seenTables.has(qualified)) {
      seenTables.add(qualified);
      const table = catalog.tables.find((t) => t.schema === spec.schema && t.name === spec.table);
      if (!table) {
        push('error', 'missing-table', qualified, `投射策略引用的表 ${qualified} 在 catalog 中不存在`);
      } else {
        if (!table.rlsEnabled) {
          push('error', 'rls-disabled', qualified, `投射表 ${qualified} 未开启行级安全（relrowsecurity = false）`);
        }
        if (requireForced && !table.rlsForced) {
          push('error', 'rls-not-forced', qualified, `投射表 ${qualified} 未开启 FORCE ROW LEVEL SECURITY`);
        }
      }
    }

    const found = catalog.policies.find(
      (cp) => cp.schema === spec.schema && cp.table === spec.table && cp.name === spec.name,
    );
    const policyObject = `${qualified}.${spec.name}`;
    if (!found) {
      push('error', 'missing-projected-policy', policyObject, `模型投射策略 ${spec.name} 在 catalog pg_policy 中不存在`);
      continue;
    }
    if (found.command !== spec.command) {
      push(
        'error',
        'policy-command-mismatch',
        policyObject,
        `投射策略 ${spec.name} 声明为 ${spec.command}，catalog 实际为 ${found.command}`,
      );
    }
    if (!found.roles.includes(spec.role)) {
      push(
        'error',
        'policy-roles-mismatch',
        policyObject,
        `投射策略 ${spec.name} 未绑定目标角色 ${spec.role}`,
      );
    }
    const actualPermissive = found.permissive ?? true;
    if (actualPermissive !== spec.permissive) {
      push(
        'error',
        'policy-permissive-mismatch',
        policyObject,
        `投射策略 ${spec.name} 预期 permissive=${String(spec.permissive)}，catalog 实际为 ${String(actualPermissive)}`,
      );
    }
    if (spec.usingExpr !== undefined) {
      const actualUsing = found.usingExpr;
      if (actualUsing === undefined || normalizePgPolicyExpr(actualUsing) !== normalizePgPolicyExpr(spec.usingExpr)) {
        push(
          'error',
          'policy-using-drift',
          policyObject,
          `投射策略 ${spec.name} 的 USING pg_get_expr 与模型投射谓词不一致`,
        );
      }
    }
    if (spec.checkExpr !== undefined) {
      const actualCheck = found.checkExpr;
      if (actualCheck === undefined || normalizePgPolicyExpr(actualCheck) !== normalizePgPolicyExpr(spec.checkExpr)) {
        push(
          'error',
          'policy-check-drift',
          policyObject,
          `投射策略 ${spec.name} 的 WITH CHECK pg_get_expr 与模型投射谓词不一致`,
        );
      }
    }
  }

  return {
    module: `policy-rls:${emitted.role}`,
    issues,
    ok: !issues.some((issue) => issue.severity === 'error'),
  };
}
