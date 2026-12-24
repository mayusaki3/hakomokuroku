import type { Prisma } from '@prisma/client';
import { prisma } from '@/server/prisma';

/**
 * Serialize MFA final decisions before any state reads on SQLite.
 * The zero-row UPDATE acquires the write reservation without changing rows.
 * The callback must have no external effects. Automatic retries remain
 * disabled until the actual Prisma/SQLite rollback error contract is verified;
 * an ambiguous commit must never be repeated.
 */
export async function mfaWriteTransaction<T>(
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`UPDATE "LoginChallenge" SET "used" = "used" WHERE 0`;
    return operation(tx);
  });
}
