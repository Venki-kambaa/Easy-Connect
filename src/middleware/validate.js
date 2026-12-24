import { ZodError } from 'zod';
import { badRequest } from '../utils/errors.js';

export function validate(parts = {}) {
  return (req, _res, next) => {
    try {
      if (parts.body) {
        req.body = parts.body.parse(req.body ?? {});
      }
      if (parts.query) {
        req.validatedQuery = parts.query.parse(req.query ?? {});
      }
      if (parts.params) {
        req.validatedParams = parts.params.parse(req.params ?? {});
      }
      next();
    } catch (error) {
      if (error instanceof ZodError) {
        next(
          badRequest(
            'Validation failed',
            'VALIDATION_ERROR',
            error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message
            }))
          )
        );
      } else {
        next(error);
      }
    }
  };
}

export function parseOrThrow(schema, data, message = 'Validation failed') {
  try {
    return schema.parse(data);
  } catch (error) {
    if (error instanceof ZodError) {
      throw badRequest(
        message,
        'VALIDATION_ERROR',
        error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message
        }))
      );
    }
    throw error;
  }
}
