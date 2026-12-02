// Error Handler Middleware
import { HTTPException } from 'hono/http-exception';
import { ZodError } from 'zod';
import type { Env, CloudflareBindings } from '../types/env.js';

export const errorHandler = (err: Error, c: Env) => {
  const requestId = c.get('requestId') as string | undefined;

  // Log error
  console.error(`[ERROR] ${requestId || 'unknown'} - ${err.name}: ${err.message}`, {
    requestId,
    path: c.req.path,
    method: c.req.method,
    stack: err.stack,
  });

  // HTTP Exception (intentional errors)
  if (err instanceof HTTPException) {
    return c.json(
      {
        error: err.message,
        code: err.status.toString(),
        requestId,
      },
      err.status
    );
  }

  // Zod validation errors
  if (err instanceof ZodError) {
    return c.json(
      {
        error: 'Validation failed',
        code: 'VALIDATION_ERROR',
        details: err.errors.map(e => ({
          path: e.path.join('.'),
          message: e.message,
          code: e.code,
        })),
        requestId,
      },
      400
    );
  }

  // Database errors
  if (err.name === 'DrizzleError' || err.message.includes('constraint')) {
    return c.json(
      {
        error: 'Database constraint violation',
        code: 'CONSTRAINT_ERROR',
        requestId,
      },
      409
    );
  }

  // Generic server error
  const isDev = c.env.ENVIRONMENT === 'development';
  return c.json(
    {
      error: isDev ? err.message : 'Internal server error',
      code: 'INTERNAL_ERROR',
      requestId,
      ...(isDev && { stack: err.stack }),
    },
    500
  );
};