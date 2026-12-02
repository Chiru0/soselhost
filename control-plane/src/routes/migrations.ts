// Migration Routes
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, desc, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const migrationRoutes = new Hono<{ Bindings: CloudflareBindings }>();

const startMigrationSchema = z.object({
  targetHostId: z.string().uuid(),
});

// List migrations for a server
migrationRoutes.get('/server/:serverId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:read');

  const serverId = c.req.param('serverId');
  const page = Math.max(1, parseInt(c.req.query('page') || '1'));
  const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query('pageSize') || '20')));

  const db = getDb(c.env);

  const [migrations, [{ count }]] = await Promise.all([
    db.query.migrations.findMany({
      where: eq(schema.migrations.serverId, serverId),
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: desc(schema.migrations.startedAt),
      with: {
        fromHost: { columns: { id: true, name: true } },
        toHost: { columns: { id: true, name: true } },
        backup: { columns: { id: true, resticSnapshotId: true, createdAt: true } },
      },
    }),
    db.select({ count: sql`count(*)` }).from(schema.migrations).where(eq(schema.migrations.serverId, serverId)),
  ]);

  return c.json({
    data: migrations,
    pagination: { page, pageSize, total: Number(count), totalPages: Math.ceil(Number(count) / pageSize) },
  });
});

// Get migration details
migrationRoutes.get('/:migrationId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:read');

  const migrationId = c.req.param('migrationId');
  const db = getDb(c.env);

  const migration = await db.query.migrations.findFirst({
    where: eq(schema.migrations.id, migrationId),
    with: {
      server: { columns: { id: true, name: true, ownerId: true } },
      fromHost: { columns: { id: true, name: true } },
      toHost: { columns: { id: true, name: true } },
      backup: { columns: { id: true, resticSnapshotId: true, sizeBytes: true, createdAt: true } },
    },
  });

  if (!migration) {
    throw new HTTPException(404, { message: 'Migration not found' });
  }

  if (user.role !== 'admin' && migration.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  return c.json({ migration });
});

// Start manual migration
migrationRoutes.post('/server/:serverId', zValidator('json', startMigrationSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:migrate');

  const serverId = c.req.param('serverId');
  const { targetHostId } = c.req.valid('json');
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

  if (server.status !== 'running') {
    throw new HTTPException(409, { message: 'Server must be running to migrate' });
  }

  if (!server.currentHostId) {
    throw new HTTPException(409, { message: 'Server has no current host' });
  }

  if (server.currentHostId === targetHostId) {
    throw new HTTPException(400, { message: 'Target host is the current host' });
  }

  // Verify target host
  const targetHost = await db.query.hosts.findFirst({
    where: and(eq(schema.hosts.id, targetHostId), eq(schema.hosts.status, 'online')),
  });
  if (!targetHost) {
    throw new HTTPException(409, { message: 'Target host is not online' });
  }

  // Check for existing active migration
  const existingMigration = await db.query.migrations.findFirst({
    where: and(
      eq(schema.migrations.serverId, serverId),
      sql`${schema.migrations.status} IN ('pending', 'preparing', 'backing_up', 'transferring', 'restoring', 'starting')`
    ),
  });
  if (existingMigration) {
    throw new HTTPException(409, { message: 'Migration already in progress' });
  }

  // Create migration record
  const migrationId = randomUUID();
  await db.insert(schema.migrations).values({
    id: migrationId,
    serverId,
    fromHostId: server.currentHostId,
    toHostId: targetHostId,
    status: 'preparing',
    progress: 0,
    currentStep: 'Initializing migration',
  });

  // Update server status
  await db.update(schema.servers).set({ status: 'migrating' }).where(eq(schema.servers.id, serverId));

  // Start migration via MigrationCoordinator Durable Object
  const coordId = c.env.MIGRATION_COORDINATOR.idFromName(serverId);
  const coord = c.env.MIGRATION_COORDINATOR.get(coordId);
  await coord.fetch('https://internal/migration/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      migrationId,
      serverId,
      fromHostId: server.currentHostId,
      toHostId: targetHostId,
    }),
  });

  return c.json({ migrationId, status: 'preparing' }, 201);
});

// Get migration status (real-time via WebSocket, but also REST)
migrationRoutes.get('/:migrationId/status', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:read');

  const migrationId = c.req.param('migrationId');
  const db = getDb(c.env);

  const migration = await db.query.migrations.findFirst({
    where: eq(schema.migrations.id, migrationId),
    with: { server: { columns: { ownerId: true } } },
  });

  if (!migration) {
    throw new HTTPException(404, { message: 'Migration not found' });
  }

  if (user.role !== 'admin' && migration.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  // Also get real-time status from Durable Object if in progress
  let realTimeStatus = null;
  if (['preparing', 'backing_up', 'transferring', 'restoring', 'starting'].includes(migration.status)) {
    const coordId = c.env.MIGRATION_COORDINATOR.idFromName(migration.serverId);
    const coord = c.env.MIGRATION_COORDINATOR.get(coordId);
    const response = await coord.fetch(`https://internal/migration/${migrationId}/status`);
    realTimeStatus = await response.json();
  }

  return c.json({ migration, realTimeStatus });
});

// Cancel migration (only if not too far along)
migrationRoutes.post('/:migrationId/cancel', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'servers:migrate');

  const migrationId = c.req.param('migrationId');
  const db = getDb(c.env);

  const migration = await db.query.migrations.findFirst({
    where: eq(schema.migrations.id, migrationId),
    with: { server: { columns: { ownerId: true, status: true } } },
  });

  if (!migration) {
    throw new HTTPException(404, { message: 'Migration not found' });
  }

  if (user.role !== 'admin' && migration.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  if (!['pending', 'preparing'].includes(migration.status)) {
    throw new HTTPException(409, { message: 'Migration too far along to cancel' });
  }

  // Cancel via Durable Object
  const coordId = c.env.MIGRATION_COORDINATOR.idFromName(migration.serverId);
  const coord = c.env.MIGRATION_COORDINATOR.get(coordId);
  await coord.fetch(`https://internal/migration/${migrationId}/cancel`, { method: 'POST' });

  return c.json({ success: true });
});

export { migrationRoutes };