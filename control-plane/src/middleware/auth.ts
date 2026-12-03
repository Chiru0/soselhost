// Authentication Middleware
import { createMiddleware } from 'hono/factory';
import { verifyAccessToken } from '../auth/index.js';
import { HTTPException } from 'hono/http-exception';
import type { CloudflareBindings } from '../types/env.js';

interface AuthPayload {
  sub: string;
  email: string;
  role: string;
}

declare module 'hono' {
  interface ContextVariableMap {
    user: AuthPayload;
  }
}

// Required authentication middleware
export const authMiddleware = createMiddleware<{ Bindings: CloudflareBindings }>(async (c, next) => {
  const authHeader = c.req.header('Authorization');

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new HTTPException(401, { message: 'Missing or invalid authorization header' });
  }

  const token = authHeader.slice(7);
  const payload = await verifyAccessToken(c.env, token);

  if (!payload) {
    throw new HTTPException(401, { message: 'Invalid or expired token' });
  }

  c.set('user', payload);
  await next();
});

// Optional authentication middleware (doesn't throw if no auth)
export const optionalAuthMiddleware = createMiddleware<{ Bindings: CloudflareBindings }>(async (c, next) => {
  const authHeader = c.req.header('Authorization');

  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    const payload = await verifyAccessToken(c.env, token);
    if (payload) {
      c.set('user', payload);
    }
  }

  await next();
});

// Admin-only middleware
export const adminMiddleware = createMiddleware<{ Bindings: CloudflareBindings }>(async (c, next) => {
  const user = c.get('user');
  if (!user || user.role !== 'admin') {
    throw new HTTPException(403, { message: 'Admin access required' });
  }
  await next();
});

// Permission check middleware factory
export function requirePermissionMiddleware(permission: string) {
  return createMiddleware<{ Bindings: CloudflareBindings }>(async (c, next) => {
    const user = c.get('user');
    if (!user) {
      throw new HTTPException(401, { message: 'Authentication required' });
    }

    // Import permission check
    const { hasPermission } = await import('../auth/index.js');
    if (!hasPermission(user.role, permission as any)) {
      throw new HTTPException(403, { message: `Requires permission: ${permission}` });
    }

    await next();
  });
}