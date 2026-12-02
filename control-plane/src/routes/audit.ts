// Audit Log Routes
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, desc, sql, gte, lte } from 'drizzle-orm';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const auditRoutes = new Hono<{ Bindings: CloudflareBindings }>();

// List audit logs (admin only)
auditRoutes.get('/', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'audit:read');

  const page = Math.max(1, parseInt(c.req.query('page') || '1'));
  const pageSize = Math.min(500, Math.max(1, parseInt(c.req.query('pageSize') || '50')));
  const userId = c.req.query('userId');
  const hostId = c.req.query('hostId');
  const serverId = c.req.query('serverId');
  const action = c.req.query('action');
  const result = c.req.query('result');
  const startDate = c.req.query('startDate');
  const endDate = c.req.query('endDate');

  const db = getDb(c.env);

  let where = undefined;

  if (userId) where = where ? and(where, eq(schema.auditLogs.userId, userId)) : eq(schema.auditLogs.userId, userId);
  if (hostId) where = where ? and(where, eq(schema.auditLogs.hostId, hostId)) : eq(schema.auditLogs.hostId, hostId);
  if (serverId) where = where ? and(where, eq(schema.auditLogs.serverId, serverId)) : eq(schema.auditLogs.serverId, serverId);
  if (action) where = where ? and(where, eq(schema.auditLogs.action, action)) : eq(schema.auditLogs.action, action);
  if (result) where = where ? and(where, eq(schema.auditLogs.result, result)) : eq(schema.auditLogs.result, result);
  if (startDate) where = where ? and(where, gte(schema.auditLogs.timestamp, new Date(startDate))) : gte(schema.auditLogs.timestamp, new Date(startDate));
  if (endDate) where = where ? and(where, lte(schema.auditLogs.timestamp, new Date(endDate))) : lte(schema.auditLogs.timestamp, new Date(endDate));

  const [logs, [{ count }]] = await Promise.all([
    db.query.auditLogs.findMany({
      where,
      limit: pageSize,
      offset: (page - 1) * pageSize,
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
    pagination: { page, pageSize, total: Number(count), totalPages: Math.ceil(Number(count) / pageSize) },
  });
});

// Get audit log details
auditRoutes.get('/:logId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'audit:read');

  const logId = parseInt(c.req.param('logId'));
  if (isNaN(logId)) {
    throw new HTTPException(400, { message: 'Invalid log ID' });
  }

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

// Export audit logs (CSV)
auditRoutes.get('/export/csv', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'audit:read');

  const serverId = c.req.query('serverId');
  const startDate = c.req.query('startDate');
  const endDate = c.req.query('endDate');
  const limit = Math.min(10000, Math.max(1, parseInt(c.req.query('limit') || '1000')));

  const db = getDb(c.env);

  let where = undefined;
  if (serverId) where = eq(schema.auditLogs.serverId, serverId);
  if (startDate) where = where ? and(where, gte(schema.auditLogs.timestamp, new Date(startDate))) : gte(schema.auditLogs.timestamp, new Date(startDate));
  if (endDate) where = where ? and(where, lte(schema.auditLogs.timestamp, new Date(endDate))) : lte(schema.auditLogs.timestamp, new Date(endDate));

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
  const headers = ['ID', 'Timestamp', 'User', 'Host', 'Server', 'Action', 'Result', 'IP'];
  const rows = logs.map(l => [
    l.id,
    l.timestamp.toISOString(),
    l.user?.email || 'system',
    l.host?.name || '-',
    l.server?.name || '-',
    l.action,
    l.result,
    l.ip || '-',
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