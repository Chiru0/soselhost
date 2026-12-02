// Health Check Routes
import { Hono } from 'hono';
import { getDb, schema } from '../db/index.js';
import { eq } from 'drizzle-orm';
import type { CloudflareBindings } from '../types/env.js';

const healthRoutes = new Hono<{ Bindings: CloudflareBindings }>();

// Basic health check
healthRoutes.get('/', async (c) => {
  return c.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    version: '0.1.0',
    environment: c.env.ENVIRONMENT,
  });
});

// Detailed health check
healthRoutes.get('/detail', async (c) => {
  const checks: Record<string, { status: 'pass' | 'fail' | 'warn'; message?: string }> = {};

  // Database check
  try {
    const db = getDb(c.env);
    await db.select({ test: sql`1` }).from(schema.users).limit(1);
    checks.database = { status: 'pass', message: 'Connected' };
  } catch (e) {
    checks.database = { status: 'fail', message: e instanceof Error ? e.message : 'Unknown error' };
  }

  // KV check
  try {
    await c.env.SESSIONS_KV.put('health-check', 'ok', { expirationTtl: 10 });
    const val = await c.env.SESSIONS_KV.get('health-check');
    await c.env.SESSIONS_KV.delete('health-check');
    checks.kv = val === 'ok' ? { status: 'pass' } : { status: 'fail', message: 'KV read/write mismatch' };
  } catch (e) {
    checks.kv = { status: 'fail', message: e instanceof Error ? e.message : 'Unknown error' };
  }

  // R2 check
  try {
    const objects = await c.env.BACKUPS_BUCKET.list({ limit: 1 });
    checks.r2 = { status: 'pass', message: `${objects.objects.length} objects accessible` };
  } catch (e) {
    checks.r2 = { status: 'fail', message: e instanceof Error ? e.message : 'Unknown error' };
  }

  // Overall status
  const hasFail = Object.values(checks).some(c => c.status === 'fail');
  const hasWarn = Object.values(checks).some(c => c.status === 'warn');

  return c.json({
    status: hasFail ? 'unhealthy' : hasWarn ? 'degraded' : 'healthy',
    timestamp: new Date().toISOString(),
    version: '0.1.0',
    environment: c.env.ENVIRONMENT,
    checks,
  }, hasFail ? 503 : 200);
});

// Readiness check (for Kubernetes/load balancers)
healthRoutes.get('/ready', async (c) => {
  try {
    const db = getDb(c.env);
    await db.select({ test: sql`1` }).from(schema.users).limit(1);
    return c.json({ ready: true }, 200);
  } catch {
    return c.json({ ready: false }, 503);
  }
});

// Liveness check
healthRoutes.get('/live', (c) => {
  return c.json({ alive: true }, 200);
});

export { healthRoutes };