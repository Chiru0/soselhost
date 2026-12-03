// Backup Routes
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, desc, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { requirePermission } from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const backupRoutes = new Hono<{ Bindings: CloudflareBindings }>();

const createBackupSchema = z.object({
  notes: z.string().max(500).optional(),
});

const restoreBackupSchema = z.object({
  backupId: z.string().uuid(),
  targetHostId: z.string().uuid(),
});

// List backups for a server
backupRoutes.get('/server/:serverId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'backups:read');

  const serverId = c.req.param('serverId');
  const page = Math.max(1, parseInt(c.req.query('page') || '1'));
  const pageSize = Math.min(100, Math.max(1, parseInt(c.req.query('pageSize') || '20')));
  const status = c.req.query('status');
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

  let where = eq(schema.backups.serverId, serverId);
  if (status) {
    where = and(where, eq(schema.backups.status, status));
  }

  const [backups, [{ count }]] = await Promise.all([
    db.query.backups.findMany({
      where,
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: desc(schema.backups.createdAt),
      with: {
        host: { columns: { id: true, name: true } },
      },
    }),
    db.select({ count: sql`count(*)` }).from(schema.backups).where(where),
  ]);

  return c.json({
    data: backups,
    pagination: {
      page,
      pageSize,
      total: Number(count),
      totalPages: Math.ceil(Number(count) / pageSize),
    },
  });
});

// Get backup details
backupRoutes.get('/:backupId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'backups:read');

  const backupId = c.req.param('backupId');
  const db = getDb(c.env);

  const backup = await db.query.backups.findFirst({
    where: eq(schema.backups.id, backupId),
    with: {
      server: { columns: { id: true, name: true, ownerId: true } },
      host: { columns: { id: true, name: true } },
    },
  });

  if (!backup) {
    throw new HTTPException(404, { message: 'Backup not found' });
  }

  if (user.role !== 'admin' && backup.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  return c.json({ backup });
});

// Create backup (trigger on agent)
backupRoutes.post('/server/:serverId', zValidator('json', createBackupSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'backups:write');

  const serverId = c.req.param('serverId');
  const { notes } = c.req.valid('json');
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

  if (server.status !== 'running') {
    throw new HTTPException(409, { message: 'Server must be running to create backup' });
  }

  if (!server.currentHostId || !server.leaseToken) {
    throw new HTTPException(409, { message: 'Server has no active lease' });
  }

  const backupId = randomUUID();
  const resticRepo = `r2:${c.env.BACKUPS_BUCKET}/${serverId}`;

  // Create backup record
  await db.insert(schema.backups).values({
    id: backupId,
    serverId,
    hostId: server.currentHostId,
    resticSnapshotId: 'pending',
    sizeBytes: 0,
    sha256: 'pending',
    fileCount: 0,
    status: 'pending',
    notes: notes || null,
  });

  // Send command to agent
  const id = c.env.AGENT_SESSION.idFromName(server.currentHostId);
  const stub = c.env.AGENT_SESSION.get(id);
  const response = await stub.fetch('https://internal/agent/command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Host-Id': server.currentHostId },
    body: JSON.stringify({
      type: 'command',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        commandId: randomUUID(),
        action: 'create_backup',
        serverId,
        leaseToken: server.leaseToken,
        payload: {
          backupId,
          resticRepo,
        },
      },
    }),
  });

  const result = await response.json() as { status: string; output?: string; error?: { code: string; message: string } };

  if (result.status === 'error') {
    await db.update(schema.backups)
      .set({ status: 'failed' })
      .where(eq(schema.backups.id, backupId));
    throw new HTTPException(500, { message: result.error?.message || 'Backup failed' });
  }

  // Update backup record with result
  const data = result.data as { backupId: string; snapshotId: string; sizeBytes: number; sha256: string; fileCount: number };
  await db.update(schema.backups)
    .set({
      resticSnapshotId: data.snapshotId,
      sizeBytes: data.sizeBytes,
      sha256: data.sha256,
      fileCount: data.fileCount,
      status: 'verified',
      verifiedAt: new Date(),
    })
    .where(eq(schema.backups.id, backupId));

  return c.json({ backupId, status: 'created' }, 201);
});

// Restore backup
backupRoutes.post('/:backupId/restore', zValidator('json', restoreBackupSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'backups:write');

  const { backupId: urlBackupId, targetHostId } = c.req.valid('json');
  const backupId = c.req.param('backupId');
  const db = getDb(c.env);

  if (urlBackupId !== backupId) {
    throw new HTTPException(400, { message: 'Backup ID mismatch' });
  }

  const backup = await db.query.backups.findFirst({
    where: eq(schema.backups.id, backupId),
    with: {
      server: { with: { currentHost: true, lease: true } },
    },
  });

  if (!backup) {
    throw new HTTPException(404, { message: 'Backup not found' });
  }

  if (user.role !== 'admin' && backup.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  // Verify target host matches current lease holder (for safety)
  if (backup.server.currentHostId !== targetHostId) {
    throw new HTTPException(409, { message: 'Target host must be current lease holder' });
  }

  if (!backup.server.currentHostId || !backup.server.leaseToken) {
    throw new HTTPException(409, { message: 'Server has no active lease' });
  }

  // Update backup status
  await db.update(schema.backups)
    .set({ status: 'restoring' })
    .where(eq(schema.backups.id, backupId));

  // Send restore command to agent
  const id = c.env.AGENT_SESSION.idFromName(targetHostId);
  const stub = c.env.AGENT_SESSION.get(id);
  const response = await stub.fetch('https://internal/agent/command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Host-Id': targetHostId },
    body: JSON.stringify({
      type: 'command',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        commandId: randomUUID(),
        action: 'restore_backup',
        serverId: backup.serverId,
        leaseToken: backup.server.leaseToken,
        payload: {
          backupId,
          resticSnapshotId: backup.resticSnapshotId,
          resticRepo: `r2:${c.env.BACKUPS_BUCKET}/${backup.serverId}`,
        },
      },
    }),
  });

  const result = await response.json() as { status: string; error?: { code: string; message: string } };

  if (result.status === 'error') {
    await db.update(schema.backups)
      .set({ status: 'failed' })
      .where(eq(schema.backups.id, backupId));
    throw new HTTPException(500, { message: result.error?.message || 'Restore failed' });
  }

  await db.update(schema.backups)
    .set({ status: 'verified' })
    .where(eq(schema.backups.id, backupId));

  return c.json({ success: true });
});

// Get presigned download URL
backupRoutes.get('/:backupId/download', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'backups:read');

  const backupId = c.req.param('backupId');
  const db = getDb(c.env);

  const backup = await db.query.backups.findFirst({
    where: eq(schema.backups.id, backupId),
    with: { server: { columns: { ownerId: true } } },
  });

  if (!backup) {
    throw new HTTPException(404, { message: 'Backup not found' });
  }

  if (user.role !== 'admin' && backup.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  // Generate presigned URL for R2 object
  // In production, use AWS SDK to generate presigned URL
  const downloadUrl = `https://${c.env.BACKUPS_BUCKET}.r2.cloudflarestorage.com/${backup.serverId}/${backup.resticSnapshotId}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=...`;

  return c.json({ downloadUrl, expiresIn: 3600 });
});

// Delete backup
backupRoutes.delete('/:backupId', async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'backups:delete');

  const backupId = c.req.param('backupId');
  const db = getDb(c.env);

  const backup = await db.query.backups.findFirst({
    where: eq(schema.backups.id, backupId),
    with: { server: { columns: { ownerId: true } } },
  });

  if (!backup) {
    throw new HTTPException(404, { message: 'Backup not found' });
  }

  if (user.role !== 'admin' && backup.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  // In production, also delete from R2
  await db.delete(schema.backups).where(eq(schema.backups.id, backupId));

  return c.json({ success: true });
});

export { backupRoutes };