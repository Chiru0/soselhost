// WebSocket Message Types - Agent ↔ Control Plane & Dashboard ↔ Control Plane

import type { UUID, Timestamp } from './common.js';

// ============================================================================
// Agent ↔ Control Plane (Persistent WebSocket)
// ============================================================================

// Base message envelope
export interface AgentMessage<T = unknown> {
  type: AgentMessageType;
  messageId: UUID;
  timestamp: Timestamp;
  payload: T;
}

export type AgentMessageType =
  | 'hello'           // Agent → Control: Initial connection
  | 'hello_ack'       // Control → Agent: Connection accepted
  | 'heartbeat'       // Agent → Control: Periodic status
  | 'heartbeat_ack'   // Control → Agent: Heartbeat acknowledged
  | 'command'         // Control → Agent: Action to perform
  | 'command_response' // Agent → Control: Command result
  | 'event'           // Agent → Control: Async event (server crash, etc.)
  | 'config_update'   // Control → Agent: Config changed
  | 'lease_grant'     // Control → Agent: New lease granted
  | 'lease_revoke'    // Control → Agent: Lease revoked
  | 'error';          // Either: Protocol error

// Hello (Agent → Control)
export interface HelloPayload {
  hostId: UUID;
  agentToken: string; // JWT or mTLS cert fingerprint
  agentVersion: string;
  os: 'windows' | 'linux';
  arch: 'amd64' | 'arm64';
  capabilities: {
    maxServers: number;
    supportedServerTypes: string[];
    hasRestic: boolean;
    hasPlayit: boolean;
  };
  resources: {
    cpuCores: number;
    ramGb: number;
    diskGb: number;
  };
}

export interface HelloAckPayload {
  sessionId: UUID;
  servers: Array<{
    serverId: UUID;
    leaseToken: UUID | null;
    workdir: string;
  }>;
  configVersion: number;
}

// Heartbeat (Agent → Control)
export interface HeartbeatPayload {
  resources: {
    cpuPercent: number;
    ramPercent: number;
    diskPercent: number;
    netRxBytes: number;
    netTxBytes: number;
  };
  servers: Array<{
    serverId: UUID;
    status: 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
    pid: number | null;
    playersOnline: number;
    tps: number;
    memoryUsedMb: number;
    uptimeSec: number;
  }>;
}

export interface HeartbeatAckPayload {
  leaseStatus: Map<UUID, 'active' | 'standby' | 'expired'>; // serverId -> status
  configVersion: number;
  commands: UUID[]; // Command IDs that need response (for reliability)
}

// Command (Control → Agent)
export interface CommandPayload {
  commandId: UUID;
  action: AgentCommandAction;
  serverId: UUID;
  leaseToken: UUID; // Must match current lease
  payload: Record<string, unknown>;
}

export type AgentCommandAction =
  | 'start_server'
  | 'stop_server'
  | 'restart_server'
  | 'kill_server'
  | 'console_command'
  | 'create_backup'
  | 'restore_backup'
  | 'download_backup'
  | 'upload_file'
  | 'delete_file'
  | 'list_files'
  | 'install_plugin'
  | 'uninstall_plugin'
  | 'update_server_properties'
  | 'health_check';

// Command Response (Agent → Control)
export interface CommandResponsePayload {
  commandId: UUID;
  status: 'ok' | 'error' | 'timeout';
  output?: string;
  exitCode?: number;
  error?: {
    code: string;
    message: string;
    recoverable: boolean;
  };
  data?: Record<string, unknown>;
}

// Event (Agent → Control)
export interface EventPayload {
  eventId: UUID;
  serverId: UUID;
  type: AgentEventType;
  data: Record<string, unknown>;
}

export type AgentEventType =
  | 'server_started'
  | 'server_stopped'
  | 'server_crashed'
  | 'server_oom'
  | 'player_joined'
  | 'player_left'
  | 'backup_completed'
  | 'backup_failed'
  | 'resource_warning'
  | 'disk_full'
  | 'network_error';

// Config Update (Control → Agent)
export interface ConfigUpdatePayload {
  configVersion: number;
  changes: Record<string, unknown>;
}

// Lease Grant (Control → Agent)
export interface LeaseGrantPayload {
  serverId: UUID;
  leaseToken: UUID;
  expiresAt: Timestamp;
  workdir: string;
  latestBackup: {
    backupId: UUID | null;
    snapshotId: string | null;
    createdAt: Timestamp | null;
  } | null;
}

// Lease Revoke (Control → Agent)
export interface LeaseRevokePayload {
  serverId: UUID;
  reason: 'migration' | 'revoked' | 'expired' | 'host_removed';
  gracePeriodSec: number; // Time to graceful shutdown
}

// Error (Either)
export interface ErrorPayload {
  code: string;
  message: string;
  fatal: boolean; // If true, agent should disconnect
}

// ============================================================================
// Dashboard ↔ Control Plane (WebSocket per server)
// ============================================================================

export interface DashboardMessage<T = unknown> {
  type: DashboardMessageType;
  messageId: UUID;
  timestamp: Timestamp;
  payload: T;
}

export type DashboardMessageType =
  | 'subscribe'           // Dashboard → Control: Subscribe to server updates
  | 'subscribe_ack'       // Control → Dashboard: Subscription confirmed
  | 'unsubscribe'         // Dashboard → Control: Unsubscribe
  | 'server_status'       // Control → Dashboard: Status update
  | 'console_line'        // Control → Dashboard: Console output line
  | 'console_batch'       // Control → Dashboard: Multiple console lines
  | 'metrics'             // Control → Dashboard: Resource metrics
  | 'player_list'         // Control → Dashboard: Player join/leave
  | 'migration_progress'  // Control → Dashboard: Migration status
  | 'command_request'     // Dashboard → Control: Send console command
  | 'command_response'    // Control → Dashboard: Command result
  | 'error';              // Either: Error

export interface SubscribePayload {
  serverId: UUID;
  includeConsole: boolean;
  includeMetrics: boolean;
  includePlayers: boolean;
  consoleTailLines: number; // 0 = no tail, -1 = all
}

export interface SubscribeAckPayload {
  serverId: UUID;
  initialState: {
    status: string;
    playersOnline: number;
    tps: number;
    memoryUsedMb: number;
    memoryMaxMb: number;
    uptimeSec: number;
    consoleTail: string[]; // Last N lines
    players: string[];
  };
}

export interface ServerStatusPayload {
  serverId: UUID;
  status: 'stopped' | 'starting' | 'running' | 'stopping' | 'error' | 'migrating';
  previousStatus: string | null;
}

export interface ConsoleLinePayload {
  serverId: UUID;
  line: string;
  timestamp: Timestamp;
  stream: 'stdout' | 'stderr' | 'system';
}

export interface ConsoleBatchPayload {
  serverId: UUID;
  lines: ConsoleLinePayload[];
}

export interface MetricsPayload {
  serverId: UUID;
  timestamp: Timestamp;
  tps: number;
  playersOnline: number;
  maxPlayers: number;
  memoryUsedMb: number;
  memoryMaxMb: number;
  cpuPercent: number;
  gcCount: number;
  gcTimeMs: number;
}

export interface PlayerListPayload {
  serverId: UUID;
  players: Array<{
    name: string;
    uuid: string;
    joinedAt: Timestamp;
    ping: number;
  }>;
}

export interface MigrationProgressPayload {
  serverId: UUID;
  migrationId: UUID;
  status: 'pending' | 'preparing' | 'backing_up' | 'transferring' | 'restoring' | 'starting' | 'completed' | 'failed' | 'rolled_back';
  progress: number; // 0-100
  currentStep: string;
  estimatedTimeRemainingSec: number | null;
}

export interface CommandRequestPayload {
  commandId: UUID;
  command: string;
}

export interface CommandResponsePayload {
  commandId: UUID;
  status: 'ok' | 'error';
  output: string;
  exitCode: number | null;
}

export interface DashboardErrorPayload {
  code: string;
  message: string;
  recoverable: boolean;
}