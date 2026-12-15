import { describe, expect, test } from 'bun:test';
import {
  compileGeneratedApprovalCatalog,
  createApprovalModelFromGenerated,
  createRoleBasedApprovalGuards,
  type CompilerGeneratedApprovalDefinition,
} from '../src/index.js';

type ClaimState = 'draft' | 'manager_review' | 'finance_review' | 'approved' | 'rejected';
type ClaimEvent = 'SUBMIT' | 'MANAGER_APPROVE' | 'FINANCE_APPROVE' | 'REJECT';

const GENERATED_CLAIM_DEFINITION: CompilerGeneratedApprovalDefinition<ClaimState, ClaimEvent> = {
  key: 'expenseclaim-approval',
  version: 'v1',
  initial: 'draft',
  states: ['draft', 'manager_review', 'finance_review', 'approved', 'rejected'],
  terminal: ['approved', 'rejected'],
  transitions: [
    { from: 'draft', event: 'SUBMIT', to: 'manager_review', guard: 'canSubmit' },
    { from: 'manager_review', event: 'MANAGER_APPROVE', to: 'finance_review', guard: 'isManager' },
    { from: 'manager_review', event: 'REJECT', to: 'rejected', guard: 'isManager' },
    { from: 'finance_review', event: 'FINANCE_APPROVE', to: 'approved', guard: 'isFinanceQuorum' },
    { from: 'finance_review', event: 'REJECT', to: 'rejected', guard: 'isFinanceReviewer' },
  ],
};

describe('@supacloud/approval compiler-generated workflow bridge', () => {
  test('compiles GeneratedApprovalDefinition into XState-validated durable model with declarative role/quorum/self-approval guards', () => {
    const guards = createRoleBasedApprovalGuards({
      canSubmit: 'allow',
      isManager: {
        anyOfRoles: ['manager', 'director'],
        forbidSelfApproval: true,
      },
      isFinanceReviewer: {
        anyOfRoles: ['finance'],
      },
      isFinanceQuorum: {
        anyOfRoles: ['finance'],
        requiredPermission: 'finance:approve_payout',
        minApprovalsCount: 2,
      },
    });

    const model = createApprovalModelFromGenerated(GENERATED_CLAIM_DEFINITION, guards);
    expect(model.definition.key).toBe('expenseclaim-approval');

    // 1) Self-approval blocked even if actor has manager role
    const selfBlocked = model.evaluateFlat({
      tenantId: 'tenant_1',
      entityId: 'claim_1',
      state: 'manager_review',
      rowVersion: 2,
      expectedRowVersion: 2,
      requestId: 'req_1',
      actorId: 'user_author',
      event: 'MANAGER_APPROVE',
      context: {
        roles: ['manager'],
        ownerId: 'user_author',
      },
    });
    expect(selfBlocked.kind).toBe('blocked');
    if (selfBlocked.kind === 'blocked') {
      expect(selfBlocked.code).toBe('guard_denied');
      expect(selfBlocked.reasons[0]).toContain('Self-approval is forbidden');
    }

    // 2) Distinct manager succeeds -> proposes finance_review
    const managerOk = model.evaluateFlat({
      tenantId: 'tenant_1',
      entityId: 'claim_1',
      state: 'manager_review',
      rowVersion: 2,
      expectedRowVersion: 2,
      requestId: 'req_2',
      actorId: 'user_mgr',
      event: 'MANAGER_APPROVE',
      context: {
        roles: ['manager'],
        ownerId: 'user_author',
      },
    });
    expect(managerOk).toMatchObject({ kind: 'proposal', nextState: 'finance_review' });

    // 3) Finance approval without quorum (1/2) blocked; with quorum (2/2) + permission approved
    const quorumBlocked = model.evaluateFlat({
      tenantId: 'tenant_1',
      entityId: 'claim_1',
      state: 'finance_review',
      rowVersion: 3,
      expectedRowVersion: 3,
      requestId: 'req_3',
      actorId: 'user_cfo',
      event: 'FINANCE_APPROVE',
      context: {
        roles: ['finance'],
        permissions: ['finance:approve_payout'],
        approvalsCount: 1,
      },
    });
    expect(quorumBlocked.kind).toBe('blocked');

    const quorumMet = model.evaluateFlat({
      tenantId: 'tenant_1',
      entityId: 'claim_1',
      state: 'finance_review',
      rowVersion: 3,
      expectedRowVersion: 3,
      requestId: 'req_4',
      actorId: 'user_cfo',
      event: 'FINANCE_APPROVE',
      context: {
        roles: ['finance'],
        permissions: ['finance:approve_payout'],
        approvalsCount: 2,
      },
    });
    expect(quorumMet).toMatchObject({ kind: 'proposal', nextState: 'approved' });

    // 4) Catalog batch compilation
    const catalog = compileGeneratedApprovalCatalog(
      { ExpenseClaim: GENERATED_CLAIM_DEFINITION },
      { ExpenseClaim: guards },
    );
    expect(catalog['ExpenseClaim']?.definition.version).toBe('v1');
  });
});
