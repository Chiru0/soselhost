// Error Handler Middleware
import { createMiddleware, HTTPException } from 'hono/factory';
import { ZodError } from 'zod';
import { DrizzleError } from 'drizzle-orm';
import type { CloudflareBindings } from '../types/env.js';

export const errorHandler = createMiddleware<{ Bindings: CloudflareBindings }>(async (c, next) => {
  try {
    await next();
  } catch (err) {
    // HTTP Exception (intentional errors with status codes)
    if (err instanceof HTTPException) {
      const response = err.getResponse();
      const body = await response.json().catch(() => ({ message: err.message }));
      return c.json({ error: body.message || err.message }, err.status);
    }

    // Zod validation errors
    if (err instanceof ZodError) {
      const issues = err.issues.map(e => ({
        field: e.path.join('.'),
        message: e.message,
        code: e.code,
      }));
      return c.json({ error: 'Validation failed', issues }, 400);
    }

    // Drizzle database errors
    if (err instanceof DrizzleError) {
      console.error('[DB Error]', err);

      // Check for unique constraint violations
      if (err.message.includes('unique') || err.message.includes('duplicate')) {
        return c.json({ error: 'Resource already exists' }, 409);
      }

      // Check for foreign key violations
      if (err.message.includes('foreign key') || err.message.includes('constraint')) {
        return c.json({ error: 'Referenced resource not found' }, 400);
      }

      return c.json({ error: 'Database error' }, 500);
    }

    // Generic errors
    console.error('[Error]', err);

    // In development, include stack trace
    const isDev = c.env.ENVIRONMENT === 'development';

    return c.json({
      error: 'Internal server error',
      ...(isDev && { message: err instanceof Error ? err.message : 'Unknown error', stack: err instanceof Error ? err.stack : undefined }),
    }, 500);
  }
});

// Not found handler
export const notFoundHandler = (c: any) => {
  return c.json({ error: 'Not found', path: c.req.path }, 404);
};