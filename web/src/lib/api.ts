import axios, { AxiosError, AxiosInstance, InternalAxiosRequestConfig } from 'axios';
import { getSession, signOut } from 'next-auth/react';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8787';

class ApiClient {
  private client: AxiosInstance;

  constructor() {
    this.client = axios.create({
      baseURL: `${API_URL}/api/v1`,
      headers: {
        'Content-Type': 'application/json',
      },
      withCredentials: true,
    });

    // Request interceptor for auth
    this.client.interceptors.request.use(
      async (config: InternalAxiosRequestConfig) => {
        const session = await getSession();
        if (session?.accessToken) {
          config.headers.Authorization = `Bearer ${session.accessToken}`;
        }
        return config;
      },
      (error) => Promise.reject(error)
    );

    // Response interceptor for token refresh
    this.client.interceptors.response.use(
      (response) => response,
      async (error: AxiosError) => {
        const originalRequest = error.config as InternalAxiosRequestConfig & { _retry?: boolean };

        if (error.response?.status === 401 && !originalRequest._retry) {
          originalRequest._retry = true;

          try {
            const session = await getSession();
            if (session?.refreshToken) {
              const response = await axios.post(`${API_URL}/api/v1/auth/refresh`, {
                refreshToken: session.refreshToken,
              });

              const { accessToken, refreshToken } = response.data;
              // Update session (this triggers a re-render via next-auth)
              // The new tokens will be picked up by the next request

              // Retry original request
              originalRequest.headers.Authorization = `Bearer ${accessToken}`;
              return this.client(originalRequest);
            }
          } catch {
            // Refresh failed - sign out
            await signOut({ callbackUrl: '/login' });
          }
        }

        return Promise.reject(error);
      }
    );
  }

  // Auth
  async register(data: { email: string; password: string; totpEnabled?: boolean }) {
    return this.client.post('/auth/register', data);
  }

  async login(data: { email: string; password: string; totpCode?: string; rememberMe?: boolean }) {
    return this.client.post('/auth/login', data);
  }

  async logout() {
    return this.client.post('/auth/logout');
  }

  async refresh(refreshToken: string) {
    return this.client.post('/auth/refresh', { refreshToken });
  }

  async getMe() {
    return this.client.get('/auth/me');
  }

  async setupTotp() {
    return this.client.post('/auth/totp/setup');
  }

  async enableTotp(code: string) {
    return this.client.post('/auth/totp/enable', { code });
  }

  async disableTotp(code: string) {
    return this.client.post('/auth/totp/disable', { code });
  }

  // Hosts
  async getHosts(params?: { page?: number; pageSize?: number; status?: string; ownerOnly?: boolean }) {
    return this.client.get('/hosts', { params });
  }

  async getHost(hostId: string) {
    return this.client.get(`/hosts/${hostId}`);
  }

  async registerHost(data: {
    name: string;
    os: 'windows' | 'linux';
    arch: 'amd64' | 'arm64';
    cpuCores: number;
    ramGb: number;
    diskGb: number;
  }) {
    return this.client.post('/hosts', data);
  }

  async updateHost(hostId: string, data: { name?: string; status?: string }) {
    return this.client.patch(`/hosts/${hostId}`, data);
  }

  async deleteHost(hostId: string) {
    return this.client.delete(`/hosts/${hostId}`);
  }

  async getHostResources(hostId: string, hours?: number) {
    return this.client.get(`/hosts/${hostId}/resources`, { params: { hours } });
  }

  // Servers
  async getServers(params?: { page?: number; pageSize?: number; status?: string; ownerOnly?: boolean }) {
    return this.client.get('/servers', { params });
  }

  async getServer(serverId: string) {
    return this.client.get(`/servers/${serverId}`);
  }

  async createServer(data: {
    name: string;
    minecraftVersion: string;
    serverType: 'paper' | 'purpur' | 'vanilla';
    javaVersion?: string;
    jvmArgs?: string;
    serverProperties?: Record<string, string>;
  }) {
    return this.client.post('/servers', data);
  }

  async updateServer(serverId: string, data: {
    name?: string;
    minecraftVersion?: string;
    serverType?: 'paper' | 'purpur' | 'vanilla';
    javaVersion?: string;
    jvmArgs?: string;
    serverProperties?: Record<string, string>;
  }) {
    return this.client.patch(`/servers/${serverId}`, data);
  }

  async deleteServer(serverId: string) {
    return this.client.delete(`/servers/${serverId}`);
  }

  async serverAction(serverId: string, action: 'start' | 'stop' | 'restart' | 'kill', force?: boolean) {
    return this.client.post(`/servers/${serverId}/action`, { action, force });
  }

  async sendConsoleCommand(serverId: string, command: string) {
    return this.client.post(`/servers/${serverId}/console`, { command });
  }

  async getServerProperties(serverId: string) {
    return this.client.get(`/servers/${serverId}/properties`);
  }

  async updateServerProperties(serverId: string, properties: Record<string, string>) {
    return this.client.patch(`/servers/${serverId}/properties`, properties);
  }

  // Backups
  async getBackups(serverId: string, params?: { page?: number; pageSize?: number; status?: string }) {
    return this.client.get(`/backups/server/${serverId}`, { params });
  }

  async getBackup(backupId: string) {
    return this.client.get(`/backups/${backupId}`);
  }

  async createBackup(serverId: string, notes?: string) {
    return this.client.post(`/backups/server/${serverId}`, { notes });
  }

  async restoreBackup(backupId: string, targetHostId: string) {
    return this.client.post(`/backups/${backupId}/restore`, { targetHostId });
  }

  async downloadBackup(backupId: string) {
    return this.client.get(`/backups/${backupId}/download`);
  }

  async deleteBackup(backupId: string) {
    return this.client.delete(`/backups/${backupId}`);
  }

  // Plugins
  async getPluginAllowlist(params?: { page?: number; pageSize?: number }) {
    return this.client.get('/plugins/allowlist', { params });
  }

  async addToAllowlist(data: {
    name: string;
    version: string;
    sourceUrl: string;
    sha256: string;
    description?: string;
  }) {
    return this.client.post('/plugins/allowlist', data);
  }

  async getAllowlistEntry(pluginId: string) {
    return this.client.get(`/plugins/allowlist/${pluginId}`);
  }

  async deleteFromAllowlist(pluginId: string) {
    return this.client.delete(`/plugins/allowlist/${pluginId}`);
  }

  async getServerPlugins(serverId: string) {
    return this.client.get(`/plugins/server/${serverId}`);
  }

  async installPlugin(serverId: string, data: { pluginId: string; enabled?: boolean; config?: Record<string, unknown> }) {
    return this.client.post(`/plugins/server/${serverId}`, data);
  }

  async updateServerPlugin(serverId: string, pluginId: string, data: { enabled?: boolean; config?: Record<string, unknown> }) {
    return this.client.patch(`/plugins/server/${serverId}/${pluginId}`, data);
  }

  async uninstallPlugin(serverId: string, pluginId: string) {
    return this.client.delete(`/plugins/server/${serverId}/${pluginId}`);
  }

  // Migrations
  async getMigrations(serverId: string, params?: { page?: number; pageSize?: number }) {
    return this.client.get(`/migrations/server/${serverId}`, { params });
  }

  async getMigration(migrationId: string) {
    return this.client.get(`/migrations/${migrationId}`);
  }

  async startMigration(serverId: string, targetHostId: string) {
    return this.client.post(`/migrations/server/${serverId}`, { targetHostId });
  }

  async getMigrationStatus(migrationId: string) {
    return this.client.get(`/migrations/${migrationId}/status`);
  }

  async cancelMigration(migrationId: string) {
    return this.client.post(`/migrations/${migrationId}/cancel`);
  }

  // Tunnels
  async getTunnel(serverId: string) {
    return this.client.get(`/tunnels/server/${serverId}`);
  }

  async createTunnel(serverId: string) {
    return this.client.post(`/tunnels/server/${serverId}`);
  }

  async deleteTunnel(serverId: string) {
    return this.client.delete(`/tunnels/server/${serverId}`);
  }

  // Audit
  async getAuditLogs(params?: {
    page?: number;
    pageSize?: number;
    userId?: string;
    hostId?: string;
    serverId?: string;
    action?: string;
    result?: string;
    startDate?: string;
    endDate?: string;
  }) {
    return this.client.get('/audit', { params });
  }

  async getAuditLog(logId: number) {
    return this.client.get(`/audit/${logId}`);
  }

  async exportAuditLogs(params?: { serverId?: string; startDate?: string; endDate?: string; limit?: number }) {
    return this.client.get('/audit/export/csv', { params, responseType: 'blob' });
  }

  // Health
  async health() {
    return this.client.get('/health');
  }

  async healthDetail() {
    return this.client.get('/health/detail');
  }
}

export const api = new ApiClient();

// Type-safe API response helper
export async function apiCall<T>(promise: Promise<{ data: T }>): Promise<T> {
  const response = await promise;
  return response.data;
}