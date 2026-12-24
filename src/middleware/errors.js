import { ZodError } from 'zod';
import { AppError, errorPayload } from '../utils/errors.js';
import { config } from '../config/env.js';

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.originalUrl} not found` }
  });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(error, req, res, _next) {
  if (error instanceof AppError) {
    if (error.status >= 500) {
      console.error(`[${error.code}]`, error.message);
    }
    return res.status(error.status).json(errorPayload(error));
  }

  if (error instanceof ZodError) {
    return res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues?.[0]?.message || 'Invalid request input',
        details: error.issues?.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
      }
    });
  }

  if (error?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON' } });
  }

  if (error?.code === 'ER_DUP_ENTRY') {
    return res.status(409).json({
      error: { code: 'DUPLICATE_RECORD', message: 'A record with these details already exists' }
    });
  }

  if (error?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request too large' } });
  }

  console.error('Unhandled error:', error);
  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Something went wrong on our side',
      ...(config.isProduction ? {} : { details: error?.message })
    }
  });
}
