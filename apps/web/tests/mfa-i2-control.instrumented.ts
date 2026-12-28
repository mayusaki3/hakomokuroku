/**
 * Test-only replacement for the inert adapter. The identical file is staged
 * over src/server/mfa-i2-control.ts only in the isolated instrumented build.
 * The listener supplies a process-local bridge; headers alone are never authority.
 */
type Context = { method: string; route: string; group: string; requestId: string };
type TestBridge = { waitBeforeAdmission(token: string, context: Context): Promise<void> };

/**
 * Hand the one-use capability and the actual Next request context to the
 * listener bridge. No production DB/auth result is changed here.
 * @param request Actual route request after JSON validation.
 * @returns null, matching the inert adapter's external result.
 */
export async function getMfaTestControl(request: Request): Promise<null> {
  const key = Symbol.for('MFA_I2_INSTRUMENTED_ONLY');
  const bridge = (globalThis as unknown as Record<symbol, TestBridge | undefined>)[key];
  if (!bridge || typeof bridge.waitBeforeAdmission !== 'function') return null;
  const token = request.headers.get('x-mfa-i2-capability');
  if (!token) return null;
  const url = new URL(request.url);
  if (url.search) return null;
  await bridge.waitBeforeAdmission(token, {
    method: request.method, route: url.pathname,
    group: request.headers.get('x-mfa-race-test-group') ?? '',
    requestId: request.headers.get('x-mfa-race-test-request-id') ?? '',
  });
  return null;
}
