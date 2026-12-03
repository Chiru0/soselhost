// Request ID Middleware
import { createMiddleware } from 'hono/factory';
import { randomUUID } from 'crypto';
import type { CloudflareBindings } from '../types/env.js';

declare module 'hono' {
  interface ContextVariableMap {
    requestId: string;
  }
}

export const requestIdMiddleware = createMiddleware<{ Bindings: CloudflareBindings }>(async (c, next) => {
  const requestId = c.req.header('X-Request-ID') || randomUUID();
  c.set('requestId', requestId);
  c.header('X-Request-ID', requestId);
  await next();
});