// One error shape for the whole API:
// { "error": { "code": "SOME_CODE", "message": "human readable", "details"?: any } }
export class AppError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) =>
  new AppError(400, 'BAD_REQUEST', msg, details);
export const unauthorized = (msg = 'Missing or invalid token') =>
  new AppError(401, 'UNAUTHORIZED', msg);
export const forbidden = (msg = 'You are not allowed to do this') =>
  new AppError(403, 'FORBIDDEN', msg);
export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, msg: string, details?: unknown) =>
  new AppError(409, code, msg, details);
