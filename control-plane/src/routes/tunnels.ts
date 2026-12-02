// Tunnel Routes (Playit.gg integration)
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq } from 'drizzle-orm';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const tunnelRoutes = new Hono<{ Bindings: CloudflareBindings }>();

// Get tunnel info for a server
tunnelRoutes.get('/server/:serverId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:read');

  const serverId = c.req.param('serverId');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
    columns: { playitTunnelId: true, playitAddress: true, status: true, ownerId: true },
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
  });
});

// Create/update tunnel (called when server starts)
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
    throw new HTTPException(409, { message: 'Server not assigned to a host' });
  }

  if (!c.env.PLAYIT_API_KEY) {
    throw new HTTPException(503, { message: 'Playit.gg not configured' });
  }

  // Call Playit.gg API to create/update tunnel
  // This is a placeholder - real implementation would use Playit API
  const playitResponse = await fetch('https://api.playit.gg/v1/tunnels', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${c.env.PLAYIT_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: `soselhost-${serverId}`,
      target: `tcp://${server.currentHostId}:25565`, // Agent would expose locally
      type: 'tcp',
    }),
  });

  if (!playitResponse.ok) {
    const error = await playitResponse.text();
    throw new HTTPException(502, { message: `Playit API error: ${error}` });
  }

  const tunnel = await playitResponse.json() as { id: string; address: string; port: number };

  await db.update(schema.servers).set({
    playitTunnelId: tunnel.id,
    playitAddress: `${tunnel.address}:${tunnel.port}`,
  }).where(eq(schema.servers.id, serverId));

  return c.json({ tunnelId: tunnel.id, address: `${tunnel.address}:${tunnel.port}` });
});

// Delete tunnel (called when server stops/migrates)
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

  if (server.playitTunnelId && c.env.PLAYIT_API_KEY) {
    await fetch(`https://api.playit.gg/v1/tunnels/${server.playitTunnelId}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${c.env.PLAYIT_API_KEY}` },
    });
  }

  await db.update(schema.servers).set({
    playitTunnelId: null,
    playitAddress: null,
  }).where(eq(schema.servers.id, serverId));

  return c.json({ success: true });
});

export { tunnelRoutes };