export class PostrustActivationRolledBackError extends Error {
  readonly code = "POSTRUST_ACTIVATION_ROLLED_BACK";

  constructor(projectRef: string, activationError: unknown) {
    super(`Postrust activation rolled back for ${projectRef}`, { cause: activationError });
    this.name = "PostrustActivationRolledBackError";
  }
}

export class PostrustActivationRollbackError extends AggregateError {
  readonly code = "POSTRUST_ACTIVATION_ROLLBACK_FAILED";

  constructor(projectRef: string, activationError: unknown, rollbackError: unknown) {
    super(
      [activationError, rollbackError],
      `Postrust activation failed and the previous generation could not be restored for ${projectRef}`,
    );
    this.name = "PostrustActivationRollbackError";
  }
}

export interface PostrustActivationTransaction<T> {
  projectRef: string;
  previousPointerTarget: string | null;
  activate: () => Promise<T>;
  rollback: (previousPointerTarget: string | null) => Promise<void>;
}

export async function completePostrustActivation<T>(
  transaction: PostrustActivationTransaction<T>,
): Promise<T> {
  try {
    return await transaction.activate();
  } catch (activationError: unknown) {
    try {
      await transaction.rollback(transaction.previousPointerTarget);
    } catch (rollbackError: unknown) {
      throw new PostrustActivationRollbackError(
        transaction.projectRef,
        activationError,
        rollbackError,
      );
    }
    throw new PostrustActivationRolledBackError(transaction.projectRef, activationError);
  }
}
