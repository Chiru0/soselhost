// Server Routes
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, desc, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const serverRoutes = new Hono<{ Bindings: CloudflareBindings }>();

// Validation schemas
const createServerSchema = z.object({
  name: z.string().min(1).max(100),
  minecraftVersion: z.string().regex(/^\d+\.\d+(\.\d+)?$/),
  serverType: z.enum(['paper', 'purpur', 'vanilla']).default('paper'),
  javaVersion: z.string().default('21'),
  jvmArgs: z.string().default('-Xms2G -Xmx4G -XX:+UseG1GC'),
  serverProperties: z.record(z.string()).optional(),
});

const updateServerSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  minecraftVersion: z.string().regex(/^\d+\.\d+(\.\d+)?$/).optional(),
  serverType: z.enum(['paper', 'purpur', 'vanilla']).optional(),
  javaVersion: z.string().optional(),
  jvmArgs: z.string().optional(),
  serverProperties: z.record(z.string()).optional(),
});

const serverActionSchema = z.object({
  action: z.enum(['start', 'stop', 'restart', 'kill']),
  force: z.boolean().optional(),
});

const consoleCommandSchema = z.object({
  command: z.string().min(1).max(500),
});

// List servers
serverRoutes.get('/', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:read');

  const page = Math.max(1, parseInt(c.req.query('page') || '1'));
  const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query('pageSize') || '20')));
  const status = c.req.query('status');
  const ownerOnly = c.req.query('ownerOnly') === 'true';

  const db = getDb(c.env);

  let where = ownerOnly ? eq(schema.servers.ownerId, user.sub) : undefined;
  if (status) {
    where = where ? and(where, eq(schema.servers.status, status)) : eq(schema.servers.status, status);
  }

  const [servers, [{ count }]] = await Promise.all([
    db.query.servers.findMany({
      where,
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: desc(schema.servers.createdAt),
      with: {
        currentHost: { columns: { id: true, name: true, status: true } },
        owner: { columns: { id: true, email: true } },
      },
    }),
    db.select({ count: sql`count(*)` }).from(schema.servers).where(where),
  ]);

  return c.json({
    data: servers,
    pagination: {
      page,
      pageSize,
      total: Number(count),
      totalPages: Math.ceil(Number(count) / pageSize),
    },
  });
});

// Get server details
serverRoutes.get('/:serverId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:read');

  const serverId = c.req.param('serverId');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
    with: {
      currentHost: { columns: { id: true, name: true, os: true, status: true, cpuCores: true, ramGb: true } },
      owner: { columns: { id: true, email: true } },
      plugins: { with: { plugin: true } },
      lease: true,
    },
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  return c.json({ server });
});

// Create server
serverRoutes.post('/', zValidator('json', createServerSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:write');

  const input = c.req.valid('json');
  const db = getDb(c.env);

  // Determine server JAR URL based on type and version
  let serverJarUrl: string | null = null;
  if (input.serverType !== 'vanilla') {
    // In production, fetch from PaperMC/Purpur API
    serverJarUrl = `https://api.papermc.io/v2/projects/${input.serverType}/versions/${input.minecraftVersion}/builds/latest/downloads/${input.serverType}-${input.minecraftVersion}.jar`;
  }

  const [server] = await db.insert(schema.servers).values({
    name: input.name,
    ownerId: user.sub,
    minecraftVersion: input.minecraftVersion,
    serverType: input.serverType,
    serverJarUrl,
    javaVersion: input.javaVersion,
    jvmArgs: input.jvmArgs,
    serverProperties: input.serverProperties || {},
    status: 'stopped',
  }).returning();

  return c.json({ server }, 201);
});

// Update server
serverRoutes.patch('/:serverId', zValidator('json', updateServerSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:write');

  const serverId = c.req.param('serverId');
  const input = c.req.valid('json');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  if (user.role !== 'admin' && server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized to update this server' });
  }

  // Don't allow certain changes while running
  if (server.status === 'running' && (input.minecraftVersion || input.serverType)) {
    throw new HTTPException(409, { message: 'Cannot change version/type while server is running' });
  }

  const [updated] = await db.update(schema.servers)
    .set({ ...input, updatedAt: new Date() })
    .where(eq(schema.servers.id, serverId))
    .returning();

  return c.json({ server: updated });
});

// Delete server
serverRoutes.delete('/:serverId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:delete');

  const serverId = c.req.param('serverId');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  if (user.role !== 'admin' && server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized to delete this server' });
  }

  if (server.status === 'running') {
    throw new HTTPException(409, { message: 'Server is running. Stop it first.' });
  }

  await db.delete(schema.servers).where(eq(schema.servers.id, serverId));

  return c.json({ success: true });
});

// Server actions (start, stop, restart, kill)
serverRoutes.post('/:serverId/action', zValidator('json', serverActionSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:write');

  const serverId = c.req.param('serverId');
  const { action, force } = c.req.valid('json');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
    with: { currentHost: true },
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  if (user.role !== 'admin' && server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized to control this server' });
  }

  // Validate action
  const validTransitions: Record<string, string[]> = {
    start: ['stopped', 'error'],
    stop: ['running', 'starting'],
    restart: ['running'],
    kill: ['running', 'starting', 'stopping'],
  };

  if (!validTransitions[action]?.includes(server.status)) {
    throw new HTTPException(409, { message: `Cannot ${action} server in ${server.status} state` });
  }

  // For start action, need an available host
  if (action === 'start') {
    // Find available host (prefer current host if online, else any online host with capacity)
    let host = server.currentHost;
    if (!host || host.status !== 'online') {
      const availableHost = await db.query.hosts.findFirst({
        where: and(
          eq(schema.hosts.status, 'online'),
          // TODO: Add resource capacity check
        ),
        orderBy: desc(schema.hosts.lastHeartbeatAt),
      });
      if (!availableHost) {
        throw new HTTPException(503, { message: 'No available hosts' });
      }
      host = availableHost;
    }

    // Grant lease
    const leaseToken = randomUUID();
    const leaseTtl = parseInt(c.env.LEASE_TTL_SECONDS || '30');
    const expiresAt = new Date(Date.now() + leaseTtl * 1000);

    await db.insert(schema.leases).values({
      serverId,
      hostId: host.id,
      token: leaseToken,
      status: 'active',
      expiresAt,
    });

    await db.update(schema.servers)
      .set({
        status: 'starting',
        currentHostId: host.id,
        leaseToken,
        leaseExpiresAt: expiresAt,
      })
      .where(eq(schema.servers.id, serverId));

    // Send start command to agent via Durable Object
    const id = c.env.AGENT_SESSION.idFromName(host.id);
    const stub = c.env.AGENT_SESSION.get(id);
    await stub.fetch('https://internal/agent/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Id': host.id },
      body: JSON.stringify({
        type: 'command',
        messageId: randomUUID(),
        timestamp: new Date().toISOString(),
        payload: {
          commandId: randomUUID(),
          action: 'start_server',
          serverId,
          leaseToken,
          payload: {
            minecraftVersion: server.minecraftVersion,
            serverType: server.serverType,
            serverJarUrl: server.serverJarUrl,
            javaVersion: server.javaVersion,
            jvmArgs: server.jvmArgs,
            serverProperties: server.serverProperties,
          },
        },
      }),
    });

    // Create tunnel if Playit configured
    if (c.env.PLAYIT_API_KEY) {
      // TODO: Call Playit API to create/update tunnel pointing to this host
    }
  } else if (action === 'stop' || action === 'restart' || action === 'kill') {
    if (!server.currentHostId || !server.leaseToken) {
      throw new HTTPException(409, { message: 'Server not running on any host' });
    }

    const newStatus = action === 'restart' ? 'starting' : 'stopping';
    await db.update(schema.servers)
      .set({ status: newStatus })
      .where(eq(schema.servers.id, serverId));

    // Send command to agent
    const id = c.env.AGENT_SESSION.idFromName(server.currentHostId);
    const stub = c.env.AGENT_SESSION.get(id);
    await stub.fetch('https://internal/agent/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Id': server.currentHostId },
      body: JSON.stringify({
        type: 'command',
        messageId: randomUUID(),
        timestamp: new Date().toISOString(),
        payload: {
          commandId: randomUUID(),
          action: action === 'kill' ? 'kill_server' : 'stop_server',
          serverId,
          leaseToken: server.leaseToken,
          payload: { force: force ?? false },
        },
      }),
    });
  }

  return c.json({ success: true, action });
});

// Send console command
serverRoutes.post('/:serverId/console', zValidator('json', consoleCommandSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:console');

  const serverId = c.req.param('serverId');
  const { command } = c.req.valid('json');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  if (server.status !== 'running') {
    throw new HTTPException(409, { message: 'Server is not running' });
  }

  if (!server.currentHostId || !server.leaseToken) {
    throw new HTTPException(409, { message: 'Server has no active lease' });
  }

  // Send command to agent
  const id = c.env.AGENT_SESSION.idFromName(server.currentHostId);
  const stub = c.env.AGENT_SESSION.get(id);
  const commandId = randomUUID();
  const response = await stub.fetch('https://internal/agent/command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Host-Id': server.currentHostId },
    body: JSON.stringify({
      type: 'command',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        commandId,
        action: 'console_command',
        serverId,
        leaseToken: server.leaseToken,
        payload: { command },
      },
    }),
  });

  const result = await response.json() as { output: string; exitCode: number | null };
  return c.json({ output: result.output, exitCode: result.exitCode });
});

// Get server properties (for editing)
serverRoutes.get('/:serverId/properties', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:read');

  const serverId = c.req.param('serverId');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
    columns: { serverProperties: true },
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  return c.json({ properties: server.serverProperties });
});

// Update server properties
serverRoutes.patch('/:serverId/properties', zValidator('json', z.record(z.string())), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:write');

  const serverId = c.req.param('serverId');
  const properties = c.req.valid('json');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  if (user.role !== 'admin' && server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  const [updated] = await db.update(schema.servers)
    .set({ serverProperties: properties, updatedAt: new Date() })
    .where(eq(schema.servers.id, serverId))
    .returning({ serverProperties: schema.servers.serverProperties });

  // If running, send reload command
  if (server.status === 'running' && server.currentHostId && server.leaseToken) {
    const id = c.env.AGENT_SESSION.idFromName(server.currentHostId);
    const stub = c.env.AGENT_SESSION.get(id);
    await stub.fetch('https://internal/agent/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Id': server.currentHostId },
      body: JSON.stringify({
        type: 'command',
        messageId: randomUUID(),
        timestamp: new Date().toISOString(),
        payload: {
          commandId: randomUUID(),
          action: 'update_server_properties',
          serverId,
          leaseToken: server.leaseToken,
          payload: { properties },
        },
      }),
    });
  }

  return c.json({ properties: updated.serverProperties });
});

export { serverRoutes };