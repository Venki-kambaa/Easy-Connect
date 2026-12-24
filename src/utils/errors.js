export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.expose = true;
  }
}

export const badRequest = (message, code = 'BAD_REQUEST', details) =>
  new AppError(400, code, message, details);

export const unauthorized = (message = 'Authentication required', code = 'UNAUTHORIZED') =>
  new AppError(401, code, message);

export const forbidden = (message = 'You do not have permission to perform this action', code = 'FORBIDDEN') =>
  new AppError(403, code, message);

export const notFound = (message = 'Resource not found', code = 'NOT_FOUND') =>
  new AppError(404, code, message);

export const conflict = (message, code = 'CONFLICT', details) =>
  new AppError(409, code, message, details);

export const badGateway = (message, code = 'UPSTREAM_ERROR', details) =>
  new AppError(502, code, message, details);

export const serviceUnavailable = (message, code = 'SERVICE_UNAVAILABLE', details) =>
  new AppError(503, code, message, details);

export const asyncHandler = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

export function errorPayload(error) {
  return {
    error: {
      code: error.code || 'INTERNAL_ERROR',
      message: error.expose ? error.message : 'Something went wrong',
      ...(error.details !== undefined ? { details: error.details } : {})
    }
  };
}
