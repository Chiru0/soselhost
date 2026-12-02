// WebSocket Routes (Dashboard real-time)
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const websocketRoutes = new Hono<{ Bindings: CloudflareBindings }>();

const subscribeSchema = z.object({
  serverId: z.string().uuid(),
  includeConsole: z.boolean().default(true),
  includeMetrics: z.boolean().default(true),
  includePlayers: z.boolean().default(true),
  consoleTailLines: z.number().int().min(-1).default(100),
});

// Dashboard WebSocket endpoint
websocketRoutes.get('/dashboard/:serverId', async (c) => {
  const user = c.get('user');
  if (!user) {
    throw new HTTPException(401, { message: 'Not authenticated' });
  }
  requirePermission(user.role, 'servers:read');

  const serverId = c.req.param('serverId');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
    columns: { ownerId: true, status: true, currentHostId: true, leaseToken: true },
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  if (user.role !== 'admin' && server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  const upgradeHeader = c.req.header('Upgrade');
  if (upgradeHeader !== 'websocket') {
    throw new HTTPException(400, { message: 'Expected WebSocket upgrade' });
  }

  // Get query parameters
  const includeConsole = c.req.query('console') !== 'false';
  const includeMetrics = c.req.query('metrics') !== 'false';
  const includePlayers = c.req.query('players') !== 'false';
  const consoleTailLines = parseInt(c.req.query('tail') || '100');

  // Get Durable Object for this server's console
  const id = c.env.SERVER_CONSOLE.idFromName(serverId);
  const stub = c.env.SERVER_CONSOLE.get(id);

  // Forward WebSocket upgrade to Durable Object
  const url = new URL(c.req.url);
  url.searchParams.set('userId', user.sub);
  url.searchParams.set('includeConsole', includeConsole.toString());
  url.searchParams.set('includeMetrics', includeMetrics.toString());
  url.searchParams.set('includePlayers', includePlayers.toString());
  url.searchParams.set('consoleTailLines', consoleTailLines.toString());

  return stub.fetch(new Request(url, c.req.raw), {
    headers: { 'X-Server-Id': serverId, 'X-User-Id': user.sub },
  });
});

// Send console command via WebSocket (alternative to REST)
websocketRoutes.post('/dashboard/:serverId/command', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:console');

  const serverId = c.req.param('serverId');
  const { command } = await c.req.json();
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
    throw new HTTPException(409, { message: 'No active lease' });
  }

  // Forward to agent via AGENT_SESSION Durable Object
  const agentId = c.env.AGENT_SESSION.idFromName(server.currentHostId);
  const agentStub = c.env.AGENT_SESSION.get(agentId);
  const commandId = randomUUID();

  await agentStub.fetch('https://internal/agent/command', {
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

  return c.json({ commandId, status: 'sent' });
});

export { websocketRoutes };