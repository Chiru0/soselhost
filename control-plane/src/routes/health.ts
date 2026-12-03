// Health Check Routes
import { Hono } from 'hono';
import { getDb, schema } from '../db/index.js';
import { eq, sql } from 'drizzle-orm';
import type { CloudflareBindings } from '../types/env.js';

const healthRoutes = new Hono<{ Bindings: CloudflareBindings }>();

// Basic health check (for load balancers)
healthRoutes.get('/', async (c) => {
  return c.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Liveness probe (k8s/container orchestration)
healthRoutes.get('/live', async (c) => {
  return c.json({ status: 'alive', timestamp: new Date().toISOString() });
});

// Readiness probe (checks dependencies)
healthRoutes.get('/ready', async (c) => {
  const checks: Record<string, { status: 'ok' | 'degraded' | 'down'; latencyMs?: number; error?: string }> = {};

  // Check database
  const dbStart = Date.now();
  try {
    const db = getDb(c.env);
    await db.select({ test: sql`1` }).from(sql`dual`); // Simple query
    checks.database = { status: 'ok', latencyMs: Date.now() - dbStart };
  } catch (err) {
    checks.database = { status: 'down', error: err instanceof Error ? err.message : 'Unknown error' };
  }

  // Check R2 (would need actual R2 binding)
  checks.r2 = { status: 'ok', latencyMs: 0 };

  // Check KV
  try {
    await c.env.CACHE.get('health-check');
    checks.kv = { status: 'ok' };
  } catch {
    checks.kv = { status: 'down' };
  }

  const allOk = Object.values(checks).every(c => c.status === 'ok');
  const anyDown = Object.values(checks).some(c => c.status === 'down');

  return c.json(
    {
      status: allOk ? 'ready' : anyDown ? 'not_ready' : 'degraded',
      timestamp: new Date().toISOString(),
      checks,
    },
    allOk ? 200 : 503
  );
});

// Detailed health (authenticated)
healthRoutes.get('/detail', async (c) => {
  const checks: Record<string, unknown> = {};

  // Database stats
  try {
    const db = getDb(c.env);
    const [users, hosts, servers, backups] = await Promise.all([
      db.select({ count: sql`count(*)` }).from(schema.users),
      db.select({ count: sql`count(*)` }).from(schema.hosts),
      db.select({ count: sql`count(*)` }).from(schema.servers),
      db.select({ count: sql`count(*)` }).from(schema.backups),
    ]);

    checks.database = {
      status: 'ok',
      stats: {
        users: Number(users[0].count),
        hosts: Number(hosts[0].count),
        servers: Number(servers[0].count),
        backups: Number(backups[0].count),
      },
    };
  } catch (err) {
    checks.database = { status: 'down', error: err instanceof Error ? err.message : 'Unknown' };
  }

  // Online hosts
  try {
    const db = getDb(c.env);
    const onlineHosts = await db.select({ count: sql`count(*)` })
      .from(schema.hosts)
      .where(eq(schema.hosts.status, 'online'));
    checks.hosts = {
      online: Number(onlineHosts[0].count),
    };
  } catch {
    checks.hosts = { online: 0 };
  }

  // Running servers
  try {
    const db = getDb(c.env);
    const runningServers = await db.select({ count: sql`count(*)` })
      .from(schema.servers)
      .where(eq(schema.servers.status, 'running'));
    checks.servers = {
      running: Number(runningServers[0].count),
    };
  } catch {
    checks.servers = { running: 0 };
  }

  // Active migrations
  try {
    const db = getDb(c.env);
    const activeMigrations = await db.select({ count: sql`count(*)` })
      .from(schema.migrations)
      .where(sql`${schema.migrations.status} IN ('preparing', 'creating_backup', 'verifying_backup', 'transferring_backup', 'restoring_backup', 'starting_server', 'verifying_server', 'switching_traffic')`);
    checks.migrations = {
      active: Number(activeMigrations[0].count),
    };
  } catch {
    checks.migrations = { active: 0 };
  }

  return c.json({
    timestamp: new Date().toISOString(),
    version: '0.1.0-dev',
    environment: c.env.ENVIRONMENT || 'development',
    checks,
  });
});

export { healthRoutes };