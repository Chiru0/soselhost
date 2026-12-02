// Cloudflare Workers Environment Types
// Run `npm run cf-typegen` to generate worker-configuration.d.ts

export interface CloudflareBindings {
  // D1 Database
  DB: D1Database;

  // R2 Bucket for backups
  BACKUPS_BUCKET: R2Bucket;

  // Durable Objects
  AGENT_SESSION: DurableObjectNamespace<AgentSession>;
  SERVER_CONSOLE: DurableObjectNamespace<ServerConsole>;
  MIGRATION_COORDINATOR: DurableObjectNamespace<MigrationCoordinator>;

  // KV Namespaces
  SESSIONS_KV: KVNamespace;
  RATE_LIMIT_KV: KVNamespace;

  // Secrets (set via wrangler secret put)
  JWT_SECRET: string;
  JWT_REFRESH_SECRET: string;
  PLAYIT_API_KEY: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  DATABASE_URL: string; // For Neon/Turso direct connection

  // Config
  ENVIRONMENT: 'development' | 'preview' | 'production';
  CONTROL_PLANE_URL: string; // e.g., https://api.soselhost.com
  WEB_APP_URL: string; // e.g., https://dashboard.soselhost.com
  AGENT_TOKEN_TTL_SECONDS: string; // 900 (15 min)
  LEASE_TTL_SECONDS: string; // 30
  HEARTBEAT_INTERVAL_SECONDS: string; // 10
}

// Durable Object types (for TypeScript)
export interface AgentSession extends DurableObject {
  fetch(request: Request): Promise<Response>;
  // Internal methods
  connectAgent(hostId: string, websocket: WebSocket): Promise<void>;
  disconnectAgent(hostId: string): Promise<void>;
  sendCommand(hostId: string, command: unknown): Promise<unknown>;
  getHostStatus(hostId: string): Promise<HostStatus>;
}

export interface ServerConsole extends DurableObject {
  fetch(request: Request): Promise<Response>;
  subscribe(serverId: string, websocket: WebSocket): Promise<void>;
  unsubscribe(serverId: string, websocket: WebSocket): Promise<void>;
  broadcast(serverId: string, message: unknown): Promise<void>;
  sendCommand(serverId: string, command: string): Promise<CommandResult>;
}

export interface MigrationCoordinator extends DurableObject {
  fetch(request: Request): Promise<Response>;
  startMigration(params: MigrationParams): Promise<MigrationStatus>;
  getMigrationStatus(migrationId: string): Promise<MigrationStatus>;
  cancelMigration(migrationId: string): Promise<void>;
}

// Supporting types
export interface HostStatus {
  hostId: string;
  status: 'offline' | 'online' | 'maintenance' | 'degraded';
  lastHeartbeat: number;
  resources: {
    cpuPercent: number;
    ramPercent: number;
    diskPercent: number;
  };
  servers: ServerStatus[];
}

export interface ServerStatus {
  serverId: string;
  status: 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
  pid: number | null;
  playersOnline: number;
  tps: number;
  memoryUsedMb: number;
  uptimeSec: number;
}

export interface CommandResult {
  success: boolean;
  output: string;
  exitCode: number | null;
}

export interface MigrationParams {
  migrationId: string;
  serverId: string;
  fromHostId: string;
  toHostId: string;
  backupId: string | null;
}

export interface MigrationStatus {
  migrationId: string;
  serverId: string;
  fromHostId: string;
  toHostId: string;
  status: 'pending' | 'preparing' | 'backing_up' | 'transferring' | 'restoring' | 'starting' | 'completed' | 'failed' | 'rolled_back';
  progress: number;
  currentStep: string;
  error: string | null;
  startedAt: number;
  completedAt: number | null;
}