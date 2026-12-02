// Plugin Routes
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, desc } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const pluginRoutes = new Hono<{ Bindings: CloudflareBindings }>();

const addToAllowlistSchema = z.object({
  name: z.string().min(1).max(100),
  version: z.string().min(1).max(50),
  sourceUrl: z.string().url(),
  sha256: z.string().length(64), // SHA256 hex
  description: z.string().max(500).optional(),
});

const installPluginSchema = z.object({
  pluginId: z.string().uuid(),
  enabled: z.boolean().default(true),
  config: z.record(z.unknown()).optional(),
});

const updatePluginSchema = z.object({
  enabled: z.boolean().optional(),
  config: z.record(z.unknown()).optional(),
});

// List allowlist
pluginRoutes.get('/allowlist', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:read');

  const page = Math.max(1, parseInt(c.req.query('page') || '1'));
  const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query('pageSize') || '50')));

  const db = getDb(c.env);

  const [plugins, [{ count }]] = await Promise.all([
    db.query.pluginAllowlist.findMany({
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: desc(schema.pluginAllowlist.createdAt),
      with: { addedBy: { columns: { id: true, email: true } } },
    }),
    db.select({ count: sql`count(*)` }).from(schema.pluginAllowlist),
  ]);

  return c.json({
    data: plugins,
    pagination: { page, pageSize, total: Number(count), totalPages: Math.ceil(Number(count) / pageSize) },
  });
});

// Add to allowlist (admin only)
pluginRoutes.post('/allowlist', zValidator('json', addToAllowlistSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:write');

  const input = c.req.valid('json');
  const db = getDb(c.env);

  // Verify plugin doesn't already exist
  const existing = await db.query.pluginAllowlist.findFirst({
    where: and(
      eq(schema.pluginAllowlist.name, input.name),
      eq(schema.pluginAllowlist.version, input.version)
    ),
  });
  if (existing) {
    throw new HTTPException(409, { message: 'Plugin version already in allowlist' });
  }

  const [plugin] = await db.insert(schema.pluginAllowlist).values({
    ...input,
    addedBy: user.sub,
  }).returning();

  return c.json({ plugin }, 201);
});

// Get allowlist entry
pluginRoutes.get('/allowlist/:pluginId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:read');

  const pluginId = c.req.param('pluginId');
  const db = getDb(c.env);

  const plugin = await db.query.pluginAllowlist.findFirst({
    where: eq(schema.pluginAllowlist.id, pluginId),
    with: { addedBy: { columns: { id: true, email: true } } },
  });

  if (!plugin) {
    throw new HTTPException(404, { message: 'Plugin not found' });
  }

  return c.json({ plugin });
});

// Delete from allowlist
pluginRoutes.delete('/allowlist/:pluginId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:delete');

  const pluginId = c.req.param('pluginId');
  const db = getDb(c.env);

  // Check if any server uses this plugin
  const usage = await db.query.serverPlugins.findFirst({
    where: eq(schema.serverPlugins.pluginId, pluginId),
  });
  if (usage) {
    throw new HTTPException(409, { message: 'Plugin is installed on servers. Uninstall first.' });
  }

  await db.delete(schema.pluginAllowlist).where(eq(schema.pluginAllowlist.id, pluginId));

  return c.json({ success: true });
});

// List installed plugins for a server
pluginRoutes.get('/server/:serverId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:read');

  const serverId = c.req.param('serverId');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
    with: { plugins: { with: { plugin: true } } },
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  if (user.role !== 'admin' && server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  return c.json({ plugins: server.plugins });
});

// Install plugin on server
pluginRoutes.post('/server/:serverId', zValidator('json', installPluginSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:write');

  const serverId = c.req.param('serverId');
  const { pluginId, enabled, config } = c.req.valid('json');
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

  const plugin = await db.query.pluginAllowlist.findFirst({
    where: eq(schema.pluginAllowlist.id, pluginId),
  });
  if (!plugin) {
    throw new HTTPException(404, { message: 'Plugin not in allowlist' });
  }

  // Check if already installed
  const existing = await db.query.serverPlugins.findFirst({
    where: and(eq(schema.serverPlugins.serverId, serverId), eq(schema.serverPlugins.pluginId, pluginId)),
  });
  if (existing) {
    throw new HTTPException(409, { message: 'Plugin already installed' });
  }

  await db.insert(schema.serverPlugins).values({
    serverId,
    pluginId,
    enabled,
    config: config || {},
  });

  // If server running, send install command to agent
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
          action: 'install_plugin',
          serverId,
          leaseToken: server.leaseToken,
          payload: {
            pluginId,
            name: plugin.name,
            version: plugin.version,
            sourceUrl: plugin.sourceUrl,
            sha256: plugin.sha256,
          },
        },
      }),
    });
  }

  return c.json({ success: true }, 201);
});

// Update installed plugin
pluginRoutes.patch('/server/:serverId/:pluginId', zValidator('json', updatePluginSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:write');

  const serverId = c.req.param('serverId');
  const pluginId = c.req.param('pluginId');
  const { enabled, config } = c.req.valid('json');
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

  const installed = await db.query.serverPlugins.findFirst({
    where: and(eq(schema.serverPlugins.serverId, serverId), eq(schema.serverPlugins.pluginId, pluginId)),
  });
  if (!installed) {
    throw new HTTPException(404, { message: 'Plugin not installed on this server' });
  }

  const updates: Record<string, unknown> = {};
  if (enabled !== undefined) updates.enabled = enabled;
  if (config !== undefined) updates.config = config;

  await db.update(schema.serverPlugins).set(updates).where(
    and(eq(schema.serverPlugins.serverId, serverId), eq(schema.serverPlugins.pluginId, pluginId))
  );

  // If server running and enabled changed, send command
  if (server.status === 'running' && server.currentHostId && server.leaseToken && enabled !== undefined) {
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
          action: enabled ? 'install_plugin' : 'uninstall_plugin',
          serverId,
          leaseToken: server.leaseToken,
          payload: { pluginId },
        },
      }),
    });
  }

  return c.json({ success: true });
});

// Uninstall plugin from server
pluginRoutes.delete('/server/:serverId/:pluginId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:delete');

  const serverId = c.req.param('serverId');
  const pluginId = c.req.param('pluginId');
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

  const installed = await db.query.serverPlugins.findFirst({
    where: and(eq(schema.serverPlugins.serverId, serverId), eq(schema.serverPlugins.pluginId, pluginId)),
  });
  if (!installed) {
    throw new HTTPException(404, { message: 'Plugin not installed' });
  }

  // If running, send uninstall command first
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
          action: 'uninstall_plugin',
          serverId,
          leaseToken: server.leaseToken,
          payload: { pluginId },
        },
      }),
    });
  }

  await db.delete(schema.serverPlugins).where(
    and(eq(schema.serverPlugins.serverId, serverId), eq(schema.serverPlugins.pluginId, pluginId))
  );

  return c.json({ success: true });
});

export { pluginRoutes };