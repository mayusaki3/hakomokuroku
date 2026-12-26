import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { mfaWriteTransaction } from '../src/server/mfa-write-transaction';

const mock = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock('@/server/prisma', () => ({ prisma: { $transaction: mock.transaction } }));

/** Use the actual Prisma error class; a matching code on a plain object is not enough. */
function known(code: string) {
  return new Prisma.PrismaClientKnownRequestError('synthetic isolated fault', {
    code, clientVersion: 'test',
  });
}

/** Each successful start receives a separate transaction object. */
function tx() {
  return { $executeRaw: vi.fn(async (_strings: TemplateStringsArray) => 0) };
}
type TestTx = ReturnType<typeof tx>;
type Callback = (t: TestTx) => Promise<unknown>;

const reservation = 'UPDATE "LoginChallenge" SET "used" = "used" WHERE 0';

describe('MFA shared writer bounded retry', () => {
  beforeEach(() => { mock.transaction.mockReset(); });

  it('MFA-RACE-025-U01: normal success reserves first and preserves result', async () => {
    const t = tx();
    const result = { value: 42 };
    const operation = vi.fn(async () => {
      expect(t.$executeRaw).toHaveBeenCalledOnce();
      return result;
    });
    mock.transaction.mockImplementationOnce(async (fn: Callback) => fn(t));

    await expect(mfaWriteTransaction(operation)).resolves.toBe(result);
    expect(mock.transaction).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledWith(t);
    expect(t.$executeRaw.mock.calls[0][0][0]).toBe(reservation);
  });

  it('MFA-RACE-025-U02: start P1008 settles before another transaction begins', async () => {
    const events: string[] = [];
    const t = tx();
    mock.transaction.mockImplementationOnce(async () => {
      events.push('first-start');
      await Promise.resolve();
      events.push('first-rejected');
      throw known('P1008');
    }).mockImplementationOnce(async (fn: Callback) => {
      events.push('second-start');
      return fn(t);
    });
    const operation = vi.fn(async () => { events.push('operation'); return 7; });
    await expect(mfaWriteTransaction(operation)).resolves.toBe(7);
    expect(events).toEqual(['first-start', 'first-rejected', 'second-start', 'operation']);
    expect(mock.transaction).toHaveBeenCalledTimes(2);
    expect(operation).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledWith(t);
  });

  it('MFA-RACE-025-U03: reservation P1008 never enters first operation', async () => {
    const first = tx();
    const second = tx();
    first.$executeRaw.mockRejectedValueOnce(known('P1008'));
    mock.transaction.mockImplementationOnce(async (fn: Callback) => fn(first))
      .mockImplementationOnce(async (fn: Callback) => fn(second));
    const operation = vi.fn(async () => 'ok');
    await expect(mfaWriteTransaction(operation)).resolves.toBe('ok');
    expect(mock.transaction).toHaveBeenCalledTimes(2);
    expect(first.$executeRaw).toHaveBeenCalledOnce();
    expect(second.$executeRaw).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledWith(second);
  });

  it('MFA-RACE-025-U04: two P1008 failures stop at two and preserve last error', async () => {
    const last = known('P1008');
    mock.transaction.mockRejectedValueOnce(known('P1008')).mockRejectedValueOnce(last);
    const operation = vi.fn(async () => 'never');
    await expect(mfaWriteTransaction(operation)).rejects.toBe(last);
    expect(mock.transaction).toHaveBeenCalledTimes(2);
    expect(operation).not.toHaveBeenCalled();
  });

  it('MFA-RACE-025-U05a: operation P1008 is never retried', async () => {
    const fault = known('P1008');
    mock.transaction.mockImplementationOnce(async (fn: Callback) => fn(tx()));
    const operation = vi.fn(async () => { throw fault; });
    await expect(mfaWriteTransaction(operation)).rejects.toBe(fault);
    expect(mock.transaction).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledOnce();
  });

  it('MFA-RACE-025-U05b: commit response error after operation is never retried', async () => {
    const fault = known('P1008');
    mock.transaction.mockImplementationOnce(async (fn: Callback) => {
      await fn(tx());
      throw fault;
    });
    const operation = vi.fn(async () => 'possibly committed');
    await expect(mfaWriteTransaction(operation)).rejects.toBe(fault);
    expect(mock.transaction).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledOnce();
  });

  it.each([
    ['a-P2028', known('P2028')],
    ['b-P2002', known('P2002')],
    ['c-other-known', known('P2034')],
    ['d-fake-code', { code: 'P1008', name: 'PrismaClientKnownRequestError' }],
    ['e-ordinary-error', Object.assign(new Error('synthetic'), { code: 'P1008' })],
    ['f-non-error', 'P1008'],
  ] as const)('MFA-RACE-025-U06-%s: non-eligible start error is propagated', async (_label, fault) => {
    mock.transaction.mockRejectedValueOnce(fault);
    const operation = vi.fn(async () => 'never');
    await expect(mfaWriteTransaction(operation)).rejects.toBe(fault);
    expect(mock.transaction).toHaveBeenCalledOnce();
    expect(operation).not.toHaveBeenCalled();
  });

  it('MFA-RACE-025-U07: second different failure is propagated without third attempt', async () => {
    const fault = known('P2028');
    const t = tx();
    t.$executeRaw.mockRejectedValueOnce(fault);
    mock.transaction.mockRejectedValueOnce(known('P1008'))
      .mockImplementationOnce(async (fn: Callback) => fn(t));
    const operation = vi.fn(async () => 'never');
    await expect(mfaWriteTransaction(operation)).rejects.toBe(fault);
    expect(mock.transaction).toHaveBeenCalledTimes(2);
    expect(operation).not.toHaveBeenCalled();
  });
});
