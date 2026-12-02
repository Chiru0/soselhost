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

  // Check ownership
  if (user.role !== 'admin' && backup.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized to view this backup' });
  }

  return c.json({ backup });
});

// Create backup
backupRoutes.post('/server/:serverId', zValidator('json', createBackupSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'backups:write');

  const serverId = c.req.param('serverId');
  const { notes } = c.req.valid('json');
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
    throw new HTTPException(409, { message: 'Server is not assigned to a host' });
  }

  if (server.status !== 'running' && server.status !== 'stopped') {
    throw new HTTPException(409, { message: `Cannot backup server in ${server.status} state` });
  }

  // Create backup record
  const [backup] = await db.insert(schema.backups).values({
    serverId,
    hostId: server.currentHostId,
    resticSnapshotId: '', // Will be filled by agent
    sizeBytes: 0,
    sha256: '',
    status: 'pending',
    notes: notes || null,
  }).returning();

  // Send backup command to agent
  if (server.leaseToken && server.currentHostId) {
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
          action: 'create_backup',
          serverId,
          leaseToken: server.leaseToken,
          payload: {
            backupId: backup.id,
            resticRepo: `r2:${c.env.BACKUPS_BUCKET}/${serverId}`,
            // Encryption key would be derived from server-specific secret
          },
        },
      }),
    });
  }

  return c.json({ backup }, 201);
});

// Restore backup
backupRoutes.post('/:backupId/restore', zValidator('json', restoreBackupSchema), async (c) => {
  const user = c.get('user');
  requirePermission(user.role, 'backups:write');

  const backupId = c.req.param('backupId');
  const { targetHostId } = c.req.valid('json');
  const db = getDb(c.env);

  const backup = await db.query.backups.findFirst({
    where: eq(schema.backups.id, backupId),
    with: { server: true },
  });

  if (!backup) {
    throw new HTTPException(404, { message: 'Backup not found' });
  }

  if (user.role !== 'admin' && backup.server.ownerId !== user.sub) {
    throw new HTTPException(403, { message: 'Not authorized' });
  }

  const server = backup.server;

  // Verify target host is online
  const targetHost = await db.query.hosts.findFirst({
    where: and(eq(schema.hosts.id, targetHostId), eq(schema.hosts.status, 'online')),
  });
  if (!targetHost) {
    throw new HTTPException(409, { message: 'Target host is not available' });
  }

  // If server is running, need to stop it first (or migrate)
  if (server.status === 'running') {
    if (server.currentHostId === targetHostId) {
      throw new HTTPException(409, { message: 'Server is running on target host. Stop it first.' });
    }
    // This would be a migration - handled by migration endpoint
    throw new HTTPException(409, { message: 'Server is running. Use migration to restore to different host.' });
  }

  // Update backup status
  await db.update(schema.backups).set({ status: 'restoring' }).where(eq(schema.backups.id, backupId));
  await db.update(schema.servers).set({ status: 'stopping' }).where(eq(schema.servers.id, server.id));

  // Send restore command to agent
  const id = c.env.AGENT_SESSION.idFromName(targetHostId);
  const stub = c.env.AGENT_SESSION.get(id);
  await stub.fetch('https://internal/agent/command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Host-Id': targetHostId },
    body: JSON.stringify({
      type: 'command',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        commandId: randomUUID(),
        action: 'restore_backup',
        serverId: server.id,
        leaseToken: randomUUID(), // New lease for restore
        payload: {
          backupId,
          resticSnapshotId: backup.resticSnapshotId,
          resticRepo: `r2:${c.env.BACKUPS_BUCKET}/${server.id}`,
        },
      },
    }),
  });

  return c.json({ success: true, message: 'Restore started' });
});

// Download backup (generates presigned URL)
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

  // Generate presigned URL for R2
  const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
  const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');

  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${c.env.R2_ACCESS_KEY_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: c.env.R2_ACCESS_KEY_ID,
      secretAccessKey: c.env.R2_SECRET_ACCESS_KEY,
    },
  });

  const command = new GetObjectCommand({
    Bucket: 'soselhost-backups',
    Key: `snapshots/${backup.resticSnapshotId}.tar.zst`, // Restic snapshot export
  });

  const url = await getSignedUrl(client, command, { expiresIn: 3600 }); // 1 hour

  return c.json({ downloadUrl: url, expiresIn: 3600 });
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

  // Delete from R2 (restic forget)
  // TODO: Call restic forget on the repository

  await db.delete(schema.backups).where(eq(schema.backups.id, backupId));

  return c.json({ success: true });
});

export { backupRoutes };