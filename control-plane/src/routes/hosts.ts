// Host Routes
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, desc, sql } from 'drizzle-orm';
import { randomUUID, createHash } from 'crypto';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const hostRoutes = new Hono<{ Bindings: CloudflareBindings }>();

const registerHostSchema = z.object({
  name: z.string().min(1).max(100),
  os: z.enum(['windows', 'linux']),
  arch: z.enum(['amd64', 'arm64']),
  cpuCores: z.number().int().positive().max(256),
  ramGb: z.number().int().positive().max(1024),
  diskGb: z.number().int().positive().max(100000),
});

const updateHostSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  status: z.enum(['offline', 'online', 'maintenance', 'degraded']).optional(),
});

// List hosts
hostRoutes.get('/', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'hosts:read');

  const page = Math.max(1, parseInt(c.req.query('page') || '1'));
  const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query('pageSize') || '20')));
  const status = c.req.query('status');
  const ownerOnly = c.req.query('ownerOnly') === 'true';

  const db = getDb(c.env);

  let where = ownerOnly ? eq(schema.hosts.ownerId, user.sub) : undefined;
  if (status) {
    where = where ? and(where, eq(schema.hosts.status, status)) : eq(schema.hosts.status, status);
  }

  const [hosts, [{ count }]] = await Promise.all([
    db.query.hosts.findMany({
      where,
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: desc(schema.hosts.createdAt),
      with: {
        owner: { columns: { id: true, email: true } },
      },
    }),
    db.select({ count: sql`count(*)` }).from(schema.hosts).where(where),
  ]);

  return c.json({
    data: hosts,
    pagination: {
      page,
      pageSize,
      total: Number(count),
      totalPages: Math.ceil(Number(count) / pageSize),
    },
  });
});

// Get host details
hostRoutes.get('/:hostId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'hosts:read');

  const hostId = c.req.param('hostId');
  const db = getDb(c.env);

  const host = await db.query.hosts.findFirst({
    where: eq(schema.hosts.id, hostId),
    with: {
      owner: { columns: { id: true, email: true } },
      servers: { columns: { id: true, name: true, status: true } },
    },
  });

  if (!host) {
    throw new HTTPException(404, { message: 'Host not found' });
  }

  if (user.role !== 'admin' && host.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  return c.json({ host });
});

// Register host (generate agent token and config)
hostRoutes.post('/', zValidator('json', registerHostSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'hosts:write');

  const input = c.req.valid('json');
  const db = getDb(c.env);

  // Generate agent token
  const agentToken = randomUUID();
  const agentTokenHash = createHash('sha256').update(agentToken).digest('hex');

  const [host] = await db.insert(schema.hosts).values({
    ownerId: user.sub,
    name: input.name,
    os: input.os,
    arch: input.arch,
    cpuCores: input.cpuCores,
    ramGb: input.ramGb,
    diskGb: input.diskGb,
    agentTokenHash,
    status: 'offline',
  }).returning();

  // Generate agent config
  const controlPlaneUrl = c.env.CONTROL_PLANE_WS_URL || 'wss://api.soselhost.com';
  const serverWorkdir = input.os === 'windows' ? 'C:\\SOSELHOST\\server' : '/opt/soselhost/server';

  const config = {
    controlPlaneUrl,
    hostId: host.id,
    agentToken,
    serverWorkdir,
    heartbeatIntervalSec: 10,
    leaseRenewalIntervalSec: 10,
    logLevel: 'info' as const,
  };

  return c.json({
    host,
    agentToken, // Only returned once!
    config,
  }, 201);
});

// Update host
hostRoutes.patch('/:hostId', zValidator('json', updateHostSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'hosts:write');

  const hostId = c.req.param('hostId');
  const input = c.req.valid('json');
  const db = getDb(c.env);

  const host = await db.query.hosts.findFirst({
    where: eq(schema.hosts.id, hostId),
  });

  if (!host) {
    throw new HTTPException(404, { message: 'Host not found' });
  }

  if (user.role !== 'admin' && host.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  const [updated] = await db.update(schema.hosts)
    .set({ ...input, updatedAt: new Date() })
    .where(eq(schema.hosts.id, hostId))
    .returning();

  return c.json({ host: updated });
});

// Delete host
hostRoutes.delete('/:hostId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'hosts:delete');

  const hostId = c.req.param('hostId');
  const db = getDb(c.env);

  const host = await db.query.hosts.findFirst({
    where: eq(schema.hosts.id, hostId),
  });

  if (!host) {
    throw new HTTPException(404, { message: 'Host not found' });
  }

  if (user.role !== 'admin' && host.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  // Check if host has running servers
  const runningServers = await db.query.servers.findFirst({
    where: and(
      eq(schema.servers.currentHostId, hostId),
      eq(schema.servers.status, 'running')
    ),
  });

  if (runningServers) {
    throw new HTTPException(409, { message: 'Host has running servers. Stop them first.' });
  }

  await db.delete(schema.hosts).where(eq(schema.hosts.id, hostId));

  return c.json({ success: true });
});

// Get host resources (time-series)
hostRoutes.get('/:hostId/resources', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'hosts:read');

  const hostId = c.req.param('hostId');
  const hours = Math.min(168, Math.max(1, parseInt(c.req.query('hours') || '24'))); // Max 1 week
  const db = getDb(c.env);

  const host = await db.query.hosts.findFirst({
    where: eq(schema.hosts.id, hostId),
    columns: { id: true, ownerId: true },
  });

  if (!host) {
    throw new HTTPException(404, { message: 'Host not found' });
  }

  if (user.role !== 'admin' && host.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  const since = new Date(Date.now() - hours * 60 * 60 * 1000);

  const resources = await db.query.hostResources.findMany({
    where: and(
      eq(schema.hostResources.hostId, hostId),
      gt(schema.hostResources.recordedAt, since)
    ),
    orderBy: desc(schema.hostResources.recordedAt),
    limit: 1000,
  });

  return c.json({ resources });
});

// Heartbeat endpoint (called by agent via WebSocket, but also available via REST for debugging)
hostRoutes.post('/:hostId/heartbeat', async (c) => {
  const hostId = c.req.param('hostId');
  const db = getDb(c.env);

  const host = await db.query.hosts.findFirst({
    where: eq(schema.hosts.id, hostId),
  });

  if (!host) {
    throw new HTTPException(404, { message: 'Host not found' });
  }

  const body = await c.req.json() as {
    resources?: { cpuPercent: number; ramPercent: number; diskPercent: number; netRxBytes: number; netTxBytes: number };
    servers?: Array<{ serverId: string; status: string; pid: number | null; playersOnline: number; tps: number; memoryUsedMb: number; uptimeSec: number }>;
  };

  // Update host status and last heartbeat
  await db.update(schema.hosts)
    .set({ status: 'online', lastHeartbeatAt: new Date() })
    .where(eq(schema.hosts.id, hostId));

  // Store resources
  if (body.resources) {
    await db.insert(schema.hostResources).values({
      hostId,
      cpuPercent: Math.round(body.resources.cpuPercent * 100), // Store as hundredths
      ramPercent: Math.round(body.resources.ramPercent * 100),
      diskPercent: Math.round(body.resources.diskPercent * 100),
      netRxBytes: body.resources.netRxBytes,
      netTxBytes: body.resources.netTxBytes,
    });
  }

  // Update server statuses
  if (body.servers) {
    for (const s of body.servers) {
      await db.update(schema.servers)
        .set({
          status: s.status as any,
          // In production, update more fields
        })
        .where(and(
          eq(schema.servers.id, s.serverId),
          eq(schema.servers.currentHostId, hostId)
        ));
    }
  }

  // Return lease status for active servers
  const leases = await db.query.leases.findMany({
    where: and(
      eq(schema.leases.hostId, hostId),
      eq(schema.leases.status, 'active')
    ),
  });

  const leaseStatus: Record<string, string> = {};
  for (const lease of leases) {
    leaseStatus[lease.serverId] = lease.status;
  }

  return c.json({ leaseStatus });
});

export { hostRoutes };