// Plugin Routes
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, desc, sql } from 'drizzle-orm';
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

// Plugin Allowlist Management

// List allowlist
pluginRoutes.get('/allowlist', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:read');

  const page = Math.max(1, parseInt(c.req.query('page') || '1'));
  const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query('pageSize') || '20')));
  const db = getDb(c.env);

  const [plugins, [{ count }]] = await Promise.all([
    db.query.pluginAllowlist.findMany({
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: desc(schema.pluginAllowlist.createdAt),
      with: { addedByUser: { columns: { id: true, email: true } } },
    }),
    db.select({ count: sql`count(*)` }).from(schema.pluginAllowlist),
  ]);

  return c.json({
    data: plugins,
    pagination: { page, pageSize, total: Number(count), totalPages: Math.ceil(Number(count) / pageSize) },
  });
});

// Add to allowlist
pluginRoutes.post('/allowlist', zValidator('json', addToAllowlistSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:write');

  const input = c.req.valid('json');
  const db = getDb(c.env);

  // Check if already exists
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
    with: { addedByUser: { columns: { id: true, email: true } } },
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

  const plugin = await db.query.pluginAllowlist.findFirst({
    where: eq(schema.pluginAllowlist.id, pluginId),
  });

  if (!plugin) {
    throw new HTTPException(404, { message: 'Plugin not found' });
  }

  // Check if any server is using this plugin
  const inUse = await db.query.serverPlugins.findFirst({
    where: eq(schema.serverPlugins.pluginId, pluginId),
  });

  if (inUse) {
    throw new HTTPException(409, { message: 'Plugin is installed on servers. Uninstall first.' });
  }

  await db.delete(schema.pluginAllowlist).where(eq(schema.pluginAllowlist.id, pluginId));

  return c.json({ success: true });
});

// Server Plugins

// List server plugins
pluginRoutes.get('/server/:serverId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:read');

  const serverId = c.req.param('serverId');
  const db = getDb(c.env);

  const server = await db.query.servers.findFirst({
    where: eq(schema.servers.id, serverId),
    columns: { id: true, ownerId: true },
  });

  if (!server) {
    throw new HTTPException(404, { message: 'Server not found' });
  }

  if (user.role !== 'admin' && server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  const plugins = await db.query.serverPlugins.findMany({
    where: eq(schema.serverPlugins.serverId, serverId),
    with: { plugin: true },
  });

  return c.json({ plugins });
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
    with: { currentHost: true, lease: true },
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
    where: and(
      eq(schema.serverPlugins.serverId, serverId),
      eq(schema.serverPlugins.pluginId, pluginId)
    ),
  });

  if (existing) {
    throw new HTTPException(409, { message: 'Plugin already installed' });
  }

  await db.insert(schema.serverPlugins).values({
    serverId,
    pluginId,
    enabled: enabled ?? true,
    config: config || {},
  });

  // If server is running, send install command to agent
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
            sourceUrl: plugin.sourceUrl,
            sha256: plugin.sha256,
            enabled: enabled ?? true,
            config: config || {},
          },
        },
      }),
    });
  }

  return c.json({ success: true }, 201);
});

// Update server plugin
pluginRoutes.patch('/server/:serverId/:pluginId', zValidator('json', updatePluginSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:write');

  const serverId = c.req.param('serverId');
  const pluginId = c.req.param('pluginId');
  const input = c.req.valid('json');
  const db = getDb(c.env);

  const serverPlugin = await db.query.serverPlugins.findFirst({
    where: and(
      eq(schema.serverPlugins.serverId, serverId),
      eq(schema.serverPlugins.pluginId, pluginId)
    ),
    with: { server: { with: { currentHost: true, lease: true } } },
  });

  if (!serverPlugin) {
    throw new HTTPException(404, { message: 'Plugin not installed on this server' });
  }

  if (user.role !== 'admin' && serverPlugin.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  const [updated] = await db.update(schema.serverPlugins)
    .set(input)
    .where(and(
      eq(schema.serverPlugins.serverId, serverId),
      eq(schema.serverPlugins.pluginId, pluginId)
    ))
    .returning();

  // If server is running and config/enabled changed, send update command
  if (serverPlugin.server.status === 'running' && serverPlugin.server.currentHostId && serverPlugin.server.leaseToken) {
    const id = c.env.AGENT_SESSION.idFromName(serverPlugin.server.currentHostId);
    const stub = c.env.AGENT_SESSION.get(id);
    await stub.fetch('https://internal/agent/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Id': serverPlugin.server.currentHostId },
      body: JSON.stringify({
        type: 'command',
        messageId: randomUUID(),
        timestamp: new Date().toISOString(),
        payload: {
          commandId: randomUUID(),
          action: 'install_plugin', // Reuse for update
          serverId,
          leaseToken: serverPlugin.server.leaseToken,
          payload: {
            pluginId,
            enabled: updated.enabled,
            config: updated.config,
          },
        },
      }),
    });
  }

  return c.json({ plugin: updated });
});

// Uninstall plugin from server
pluginRoutes.delete('/server/:serverId/:pluginId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'plugins:delete');

  const serverId = c.req.param('serverId');
  const pluginId = c.req.param('pluginId');
  const db = getDb(c.env);

  const serverPlugin = await db.query.serverPlugins.findFirst({
    where: and(
      eq(schema.serverPlugins.serverId, serverId),
      eq(schema.serverPlugins.pluginId, pluginId)
    ),
    with: { server: { with: { currentHost: true, lease: true } } },
  });

  if (!serverPlugin) {
    throw new HTTPException(404, { message: 'Plugin not installed on this server' });
  }

  if (user.role !== 'admin' && serverPlugin.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  // If running, send uninstall command
  if (serverPlugin.server.status === 'running' && serverPlugin.server.currentHostId && serverPlugin.server.leaseToken) {
    const id = c.env.AGENT_SESSION.idFromName(serverPlugin.server.currentHostId);
    const stub = c.env.AGENT_SESSION.get(id);
    await stub.fetch('https://internal/agent/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Id': serverPlugin.server.currentHostId },
      body: JSON.stringify({
        type: 'command',
        messageId: randomUUID(),
        timestamp: new Date().toISOString(),
        payload: {
          commandId: randomUUID(),
          action: 'uninstall_plugin',
          serverId,
          leaseToken: serverPlugin.server.leaseToken,
          payload: { pluginId },
        },
      }),
    });
  }

  await db.delete(schema.serverPlugins).where(and(
    eq(schema.serverPlugins.serverId, serverId),
    eq(schema.serverPlugins.pluginId, pluginId)
  ));

  return c.json({ success: true });
});

export { pluginRoutes };