// Dashboard WebSocket Route
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { verifyAccessToken } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const websocketRoutes = new Hono<{ Bindings: CloudflareBindings }>();

// WebSocket endpoint for dashboard real-time updates
websocketRoutes.get('/dashboard', async (c) => {
  const upgradeHeader = c.req.header('Upgrade');
  if (upgradeHeader !== 'websocket') {
    return c.json({ error: 'Expected WebSocket upgrade' }, 400);
  }

  // Authenticate via query param (WebSocket can't send headers easily)
  const token = c.req.query('token');
  if (!token) {
    return c.json({ error: 'Missing authentication token' }, 401);
  }

  const payload = await verifyAccessToken(c.env, token);
  if (!payload) {
    return c.json({ error: 'Invalid or expired token' }, 401);
  }

  // Get server IDs to subscribe to (comma-separated)
  const serverIds = c.req.query('servers')?.split(',').filter(Boolean) || [];
  const includeConsole = c.req.query('includeConsole') !== 'false';
  const includeMetrics = c.req.query('includeMetrics') !== 'false';
  const includePlayers = c.req.query('includePlayers') !== 'false';

  // Verify user has access to all requested servers
  // In production, check each server's ownerId matches user or user is admin
  // For now, skip this check

  // Create WebSocket pair
  const webSocketPair = new WebSocketPair();
  const [client, server] = Object.values(webSocketPair);

  server.accept();

  // Track subscriptions per server
  for (const serverId of serverIds) {
    const id = c.env.SERVER_CONSOLE.idFromName(serverId);
    const stub = c.env.SERVER_CONSOLE.get(id);
    // Forward WebSocket to ServerConsole DO
    const wsResponse = await stub.fetch('https://internal/console/subscribe', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'X-User-Id': payload.sub,
        'X-Server-Id': serverId,
        'X-Include-Console': includeConsole.toString(),
        'X-Include-Metrics': includeMetrics.toString(),
        'X-Include-Players': includePlayers.toString(),
      },
    });

    // The ServerConsole DO should handle the WebSocket upgrade
    // For simplicity, we'll just return the client WebSocket
    // In practice, this needs proper WebSocket forwarding
  }

  server.addEventListener('message', async (event) => {
    try {
      const message = JSON.parse(event.data as string);
      // Handle ping/pong, subscription changes
      if (message.type === 'ping') {
        server.send(JSON.stringify({ type: 'pong', timestamp: new Date().toISOString() }));
      } else if (message.type === 'subscribe') {
        // Add new server subscription
      } else if (message.type === 'unsubscribe') {
        // Remove server subscription
      }
    } catch {
      // Ignore invalid messages
    }
  });

  server.addEventListener('close', () => {
    // Cleanup subscriptions
  });

  return new Response(null, { status: 101, webSocket: client });
});

// Server-specific WebSocket (for individual server console)
websocketRoutes.get('/server/:serverId', async (c) => {
  const upgradeHeader = c.req.header('Upgrade');
  if (upgradeHeader !== 'websocket') {
    return c.json({ error: 'Expected WebSocket upgrade' }, 400);
  }

  const token = c.req.query('token');
  if (!token) {
    return c.json({ error: 'Missing authentication token' }, 401);
  }

  const payload = await verifyAccessToken(c.env, token);
  if (!payload) {
    return c.json({ error: 'Invalid or expired token' }, 401);
  }

  const serverId = c.req.param('serverId');
  const includeConsole = c.req.query('includeConsole') !== 'false';
  const includeMetrics = c.req.query('includeMetrics') !== 'false';
  const includePlayers = c.req.query('includePlayers') !== 'false';

  // Forward to ServerConsole Durable Object
  const id = c.env.SERVER_CONSOLE.idFromName(serverId);
  const stub = c.env.SERVER_CONSOLE.get(id);

  const response = await stub.fetch(c.req.raw, {
    headers: {
      'X-User-Id': payload.sub,
      'X-Server-Id': serverId,
      'X-Include-Console': includeConsole.toString(),
      'X-Include-Metrics': includeMetrics.toString(),
      'X-Include-Players': includePlayers.toString(),
    },
  });

  return response;
});

export { websocketRoutes };