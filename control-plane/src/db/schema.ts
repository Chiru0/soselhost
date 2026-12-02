// Database Schema - Drizzle ORM
import { pgTable, uuid, text, integer, boolean, timestamp, jsonb, index, uniqueIndex, primaryKey, pgEnum } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Enums
export const userRoleEnum = pgEnum('user_role', ['admin', 'operator', 'user']);
export const hostOsEnum = pgEnum('host_os', ['windows', 'linux']);
export const hostArchEnum = pgEnum('host_arch', ['amd64', 'arm64']);
export const hostStatusEnum = pgEnum('host_status', ['offline', 'online', 'maintenance', 'degraded']);
export const serverTypeEnum = pgEnum('server_type', ['paper', 'purpur', 'vanilla']);
export const serverStatusEnum = pgEnum('server_status', ['stopped', 'starting', 'running', 'stopping', 'error', 'migrating']);
export const leaseStatusEnum = pgEnum('lease_status', ['active', 'transferring', 'expired', 'revoked']);
export const backupStatusEnum = pgEnum('backup_status', ['pending', 'uploading', 'verified', 'failed', 'restoring']);
export const migrationStatusEnum = pgEnum('migration_status', ['pending', 'preparing', 'backing_up', 'transferring', 'restoring', 'starting', 'completed', 'failed', 'rolled_back']);
export const auditResultEnum = pgEnum('audit_result', ['success', 'failure', 'denied']);

// Users
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: userRoleEnum('role').notNull().default('user'),
  totpSecret: text('totp_secret'),
  totpEnabled: boolean('totp_enabled').notNull().default(false),
  backupCodes: text('backup_codes').array(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
}, (table) => ({
  emailIdx: uniqueIndex('users_email_idx').on(table.email),
}));

// Sessions
export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ip: text('ip'),
  userAgent: text('user_agent'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  userIdIdx: index('sessions_user_id_idx').on(table.userId),
  expiresAtIdx: index('sessions_expires_at_idx').on(table.expiresAt),
}));

// Hosts
export const hosts = pgTable('hosts', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  os: hostOsEnum('os').notNull(),
  arch: hostArchEnum('arch').notNull(),
  cpuCores: integer('cpu_cores').notNull(),
  ramGb: integer('ram_gb').notNull(),
  diskGb: integer('disk_gb').notNull(),
  agentVersion: text('agent_version'),
  agentTokenHash: text('agent_token_hash').notNull().unique(),
  status: hostStatusEnum('status').notNull().default('offline'),
  lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  ownerIdIdx: index('hosts_owner_id_idx').on(table.ownerId),
  statusIdx: index('hosts_status_idx').on(table.status),
  agentTokenHashIdx: uniqueIndex('hosts_agent_token_hash_idx').on(table.agentTokenHash),
}));

// Host Resources (time-series)
export const hostResources = pgTable('host_resources', {
  hostId: uuid('host_id').notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  cpuPercent: integer('cpu_percent').notNull(), // 0-10000 (2 decimal places)
  ramPercent: integer('ram_percent').notNull(),
  diskPercent: integer('disk_percent').notNull(),
  netRxBytes: bigint('net_rx_bytes', { mode: 'number' }).notNull(),
  netTxBytes: bigint('net_tx_bytes', { mode: 'number' }).notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.hostId, table.recordedAt] }),
  recordedAtIdx: index('host_resources_recorded_at_idx').on(table.recordedAt),
}));

// Servers
export const servers = pgTable('servers', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  minecraftVersion: text('minecraft_version').notNull(),
  serverType: serverTypeEnum('server_type').notNull().default('paper'),
  serverJarUrl: text('server_jar_url'),
  javaVersion: text('java_version').notNull().default('21'),
  jvmArgs: text('jvm_args').notNull().default('-Xms2G -Xmx4G -XX:+UseG1GC'),
  serverProperties: jsonb('server_properties').notNull().default({}),
  status: serverStatusEnum('status').notNull().default('stopped'),
  currentHostId: uuid('current_host_id').references(() => hosts.id, { onDelete: 'set null' }),
  leaseToken: uuid('lease_token'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  playitTunnelId: text('playit_tunnel_id'),
  playitAddress: text('playit_address'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  ownerIdIdx: index('servers_owner_id_idx').on(table.ownerId),
  currentHostIdIdx: index('servers_current_host_id_idx').on(table.currentHostId),
  statusIdx: index('servers_status_idx').on(table.status),
}));

// Leases (Split-brain prevention)
export const leases = pgTable('leases', {
  id: uuid('id').primaryKey().defaultRandom(),
  serverId: uuid('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
  hostId: uuid('host_id').notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  token: uuid('token').notNull().defaultRandom(),
  status: leaseStatusEnum('status').notNull().default('active'),
  grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  renewedAt: timestamp('renewed_at', { withTimezone: true }),
}, (table) => ({
  serverIdStatusIdx: uniqueIndex('leases_server_id_status_idx')
    .on(table.serverId)
    .where(sql`${table.status} IN ('active', 'transferring')`),
  hostIdIdx: index('leases_host_id_idx').on(table.hostId),
  expiresAtIdx: index('leases_expires_at_idx').on(table.expiresAt),
}));

// Backups
export const backups = pgTable('backups', {
  id: uuid('id').primaryKey().defaultRandom(),
  serverId: uuid('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
  hostId: uuid('host_id').references(() => hosts.id, { onDelete: 'set null' }),
  resticSnapshotId: text('restic_snapshot_id').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  sha256: text('sha256').notNull(),
  fileCount: integer('file_count'),
  worldSizeBytes: bigint('world_size_bytes', { mode: 'number' }),
  status: backupStatusEnum('status').notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  notes: text('notes'),
}, (table) => ({
  serverIdCreatedAtIdx: index('backups_server_id_created_at_idx').on(table.serverId, table.createdAt),
  resticSnapshotIdIdx: uniqueIndex('backups_restic_snapshot_id_idx').on(table.resticSnapshotId),
  statusIdx: index('backups_status_idx').on(table.status),
}));

// Plugin Allowlist
export const pluginAllowlist = pgTable('plugin_allowlist', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  version: text('version').notNull(),
  sourceUrl: text('source_url').notNull(),
  sha256: text('sha256').notNull(),
  description: text('description'),
  addedBy: uuid('added_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  nameVersionIdx: uniqueIndex('plugin_allowlist_name_version_idx').on(table.name, table.version),
  addedByIdx: index('plugin_allowlist_added_by_idx').on(table.addedBy),
}));

// Server Plugins (installed plugins)
export const serverPlugins = pgTable('server_plugins', {
  serverId: uuid('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
  pluginId: uuid('plugin_id').notNull().references(() => pluginAllowlist.id, { onDelete: 'restrict' }),
  enabled: boolean('enabled').notNull().default(true),
  config: jsonb('config').notNull().default({}),
  installedAt: timestamp('installed_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.serverId, table.pluginId] }),
  serverIdIdx: index('server_plugins_server_id_idx').on(table.serverId),
  pluginIdIdx: index('server_plugins_plugin_id_idx').on(table.pluginId),
}));

// Audit Logs (append-only)
export const auditLogs = pgTable('audit_logs', {
  id: serial('id').primaryKey(),
  timestamp: timestamp('timestamp', { withTimezone: true }).notNull().defaultNow(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  hostId: uuid('host_id').references(() => hosts.id, { onDelete: 'set null' }),
  serverId: uuid('server_id').references(() => servers.id, { onDelete: 'set null' }),
  action: text('action').notNull(),
  payload: jsonb('payload'),
  ip: text('ip'),
  result: auditResultEnum('result').notNull(),
}, (table) => ({
  timestampIdx: index('audit_logs_timestamp_idx').on(table.timestamp),
  userIdIdx: index('audit_logs_user_id_idx').on(table.userId),
  hostIdIdx: index('audit_logs_host_id_idx').on(table.hostId),
  serverIdIdx: index('audit_logs_server_id_idx').on(table.serverId),
  serverIdTimestampIdx: index('audit_logs_server_id_timestamp_idx').on(table.serverId, table.timestamp),
}));

// Migrations
export const migrations = pgTable('migrations', {
  id: uuid('id').primaryKey().defaultRandom(),
  serverId: uuid('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
  fromHostId: uuid('from_host_id').notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  toHostId: uuid('to_host_id').notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  backupId: uuid('backup_id').references(() => backups.id, { onDelete: 'set null' }),
  status: migrationStatusEnum('status').notNull().default('pending'),
  progress: integer('progress').notNull().default(0), // 0-100
  currentStep: text('current_step').notNull().default(''),
  error: text('error'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, (table) => ({
  serverIdIdx: index('migrations_server_id_idx').on(table.serverId),
  statusIdx: index('migrations_status_idx').on(table.status),
}));

// Type exports for Drizzle
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type Host = typeof hosts.$inferSelect;
export type NewHost = typeof hosts.$inferInsert;
export type HostResource = typeof hostResources.$inferSelect;
export type NewHostResource = typeof hostResources.$inferInsert;
export type Server = typeof servers.$inferSelect;
export type NewServer = typeof servers.$inferInsert;
export type Lease = typeof leases.$inferSelect;
export type NewLease = typeof leases.$inferInsert;
export type Backup = typeof backups.$inferSelect;
export type NewBackup = typeof backups.$inferInsert;
export type PluginAllowlistEntry = typeof pluginAllowlist.$inferSelect;
export type NewPluginAllowlistEntry = typeof pluginAllowlist.$inferInsert;
export type ServerPlugin = typeof serverPlugins.$inferSelect;
export type NewServerPlugin = typeof serverPlugins.$inferInsert;
export type AuditLog = typeof auditLogs.$inferSelect;
export type NewAuditLog = typeof auditLogs.$inferInsert;
export type Migration = typeof migrations.$inferSelect;
export type NewMigration = typeof migrations.$inferInsert;