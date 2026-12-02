// Rate Limiting Middleware
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import type { CloudflareBindings } from '../types/env.js';

const DEFAULT_LIMIT = 100; // requests per window
const DEFAULT_WINDOW_MS = 60 * 1000; // 1 minute
const AUTH_LIMIT = 10; // auth endpoints stricter
const AUTH_WINDOW_MS = 60 * 1000; // 1 minute

interface RateLimitConfig {
  limit: number;
  windowMs: number;
  keyPrefix: string;
}

const ENDPOINT_CONFIGS: Record<string, RateLimitConfig> = {
  '/api/v1/auth/login': { limit: AUTH_LIMIT, windowMs: AUTH_WINDOW_MS, keyPrefix: 'auth:login' },
  '/api/v1/auth/register': { limit: 5, windowMs: 60 * 60 * 1000, keyPrefix: 'auth:register' }, // 5 per hour
  '/api/v1/auth/refresh': { limit: 20, windowMs: 60 * 1000, keyPrefix: 'auth:refresh' },
  '/api/v1/servers': { limit: 50, windowMs: 60 * 1000, keyPrefix: 'servers' },
  '/api/v1/hosts': { limit: 50, windowMs: 60 * 1000, keyPrefix: 'hosts' },
  '/api/v1/backups': { limit: 30, windowMs: 60 * 1000, keyPrefix: 'backups' },
  '/api/v1/migrations': { limit: 10, windowMs: 60 * 1000, keyPrefix: 'migrations' },
};

function getConfig(path: string): RateLimitConfig {
  for (const [pattern, config] of Object.entries(ENDPOINT_CONFIGS)) {
    if (path.startsWith(pattern)) return config;
  }
  return { limit: DEFAULT_LIMIT, windowMs: DEFAULT_WINDOW_MS, keyPrefix: 'default' };
}

export const rateLimitMiddleware = createMiddleware<{ Bindings: CloudflareBindings }>(async (c, next) => {
  const config = getConfig(c.req.path);

  // Get client identifier
  const ip = c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() || 'unknown';
  const userId = c.get('userId') as string | undefined;
  const key = userId ? `${config.keyPrefix}:user:${userId}` : `${config.keyPrefix}:ip:${ip}`;

  const kv = c.env.RATE_LIMIT_KV;
  const now = Date.now();
  const windowStart = now - config.windowMs;

  // Get current count
  const current = await kv.get(key, 'json') as { count: number; windowStart: number } | null;

  let count = 0;
  let currentWindowStart = now;

  if (current && current.windowStart > windowStart) {
    count = current.count;
    currentWindowStart = current.windowStart;
  } else {
    currentWindowStart = now;
  }

  // Check limit
  if (count >= config.limit) {
    const retryAfter = Math.ceil((currentWindowStart + config.windowMs - now) / 1000);
    throw new HTTPException(429, {
      message: 'Rate limit exceeded',
      headers: {
        'Retry-After': retryAfter.toString(),
        'X-RateLimit-Limit': config.limit.toString(),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': Math.ceil((currentWindowStart + config.windowMs) / 1000).toString(),
      },
    });
  }

  // Increment
  await kv.put(key, JSON.stringify({ count: count + 1, windowStart: currentWindowStart }), {
    expirationTtl: Math.ceil(config.windowMs / 1000) + 10,
  });

  // Add rate limit headers
  c.header('X-RateLimit-Limit', config.limit.toString());
  c.header('X-RateLimit-Remaining', (config.limit - count - 1).toString());
  c.header('X-RateLimit-Reset', Math.ceil((currentWindowStart + config.windowMs) / 1000).toString());

  await next();
});