import { apiErrorSchema } from '@osvald/shared';

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413;

/**
 * The `ApiError` response schema for each status a route can fail with, so a
 * route declares `...errorResponses(401, 403, 404)` instead of repeating
 * `apiErrorSchema` for every code.
 */
export function errorResponses<S extends ErrorStatus>(
  ...statuses: S[]
): Record<S, typeof apiErrorSchema> {
  // `Object.fromEntries` widens the keys to `string`; the statuses are the keys by construction.
  return Object.fromEntries(statuses.map((status) => [status, apiErrorSchema])) as Record<
    S,
    typeof apiErrorSchema
  >;
}
