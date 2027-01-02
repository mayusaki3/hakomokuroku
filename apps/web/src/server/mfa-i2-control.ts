/**
 * Inert production adapter. The isolated staging build may replace this file;
 * the normal build must not import any test implementation or inspect headers.
 * @param _request Request handled by the ordinary authentication route.
 * @returns null: no test control is available.
 */
export function getMfaTestControl(_request: Request): null {
  return null;
}

/** Shape shared with the isolated adapter; the ordinary implementation returns null. */
type AdmissionControl = {
  beforeAdmission(): Promise<void>;
  afterAdmission(): Promise<void>;
  close(): Promise<void>;
  status(): { closed: boolean; activeWaiters: number };
};

/** Request-local admission control is unavailable in the normal build.
 * @param _request Ordinary authentication route request; never inspected.
 * @returns null, without reading a bridge, headers, or environment.
 */
export function getMfaAdmissionControl(_request: Request): AdmissionControl | null {
  return null;
}
