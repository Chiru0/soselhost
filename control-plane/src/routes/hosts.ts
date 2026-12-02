// Host Routes
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, desc, lt, sql } from 'drizzle-orm';
import { randomBytes, createHash } from 'crypto';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const hostRoutes = new Hono<{ Bindings: CloudflareBindings }>();

// Validation schemas
const registerHostSchema = z.object({
  name: z.string().min(1).max(100),
  os: z.enum(['windows', 'linux']),
  arch: z.enum(['amd64', 'arm64']),
  cpuCores: z.number().int().positive().max(128),
  ramGb: z.number().int().positive().max(1024),
  diskGb: z.number().int().positive().max(10000),
});

const updateHostSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  status: z.enum(['offline', 'online', 'maintenance', 'degraded']).optional(),
});

// List hosts (with pagination)
hostRoutes.get('/', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'hosts:read');

  const page = Math.max(1, parseInt(c.req.query('page') || '1'));
  const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query('pageSize') || '20')));
  const status = c.req.query('status');
  const ownerOnly = c.req.query('ownerOnly') === 'true';

  const db = getDb(c.env);

  const where = ownerOnly ? eq(schema.hosts.ownerId, user.sub) : undefined;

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
      resources: { limit: 60, orderBy: desc(schema.hostResources.recordedAt) },
    },
  });

  if (!host) {
    throw new HTTPException(404, { message: 'Host not found' });
  }

  // Check ownership (unless admin)
  if (user.role !== 'admin' && host.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized to view this host' });
  }

  return c.json({ host });
});

// Register new host
hostRoutes.post('/', zValidator('json', registerHostSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'hosts:write');

  const input = c.req.valid('json');
  const db = getDb(c.env);

  // Generate agent token
  const agentToken = randomBytes(32).toString('hex');
  const agentTokenHash = createHash('sha256').update(agentToken).digest('hex');

  // Determine workdir based on OS
  const serverWorkdir = input.os === 'windows' ? 'C:\\SOSELHOST\\server' : '/opt/soselhost/server';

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
  const config = {
    controlPlaneUrl: c.env.CONTROL_PLANE_URL.replace('https://', 'wss://'),
    hostId: host.id,
    agentToken,
    serverWorkdir,
    heartbeatIntervalSec: parseInt(c.env.HEARTBEAT_INTERVAL_SECONDS || '10'),
    leaseRenewalIntervalSec: parseInt(c.env.HEARTBEAT_INTERVAL_SECONDS || '10'),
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
    throw new HTTPException(403, { message: 'Not authorized to update this host' });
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
    throw new HTTPException(403, { message: 'Not authorized to delete this host' });
  }

  // Check if host is running any servers
  const activeServer = await db.query.servers.findFirst({
    where: and(
      eq(schema.servers.currentHostId, hostId),
      eq(schema.servers.status, 'running')
    ),
  });

  if (activeServer) {
    throw new HTTPException(409, { message: 'Host is running a server. Stop or migrate first.' });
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

// Heartbeat endpoint (called by Agent via HTTP as fallback)
hostRoutes.post('/:hostId/heartbeat', async (c) => {
  // This is authenticated via agent token in header
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    throw new HTTPException(401, { message: 'Missing agent token' });
  }

  const hostId = c.req.param('hostId');
  const token = authHeader.slice(7);
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const db = getDb(c.env);

  const host = await db.query.hosts.findFirst({
    where: and(
      eq(schema.hosts.id, hostId),
      eq(schema.hosts.agentTokenHash, tokenHash)
    ),
  });

  if (!host) {
    throw new HTTPException(401, { message: 'Invalid agent token' });
  }

  const body = await c.req.json();
  const { cpuPercent, ramPercent, diskPercent, netRxBytes, netTxBytes, servers } = body;

  // Update host status and last heartbeat
  await db.update(schema.hosts)
    .set({ status: 'online', lastHeartbeatAt: new Date() })
    .where(eq(schema.hosts.id, hostId));

  // Store resources
  await db.insert(schema.hostResources).values({
    hostId,
    cpuPercent: Math.round(cpuPercent * 100),
    ramPercent: Math.round(ramPercent * 100),
    diskPercent: Math.round(diskPercent * 100),
    netRxBytes: BigInt(netRxBytes),
    netTxBytes: BigInt(netTxBytes),
  });

  // Update server statuses if provided
  if (servers && Array.isArray(servers)) {
    for (const s of servers) {
      await db.update(schema.servers)
        .set({
          status: s.status,
          // Could store more metrics here
        })
        .where(and(
          eq(schema.servers.id, s.serverId),
          eq(schema.servers.currentHostId, hostId)
        ));
    }
  }

  // Return lease status for each server
  const leases = await db.query.leases.findMany({
    where: eq(schema.leases.hostId, hostId),
  });

  return c.json({
    leaseStatus: Object.fromEntries(
      leases.map(l => [l.serverId, l.status])
    ),
  });
});

export { hostRoutes };