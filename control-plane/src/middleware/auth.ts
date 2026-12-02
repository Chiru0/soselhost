// Authentication Middleware
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import { verifyAccessToken } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

export const authMiddleware = createMiddleware<{ Bindings: CloudflareBindings }>(async (c, next) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    throw new HTTPException(401, { message: 'Missing or invalid Authorization header' });
  }

  const token = authHeader.slice(7);
  const payload = await verifyAccessToken(c.env, token);

  if (!payload) {
    throw new HTTPException(401, { message: 'Invalid or expired token' });
  }

  // Attach user to context
  c.set('user', payload);
  c.set('userId', payload.sub);
  c.set('userRole', payload.role);

  await next();
});

// Optional auth - doesn't throw if no token
export const optionalAuthMiddleware = createMiddleware<{ Bindings: CloudflareBindings }>(async (c, next) => {
  const authHeader = c.req.header('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    const payload = await verifyAccessToken(c.env, token);
    if (payload) {
      c.set('user', payload);
      c.set('userId', payload.sub);
      c.set('userRole', payload.role);
    }
  }
  await next();
});