// Migration Coordinator Durable Object - Orchestrates server migration between hosts
import { DurableObject } from 'cloudflare:workers';
import { randomUUID } from 'crypto';
import type { CloudflareBindings, MigrationParams, MigrationStatus } from '../types/env.js';

interface MigrationState {
  migrationId: string;
  serverId: string;
  fromHostId: string;
  toHostId: string;
  backupId: string | null;
  status: MigrationStatus['status'];
  progress: number;
  currentStep: string;
  error: string | null;
  startedAt: number;
  completedAt: number | null;
  steps: MigrationStep[];
}

interface MigrationStep {
  name: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  startedAt: number | null;
  completedAt: number | null;
  error: string | null;
}

const MIGRATION_STEPS = [
  'preparing',
  'creating_backup',
  'verifying_backup',
  'transferring_backup',
  'restoring_backup',
  'starting_server',
  'verifying_server',
  'switching_traffic',
  'completed',
] as const;

export class MigrationCoordinator extends DurableObject<CloudflareBindings> {
  private migrations: Map<string, MigrationState> = new Map();
  private statusListeners: Map<string, Set<WebSocket>> = new Map();

  constructor(ctx: DurableObjectState, env: CloudflareBindings) {
    super(ctx, env);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // WebSocket for real-time status updates
    if (request.headers.get('Upgrade') === 'websocket') {
      return this.handleWebSocketUpgrade(request);
    }

    // Start migration
    if (path === '/migration/start' && request.method === 'POST') {
      return this.handleStartMigration(request);
    }

    // Get migration status
    if (path.startsWith('/migration/') && path.endsWith('/status') && request.method === 'GET') {
      const migrationId = path.split('/')[2];
      return this.handleGetStatus(migrationId);
    }

    // Cancel migration
    if (path.startsWith('/migration/') && path.endsWith('/cancel') && request.method === 'POST') {
      const migrationId = path.split('/')[2];
      return this.handleCancelMigration(migrationId);
    }

    return new Response('Not found', { status: 404 });
  }

  private async handleWebSocketUpgrade(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const migrationId = url.searchParams.get('migrationId');

    if (!migrationId) {
      return new Response('Missing migrationId', { status: 400 });
    }

    const webSocketPair = new WebSocketPair();
    const [client, server] = Object.values(webSocketPair);

    server.accept();

    if (!this.statusListeners.has(migrationId)) {
      this.statusListeners.set(migrationId, new Set());
    }
    this.statusListeners.get(migrationId)!.add(server);

    server.addEventListener('close', () => {
      this.statusListeners.get(migrationId)?.delete(server);
    });

    // Send current status immediately
    const migration = this.migrations.get(migrationId);
    if (migration) {
      this.sendStatusUpdate(migrationId, migration);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleStartMigration(request: Request): Promise<Response> {
    const params = await request.json() as MigrationParams;

    const state: MigrationState = {
      migrationId: params.migrationId,
      serverId: params.serverId,
      fromHostId: params.fromHostId,
      toHostId: params.toHostId,
      backupId: params.backupId,
      status: 'preparing',
      progress: 0,
      currentStep: 'Initializing migration',
      error: null,
      startedAt: Date.now(),
      completedAt: null,
      steps: MIGRATION_STEPS.map(name => ({
        name,
        status: 'pending' as const,
        startedAt: null,
        completedAt: null,
        error: null,
      })),
    };

    this.migrations.set(params.migrationId, state);

    // Run migration asynchronously
    this.runMigration(params.migrationId).catch(err => {
      console.error(`[MigrationCoordinator] Migration ${params.migrationId} failed:`, err);
      this.failMigration(params.migrationId, err instanceof Error ? err.message : 'Unknown error');
    });

    return new Response(JSON.stringify({ migrationId: params.migrationId, status: 'preparing' }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private handleGetStatus(migrationId: string): Response {
    const migration = this.migrations.get(migrationId);
    if (!migration) {
      return new Response(JSON.stringify({ error: 'Migration not found' }), { status: 404 });
    }

    return new Response(JSON.stringify(migration), { headers: { 'Content-Type': 'application/json' } });
  }

  private handleCancelMigration(migrationId: string): Response {
    const migration = this.migrations.get(migrationId);
    if (!migration) {
      return new Response(JSON.stringify({ error: 'Migration not found' }), { status: 404 });
    }

    if (!['pending', 'preparing'].includes(migration.status)) {
      return new Response(JSON.stringify({ error: 'Migration too far along to cancel' }), { status: 409 });
    }

    migration.status = 'rolled_back';
    migration.error = 'Cancelled by user';
    migration.completedAt = Date.now();
    this.notifyStatusChange(migrationId);

    return new Response(JSON.stringify({ success: true }));
  }

  private async runMigration(migrationId: string) {
    const migration = this.migrations.get(migrationId);
    if (!migration) return;

    try {
      // Step 1: Preparing
      await this.executeStep(migrationId, 'preparing', async () => {
        // Verify source host is online and has lease
        // Verify target host is online and has capacity
        // Notify both agents
      });

      // Step 2: Creating backup on source host
      await this.executeStep(migrationId, 'creating_backup', async () => {
        const id = this.env.AGENT_SESSION.idFromName(migration.fromHostId);
        const stub = this.env.AGENT_SESSION.get(id);
        const response = await stub.fetch('https://internal/agent/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Host-Id': migration.fromHostId },
          body: JSON.stringify({
            type: 'command',
            messageId: randomUUID(),
            timestamp: new Date().toISOString(),
            payload: {
              commandId: randomUUID(),
              action: 'create_backup',
              serverId: migration.serverId,
              leaseToken: '', // Would get from database
              payload: {
                backupId: randomUUID(),
                resticRepo: `r2:${this.env.BACKUPS_BUCKET}/${migration.serverId}`,
                migrationId,
              },
            },
          }),
        });

        const result = await response.json() as { backupId: string; snapshotId: string };
        migration.backupId = result.backupId;
        // Update database with backup info
      });

      // Step 3: Verifying backup
      await this.executeStep(migrationId, 'verifying_backup', async () => {
        // Verify backup checksum, size, file count
        // Update backup status in database to 'verified'
      });

      // Step 4: Transferring backup (R2 to R2 copy or direct)
      await this.executeStep(migrationId, 'transferring_backup', async () => {
        // If using same R2 bucket, just update metadata
        // If different regions, copy object
      });

      // Step 5: Restoring backup on target host
      await this.executeStep(migrationId, 'restoring_backup', async () => {
        const id = this.env.AGENT_SESSION.idFromName(migration.toHostId);
        const stub = this.env.AGENT_SESSION.get(id);
        await stub.fetch('https://internal/agent/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Host-Id': migration.toHostId },
          body: JSON.stringify({
            type: 'command',
            messageId: randomUUID(),
            timestamp: new Date().toISOString(),
            payload: {
              commandId: randomUUID(),
              action: 'restore_backup',
              serverId: migration.serverId,
              leaseToken: randomUUID(), // New lease for target
              payload: {
                backupId: migration.backupId,
                resticSnapshotId: '', // From backup record
                resticRepo: `r2:${this.env.BACKUPS_BUCKET}/${migration.serverId}`,
              },
            },
          }),
        });
      });

      // Step 6: Starting server on target host
      await this.executeStep(migrationId, 'starting_server', async () => {
        const id = this.env.AGENT_SESSION.idFromName(migration.toHostId);
        const stub = this.env.AGENT_SESSION.get(id);
        await stub.fetch('https://internal/agent/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Host-Id': migration.toHostId },
          body: JSON.stringify({
            type: 'command',
            messageId: randomUUID(),
            timestamp: new Date().toISOString(),
            payload: {
              commandId: randomUUID(),
              action: 'start_server',
              serverId: migration.serverId,
              leaseToken: '', // New lease token
              payload: {
                // Server config from database
              },
            },
          }),
        });
      });

      // Step 7: Verifying server is healthy
      await this.executeStep(migrationId, 'verifying_server', async () => {
        // Wait for server to report healthy via heartbeat
        // Check TPS, player connections, no errors in console
        await new Promise(resolve => setTimeout(resolve, 10000)); // Wait 10s for stability
      });

      // Step 8: Switching traffic (Playit tunnel)
      await this.executeStep(migrationId, 'switching_traffic', async () => {
        // Update Playit tunnel to point to new host
        // Update database: server.currentHostId, leaseToken, status
      });

      // Step 9: Completed
      await this.executeStep(migrationId, 'completed', async () => {
        migration.status = 'completed';
        migration.progress = 100;
        migration.currentStep = 'Migration completed successfully';
        migration.completedAt = Date.now();

        // Revoke old lease on source host
        // Clean up source host server files (optional)
      });

      this.notifyStatusChange(migrationId);

    } catch (error) {
      this.failMigration(migrationId, error instanceof Error ? error.message : 'Unknown error');
    }
  }

  private async executeStep(
    migrationId: string,
    stepName: string,
    fn: () => Promise<void>
  ) {
    const migration = this.migrations.get(migrationId);
    if (!migration) throw new Error('Migration not found');

    const step = migration.steps.find(s => s.name === stepName);
    if (!step) throw new Error(`Step ${stepName} not found`);

    step.status = 'running';
    step.startedAt = Date.now();
    migration.currentStep = stepName;
    this.updateProgress(migration);
    this.notifyStatusChange(migrationId);

    try {
      await fn();
      step.status = 'completed';
      step.completedAt = Date.now();
    } catch (error) {
      step.status = 'failed';
      step.completedAt = Date.now();
      step.error = error instanceof Error ? error.message : 'Unknown error';
      throw error;
    }

    this.updateProgress(migration);
    this.notifyStatusChange(migrationId);
  }

  private updateProgress(migration: MigrationState) {
    const completed = migration.steps.filter(s => s.status === 'completed').length;
    const total = migration.steps.length;
    migration.progress = Math.round((completed / total) * 100);
  }

  private failMigration(migrationId: string, error: string) {
    const migration = this.migrations.get(migrationId);
    if (!migration) return;

    migration.status = 'failed';
    migration.error = error;
    migration.completedAt = Date.now();

    // Mark current step as failed
    const currentStep = migration.steps.find(s => s.status === 'running');
    if (currentStep) {
      currentStep.status = 'failed';
      currentStep.completedAt = Date.now();
      currentStep.error = error;
    }

    this.notifyStatusChange(migrationId);

    // TODO: Attempt rollback - stop target server, restore source lease
  }

  private notifyStatusChange(migrationId: string) {
    const migration = this.migrations.get(migrationId);
    if (!migration) return;

    this.sendStatusUpdate(migrationId, migration);

    // Also update database
    this.updateDatabase(migration).catch(console.error);
  }

  private sendStatusUpdate(migrationId: string, migration: MigrationState) {
    const listeners = this.statusListeners.get(migrationId);
    if (!listeners) return;

    const message = JSON.stringify({
      type: 'migration_progress',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        migrationId,
        serverId: migration.serverId,
        fromHostId: migration.fromHostId,
        toHostId: migration.toHostId,
        status: migration.status,
        progress: migration.progress,
        currentStep: migration.currentStep,
        error: migration.error,
        startedAt: new Date(migration.startedAt).toISOString(),
        completedAt: migration.completedAt ? new Date(migration.completedAt).toISOString() : null,
      },
    });

    for (const ws of listeners) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(message);
        } catch {
          listeners.delete(ws);
        }
      }
    }
  }

  private async updateDatabase(migration: MigrationState) {
    // Call control plane API or use service binding to update migration record
    // This would use the database directly if we had a binding
  }

  // Public methods
  async startMigration(params: MigrationParams): Promise<MigrationStatus> {
    const request = new Request('https://internal/migration/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const response = await this.fetch(request);
    return response.json();
  }

  async getMigrationStatus(migrationId: string): Promise<MigrationStatus> {
    const request = new Request(`https://internal/migration/${migrationId}/status`);
    const response = await this.fetch(request);
    return response.json();
  }

  async cancelMigration(migrationId: string): Promise<void> {
    const request = new Request(`https://internal/migration/${migrationId}/cancel`, {
      method: 'POST',
    });
    await this.fetch(request);
  }
}