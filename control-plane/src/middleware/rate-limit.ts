// Rate Limiting Middleware
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import type { CloudflareBindings } from '../types/env.js';

interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
  keyPrefix?: string;
}

const defaultLimits: Record<string, RateLimitConfig> = {
  '/api/v1/auth/login': { windowMs: 15 * 60 * 1000, maxRequests: 10 },
  '/api/v1/auth/register': { windowMs: 60 * 60 * 1000, maxRequests: 5 },
  '/api/v1/auth/refresh': { windowMs: 15 * 60 * 1000, maxRequests: 20 },
  '/api/v1/servers': { windowMs: 60 * 1000, maxRequests: 100 },
  '/api/v1/servers/:serverId/action': { windowMs: 60 * 1000, maxRequests: 30 },
  '/api/v1/servers/:serverId/console': { windowMs: 60 * 1000, maxRequests: 60 },
  '/api/v1/hosts': { windowMs: 60 * 1000, maxRequests: 50 },
  '/api/v1/backups': { windowMs: 60 * 1000, maxRequests: 20 },
  '/api/v1/migrations': { windowMs: 60 * 1000, maxRequests: 10 },
  'default': { windowMs: 60 * 1000, maxRequests: 100 },
};

export const rateLimitMiddleware = createMiddleware<{ Bindings: CloudflareBindings }>(async (c, next) => {
  const path = c.req.path;
  const method = c.req.method;

  // Skip rate limiting for health checks
  if (path.startsWith('/health')) {
    await next();
    return;
  }

  // Find matching rate limit config
  let config = defaultLimits.default;
  for (const [pattern, limit] of Object.entries(defaultLimits)) {
    if (matchPath(path, pattern)) {
      config = limit;
      break;
    }
  }

  // Get client identifier (IP + User ID if authenticated)
  const ip = c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || 'unknown';
  const user = c.get('user');
  const key = `${config.keyPrefix || 'ratelimit'}:${user?.sub || ip}:${path}`;

  const kv = c.env.RATE_LIMIT_KV;
  if (!kv) {
    // No KV binding, skip rate limiting
    await next();
    return;
  }

  const now = Date.now();
  const windowStart = now - config.windowMs;

  try {
    // Get current count
    const current = await kv.get(key, { type: 'json' }) as { count: number; windowStart: number } | null;

    let count = 1;
    let currentWindowStart = now;

    if (current && current.windowStart > windowStart) {
      count = current.count + 1;
      currentWindowStart = current.windowStart;
    }

    // Check limit
    if (count > config.maxRequests) {
      const retryAfter = Math.ceil((currentWindowStart + config.windowMs - now) / 1000);
      throw new HTTPException(429, {
        message: 'Rate limit exceeded',
        res: new Response(JSON.stringify({ error: 'Rate limit exceeded', retryAfter }), {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': retryAfter.toString(),
            'X-RateLimit-Limit': config.maxRequests.toString(),
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': Math.ceil((currentWindowStart + config.windowMs) / 1000).toString(),
          },
        }),
      });
    }

    // Store updated count
    await kv.put(key, JSON.stringify({ count, windowStart: currentWindowStart }), {
      expirationTtl: Math.ceil(config.windowMs / 1000) + 60,
    });

    // Add rate limit headers
    c.header('X-RateLimit-Limit', config.maxRequests.toString());
    c.header('X-RateLimit-Remaining', (config.maxRequests - count).toString());
    c.header('X-RateLimit-Reset', Math.ceil((currentWindowStart + config.windowMs) / 1000).toString());

    await next();
  } catch (err) {
    if (err instanceof HTTPException) throw err;
    // On KV error, allow request (fail open)
    await next();
  }
});

function matchPath(requestPath: string, pattern: string): boolean {
  if (pattern === 'default') return true;

  // Convert pattern to regex
  const regexPattern = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&') // Escape special chars
    .replace(/:([^/]+)/g, '([^/]+)'); // Replace :param with capture group

  return new RegExp(`^${regexPattern}$`).test(requestPath);
}