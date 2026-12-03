// Audit Log Routes
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, desc, gte, lte, sql } from 'drizzle-orm';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const auditRoutes = new Hono<{ Bindings: CloudflareBindings }>();

const auditQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
  userId: z.string().uuid().optional(),
  hostId: z.string().uuid().optional(),
  serverId: z.string().uuid().optional(),
  action: z.string().optional(),
  result: z.enum(['success', 'failure', 'denied']).optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
});

// List audit logs
auditRoutes.get('/', zValidator('query', auditQuerySchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'audit:read');

  const query = c.req.valid('query');
  const db = getDb(c.env);

  const conditions = [];

  if (query.userId) conditions.push(eq(schema.auditLogs.userId, query.userId));
  if (query.hostId) conditions.push(eq(schema.auditLogs.hostId, query.hostId));
  if (query.serverId) conditions.push(eq(schema.auditLogs.serverId, query.serverId));
  if (query.action) conditions.push(eq(schema.auditLogs.action, query.action));
  if (query.result) conditions.push(eq(schema.auditLogs.result, query.result));
  if (query.startDate) conditions.push(gte(schema.auditLogs.timestamp, new Date(query.startDate)));
  if (query.endDate) conditions.push(lte(schema.auditLogs.timestamp, new Date(query.endDate)));

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [logs, [{ count }]] = await Promise.all([
    db.query.auditLogs.findMany({
      where,
      limit: query.pageSize,
      offset: (query.page - 1) * query.pageSize,
      orderBy: desc(schema.auditLogs.timestamp),
      with: {
        user: { columns: { id: true, email: true } },
        host: { columns: { id: true, name: true } },
        server: { columns: { id: true, name: true } },
      },
    }),
    db.select({ count: sql`count(*)` }).from(schema.auditLogs).where(where),
  ]);

  return c.json({
    data: logs,
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      total: Number(count),
      totalPages: Math.ceil(Number(count) / query.pageSize),
    },
  });
});

// Get single audit log
auditRoutes.get('/:logId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'audit:read');

  const logId = parseInt(c.req.param('logId'));
  const db = getDb(c.env);

  const log = await db.query.auditLogs.findFirst({
    where: eq(schema.auditLogs.id, logId),
    with: {
      user: { columns: { id: true, email: true } },
      host: { columns: { id: true, name: true } },
      server: { columns: { id: true, name: true } },
    },
  });

  if (!log) {
    throw new HTTPException(404, { message: 'Audit log not found' });
  }

  return c.json({ log });
});

// Export audit logs as CSV
auditRoutes.get('/export/csv', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'audit:read');

  const serverId = c.req.query('serverId');
  const startDate = c.req.query('startDate');
  const endDate = c.req.query('endDate');
  const limit = Math.min(10000, Math.max(1, parseInt(c.req.query('limit') || '1000')));
  const db = getDb(c.env);

  const conditions = [];
  if (serverId) conditions.push(eq(schema.auditLogs.serverId, serverId));
  if (startDate) conditions.push(gte(schema.auditLogs.timestamp, new Date(startDate)));
  if (endDate) conditions.push(lte(schema.auditLogs.timestamp, new Date(endDate)));

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const logs = await db.query.auditLogs.findMany({
    where,
    limit,
    orderBy: desc(schema.auditLogs.timestamp),
    with: {
      user: { columns: { email: true } },
      host: { columns: { name: true } },
      server: { columns: { name: true } },
    },
  });

  // Generate CSV
  const headers = ['Timestamp', 'User', 'Host', 'Server', 'Action', 'Result', 'IP', 'Payload'];
  const rows = logs.map(log => [
    log.timestamp.toISOString(),
    log.user?.email || 'system',
    log.host?.name || '',
    log.server?.name || '',
    log.action,
    log.result,
    log.ip || '',
    JSON.stringify(log.payload || {}),
  ]);

  const csv = [headers.join(','), ...rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','))].join('\n');

  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv',
      'Content-Disposition': `attachment; filename="audit-logs-${new Date().toISOString().split('T')[0]}.csv"`,
    },
  });
});

export { auditRoutes };