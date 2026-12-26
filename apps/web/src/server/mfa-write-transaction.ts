import { Prisma } from '@prisma/client';
import { prisma } from '@/server/prisma';

/**
 * Serialize MFA final decisions before any state reads on SQLite.
 * The zero-row UPDATE acquires the write reservation without changing rows.
 * Retry only a genuine P1008 before operation entry, once, after the first
 * transaction has rejected. Never repeat an entered operation or an ambiguous
 * commit. The callback must have no external effects.
 *
 * @param operation Final guards and database updates within the reserved transaction.
 * @returns The result of the successfully committed operation.
 * @throws The transaction error when retry is not permitted or the last attempt fails.
 */
export async function mfaWriteTransaction<T>(
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  let operationStarted = false;
  const execute = () => prisma.$transaction(async tx => {
    await tx.$executeRaw`UPDATE "LoginChallenge" SET "used" = "used" WHERE 0`;
    operationStarted = true;
    return operation(tx);
  });

  try {
    // Await the whole transaction, not just its operation, before deciding.
    return await execute();
  } catch (error) {
    if (
      operationStarted ||
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== 'P1008'
    ) {
      throw error;
    }
  }

  // Outside the catch: a second failure propagates with no further retry.
  return execute();
}
