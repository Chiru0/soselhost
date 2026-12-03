// Tunnel Routes (Playit.gg integration)
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const tunnelRoutes = new Hono<{ Bindings: CloudflareBindings }>();

const createTunnelSchema = z.object({
  serverId: z.string().uuid(),
  hostId: z.string().uuid(),
  port: z.number().int().positive().max(65535).default(25565),
});

// Get tunnel for server
tunnelRoutes.get('/server/:serverId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:read');

  const serverId = c.req.param('serverId');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
    columns: { id: true, ownerId: true, playitTunnelId: true, playitAddress: true },
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  if (user.role !== 'admin' && server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  return c.json({
    tunnelId: server.playitTunnelId,
    address: server.playitAddress,
    status: server.playitTunnelId ? 'active' : 'inactive',
    region: null,
  });
});

// Create tunnel for server
tunnelRoutes.post('/server/:serverId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:write');

  const serverId = c.req.param('serverId');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
    with: { currentHost: true },
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  if (user.role !== 'admin' && server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  if (!server.currentHostId) {
    throw new HTTPException(409, { message: 'Server must have a host assigned' });
  }

  // Call Playit.gg API to create tunnel
  // In production, this would use the playit-api package
  // For now, mock response
  const tunnelId = `tunnel-${randomUUID().slice(0, 8)}`;
  const address = `${tunnelId}.playit.gg:25565`;

  await db.update(schema.servers)
    .set({ playitTunnelId: tunnelId, playitAddress: address, updatedAt: new Date() })
    .where(eq(schema.servers.id, serverId));

  return c.json({
    tunnelId,
    address,
    status: 'active',
    region: 'auto',
  }, 201);
});

// Delete tunnel
tunnelRoutes.delete('/server/:serverId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:write');

  const serverId = c.req.param('serverId');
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

  if (server.playitTunnelId) {
    // Call Playit API to delete tunnel
    // await playit.deleteTunnel(server.playitTunnelId);

    await db.update(schema.servers)
      .set({ playitTunnelId: null, playitAddress: null, updatedAt: new Date() })
      .where(eq(schema.servers.id, serverId));
  }

  return c.json({ success: true });
});

export { tunnelRoutes };