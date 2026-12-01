/**
 * API errors. Every failure leaves the API as `{ error: <code>, message }` (docs/api.md). Handlers
 * throw these; the router turns them into responses.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message: string): HttpError =>
  new HttpError(400, 'bad_request', message);

/** Not visible to the caller — or genuinely absent. The two are deliberately indistinguishable. */
export const notFound = (message = 'Not found'): HttpError =>
  new HttpError(404, 'not_found', message);

/** Visible, but the caller's role can't do this. Only ever thrown after access has been resolved. */
export const forbidden = (message = 'Your role on this notebook does not allow that'): HttpError =>
  new HttpError(403, 'forbidden', message);

export const conflict = (message: string): HttpError => new HttpError(409, 'conflict', message);

export const tooLarge = (message: string): HttpError => new HttpError(413, 'too_large', message);

/** True for DynamoDB's failed-condition errors, whether from a single write or a transaction. */
export function isConditionFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name;
  if (name === 'ConditionalCheckFailedException') return true;
  if (name === 'TransactionCanceledException') {
    const reasons = (err as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
    return (reasons ?? []).some((r) => r.Code === 'ConditionalCheckFailed');
  }
  return false;
}
