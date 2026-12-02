// API Types - Source of truth for all HTTP API contracts
// Keep in sync with control-plane OpenAPI spec

import type { UUID, Timestamp, PaginatedResponse, ApiError } from './common.js';

// ============================================================================
// Authentication
// ============================================================================

export interface RegisterRequest {
  email: string;
  password: string; // min 12 chars, checked by zxcvbn
  totpEnabled?: boolean;
}

export interface LoginRequest {
  email: string;
  password: string;
  totpCode?: string;
  rememberMe?: boolean;
}

export interface AuthResponse {
  user: User;
  accessToken: string; // JWT, 15 min expiry
  refreshToken: string; // Opaque token, 30 days
  expiresAt: Timestamp;
}

export interface RefreshRequest {
  refreshToken: string;
}

export interface TotpSetupResponse {
  secret: string;
  qrCodeUrl: string;
  backupCodes: string[];
}

export interface TotpVerifyRequest {
  code: string;
}

// ============================================================================
// Users
// ============================================================================

export type UserRole = 'admin' | 'operator' | 'user';

export interface User {
  id: UUID;
  email: string;
  role: UserRole;
  totpEnabled: boolean;
  createdAt: Timestamp;
  lastLoginAt: Timestamp | null;
}

export interface UpdateUserRequest {
  email?: string;
  role?: UserRole; // admin only
  password?: string; // current + new
}

// ============================================================================
// Hosts
// ============================================================================

export type HostOs = 'windows' | 'linux';
export type HostArch = 'amd64' | 'arm64';
export type HostStatus = 'offline' | 'online' | 'maintenance' | 'degraded';

export interface Host {
  id: UUID;
  ownerId: UUID;
  name: string;
  os: HostOs;
  arch: HostArch;
  cpuCores: number;
  ramGb: number;
  diskGb: number;
  agentVersion: string | null;
  status: HostStatus;
  lastHeartbeatAt: Timestamp | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface HostResources {
  hostId: UUID;
  recordedAt: Timestamp;
  cpuPercent: number;
  ramPercent: number;
  diskPercent: number;
  netRxBytes: number;
  netTxBytes: number;
}

export interface RegisterHostRequest {
  name: string;
  os: HostOs;
  arch: HostArch;
  cpuCores: number;
  ramGb: number;
  diskGb: number;
}

export interface RegisterHostResponse {
  host: Host;
  agentToken: string; // Only returned once - must be saved by user
  config: AgentConfig;
}

export interface AgentConfig {
  controlPlaneUrl: string; // wss://api.soselhost.com
  hostId: UUID;
  agentToken: string;
  serverWorkdir: string; // e.g., /opt/soselhost/server or C:\SOSELHOST\server
  heartbeatIntervalSec: number; // 10
  leaseRenewalIntervalSec: number; // 10
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export interface UpdateHostRequest {
  name?: string;
  status?: HostStatus;
}

// ============================================================================
// Servers
// ============================================================================

export type ServerType = 'paper' | 'purpur' | 'vanilla';
export type ServerStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error' | 'migrating';

export interface Server {
  id: UUID;
  name: string;
  ownerId: UUID;
  minecraftVersion: string; // e.g., "1.21.1"
  serverType: ServerType;
  serverJarUrl: string | null;
  javaVersion: string; // e.g., "21"
  jvmArgs: string;
  serverProperties: Record<string, string>;
  status: ServerStatus;
  currentHostId: UUID | null;
  leaseToken: UUID | null;
  leaseExpiresAt: Timestamp | null;
  playitTunnelId: string | null;
  playitAddress: string | null; // e.g., "mc.soselhost.playit.gg:12345"
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface CreateServerRequest {
  name: string;
  minecraftVersion: string;
  serverType: ServerType;
  javaVersion?: string;
  jvmArgs?: string;
  serverProperties?: Record<string, string>;
}

export interface UpdateServerRequest {
  name?: string;
  minecraftVersion?: string;
  serverType?: ServerType;
  javaVersion?: string;
  jvmArgs?: string;
  serverProperties?: Record<string, string>;
}

export interface ServerActionRequest {
  action: 'start' | 'stop' | 'restart' | 'kill';
  force?: boolean; // For stop/kill
}

export interface ConsoleCommandRequest {
  command: string; // e.g., "say Hello", "op PlayerName"
}

export interface ConsoleCommandResponse {
  output: string;
  exitCode: number | null;
}

// ============================================================================
// Leases (Split-brain prevention)
// ============================================================================

export type LeaseStatus = 'active' | 'transferring' | 'expired' | 'revoked';

export interface Lease {
  id: UUID;
  serverId: UUID;
  hostId: UUID;
  token: UUID;
  status: LeaseStatus;
  grantedAt: Timestamp;
  expiresAt: Timestamp;
  renewedAt: Timestamp | null;
}

export interface LeaseGrantResponse {
  lease: Lease;
  serverWorkdir: string;
  backupInfo: {
    latestBackupId: UUID | null;
    latestBackupAt: Timestamp | null;
  };
}

// ============================================================================
// Backups
// ============================================================================

export type BackupStatus = 'pending' | 'uploading' | 'verified' | 'failed' | 'restoring';

export interface Backup {
  id: UUID;
  serverId: UUID;
  hostId: UUID | null;
  resticSnapshotId: string;
  sizeBytes: number;
  sha256: string;
  fileCount: number;
  worldSizeBytes: number;
  status: BackupStatus;
  createdAt: Timestamp;
  verifiedAt: Timestamp | null;
  notes: string | null;
}

export interface CreateBackupRequest {
  notes?: string;
}

export interface RestoreBackupRequest {
  backupId: UUID;
  targetHostId: UUID; // Must match current lease holder
}

export interface BackupListResponse extends PaginatedResponse<Backup> {}

// ============================================================================
// Plugins
// ============================================================================

export interface PluginAllowlistEntry {
  id: UUID;
  name: string;
  version: string;
  sourceUrl: string;
  sha256: string;
  description: string | null;
  addedBy: UUID;
  createdAt: Timestamp;
}

export interface AddPluginToAllowlistRequest {
  name: string;
  version: string;
  sourceUrl: string;
  sha256: string;
  description?: string;
}

export interface ServerPlugin {
  serverId: UUID;
  pluginId: UUID;
  enabled: boolean;
  config: Record<string, unknown>;
  installedAt: Timestamp;
}

export interface InstallPluginRequest {
  pluginId: UUID;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

export interface UpdatePluginRequest {
  enabled?: boolean;
  config?: Record<string, unknown>;
}

// ============================================================================
// Audit Logs
// ============================================================================

export interface AuditLog {
  id: number;
  timestamp: Timestamp;
  userId: UUID | null;
  hostId: UUID | null;
  serverId: UUID | null;
  action: string;
  payload: Record<string, unknown> | null;
  ip: string | null;
  result: 'success' | 'failure' | 'denied';
}

export interface AuditLogListResponse extends PaginatedResponse<AuditLog> {}

// ============================================================================
// Migration
// ============================================================================

export type MigrationStatus = 'pending' | 'preparing' | 'backing_up' | 'transferring' | 'restoring' | 'starting' | 'completed' | 'failed' | 'rolled_back';

export interface Migration {
  id: UUID;
  serverId: UUID;
  fromHostId: UUID;
  toHostId: UUID;
  backupId: UUID | null;
  status: MigrationStatus;
  progress: number; // 0-100
  currentStep: string;
  error: string | null;
  startedAt: Timestamp;
  completedAt: Timestamp | null;
}

export interface StartMigrationRequest {
  targetHostId: UUID;
}

export interface MigrationStatusResponse {
  migration: Migration;
  estimatedTimeRemainingSec: number | null;
}

// ============================================================================
// Playit.gg Tunnel
// ============================================================================

export interface TunnelInfo {
  tunnelId: string;
  address: string; // host:port
  status: 'active' | 'inactive' | 'error';
  region: string | null;
}

export interface CreateTunnelRequest {
  serverId: UUID;
  hostId: UUID;
  port: number; // 25565
}

// ============================================================================
// Dashboard / Real-time
// ============================================================================

export interface DashboardSummary {
  servers: Server[];
  hosts: Host[];
  totalPlayers: number;
  totalBackups: number;
  recentActivity: AuditLog[];
}

export interface ServerMetrics {
  serverId: UUID;
  timestamp: Timestamp;
  tps: number; // Ticks per second (20 = optimal)
  playersOnline: number;
  maxPlayers: number;
  memoryUsedMb: number;
  memoryMaxMb: number;
  cpuPercent: number;
}