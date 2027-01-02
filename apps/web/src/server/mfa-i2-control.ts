/**
 * Inert production adapter. The isolated staging build may replace this file;
 * the normal build must not import any test implementation or inspect headers.
 * @param _request Request handled by the ordinary authentication route.
 * @returns null: no test control is available.
 */
export function getMfaTestControl(_request: Request): null {
  return null;
}

/** Request-local admission control is unavailable in the normal build.
 * @param _request Ordinary authentication route request; never inspected.
 * @returns null, without reading a bridge, headers, or environment.
 */
export function getMfaAdmissionControl(_request: Request): null {
  return null;
}
