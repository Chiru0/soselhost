// Agent Session Durable Object - Manages persistent WebSocket connection to Host Agent
import { DurableObject } from 'cloudflare:workers';
import { randomUUID } from 'crypto';
import type { CloudflareBindings, HostStatus, ServerStatus, CommandResult } from '../types/env.js';

interface AgentConnection {
  websocket: WebSocket;
  hostId: string;
  connectedAt: number;
  lastHeartbeat: number;
  servers: Map<string, ServerStatus>;
  pendingCommands: Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timeout: NodeJS.Timeout }>;
}

export class AgentSession extends DurableObject<CloudflareBindings> {
  private connections: Map<string, AgentConnection> = new Map();
  private heartbeatInterval: NodeJS.Timeout | null = null;

  constructor(ctx: DurableObjectState, env: CloudflareBindings) {
    super(ctx, env);
    this.startHeartbeat();
  }

  private startHeartbeat() {
    this.heartbeatInterval = setInterval(() => this.checkHeartbeats(), 15000);
  }

  private checkHeartbeats() {
    const now = Date.now();
    for (const [hostId, conn] of this.connections) {
      if (now - conn.lastHeartbeat > 45000) { // 45 seconds = 3 missed heartbeats
        console.log(`[AgentSession] Host ${hostId} heartbeat timeout`);
        this.handleDisconnect(hostId, 'heartbeat_timeout');
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // WebSocket upgrade from Agent
    if (request.headers.get('Upgrade') === 'websocket') {
      return this.handleWebSocketUpgrade(request);
    }

    // Internal API calls from other Workers
    if (path === '/agent/command') {
      return this.handleCommand(request);
    }

    if (path === '/agent/status') {
      return this.handleStatusRequest(request);
    }

    return new Response('Not found', { status: 404 });
  }

  private async handleWebSocketUpgrade(request: Request): Promise<Response> {
    const hostId = request.headers.get('X-Host-Id');
    if (!hostId) {
      return new Response('Missing X-Host-Id header', { status: 400 });
    }

    const webSocketPair = new WebSocketPair();
    const [client, server] = Object.values(webSocketPair);

    server.accept();

    const connection: AgentConnection = {
      websocket: server,
      hostId,
      connectedAt: Date.now(),
      lastHeartbeat: Date.now(),
      servers: new Map(),
      pendingCommands: new Map(),
    };

    this.connections.set(hostId, connection);

    server.addEventListener('message', (event) => this.handleMessage(hostId, event.data));
    server.addEventListener('close', () => this.handleDisconnect(hostId, 'closed'));
    server.addEventListener('error', (err) => this.handleDisconnect(hostId, `error: ${err.message}`));

    // Send hello ack
    this.sendToAgent(hostId, {
      type: 'hello_ack',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        sessionId: randomUUID(),
        servers: [],
        configVersion: 1,
      },
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private handleMessage(hostId: string, data: string) {
    const connection = this.connections.get(hostId);
    if (!connection) return;

    try {
      const message = JSON.parse(data);
      connection.lastHeartbeat = Date.now();

      switch (message.type) {
        case 'hello':
          this.handleHello(hostId, message.payload);
          break;
        case 'heartbeat':
          this.handleHeartbeat(hostId, message.payload);
          break;
        case 'command_response':
          this.handleCommandResponse(hostId, message.payload);
          break;
        case 'event':
          this.handleEvent(hostId, message.payload);
          break;
        default:
          console.warn(`[AgentSession] Unknown message type: ${message.type}`);
      }
    } catch (err) {
      console.error(`[AgentSession] Error parsing message from ${hostId}:`, err);
    }
  }

  private handleHello(hostId: string, payload: unknown) {
    const connection = this.connections.get(hostId);
    if (!connection) return;

    const hello = payload as {
      hostId: string;
      agentVersion: string;
      os: 'windows' | 'linux';
      arch: 'amd64' | 'arm64';
      capabilities: { maxServers: number; supportedServerTypes: string[]; hasRestic: boolean; hasPlayit: boolean };
      resources: { cpuCores: number; ramGb: number; diskGb: number };
    };

    console.log(`[AgentSession] Host ${hostId} connected: ${hello.agentVersion} on ${hello.os}/${hello.arch}`);

    // Update host status in database (async, don't wait)
    this.updateHostStatus(hostId, 'online').catch(console.error);
  }

  private handleHeartbeat(hostId: string, payload: unknown) {
    const connection = this.connections.get(hostId);
    if (!connection) return;

    const heartbeat = payload as {
      resources: { cpuPercent: number; ramPercent: number; diskPercent: number; netRxBytes: number; netTxBytes: number };
      servers: Array<{ serverId: string; status: string; pid: number | null; playersOnline: number; tps: number; memoryUsedMb: number; uptimeSec: number }>;
    };

    // Update server statuses
    for (const s of heartbeat.servers) {
      connection.servers.set(s.serverId, {
        serverId: s.serverId,
        status: s.status as ServerStatus['status'],
        pid: s.pid,
        playersOnline: s.playersOnline,
        tps: s.tps,
        memoryUsedMb: s.memoryUsedMb,
        uptimeSec: s.uptimeSec,
      });
    }

    // Send heartbeat ack with lease status
    this.sendToAgent(hostId, {
      type: 'heartbeat_ack',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        leaseStatus: {}, // Would be populated from database
        configVersion: 1,
        commands: [],
      },
    });

    // Broadcast to dashboard subscribers
    this.broadcastServerMetrics(heartbeat.servers).catch(console.error);
  }

  private handleCommandResponse(hostId: string, payload: unknown) {
    const connection = this.connections.get(hostId);
    if (!connection) return;

    const response = payload as {
      commandId: string;
      status: 'ok' | 'error' | 'timeout';
      output?: string;
      exitCode?: number;
      error?: { code: string; message: string; recoverable: boolean };
      data?: Record<string, unknown>;
    };

    const pending = connection.pendingCommands.get(response.commandId);
    if (pending) {
      clearTimeout(pending.timeout);
      connection.pendingCommands.delete(response.commandId);

      if (response.status === 'ok') {
        pending.resolve({ output: response.output, exitCode: response.exitCode, data: response.data });
      } else {
        pending.reject(new Error(response.error?.message || 'Command failed'));
      }
    }
  }

  private handleEvent(hostId: string, payload: unknown) {
    const event = payload as {
      eventId: string;
      serverId: string;
      type: string;
      data: Record<string, unknown>;
    };

    console.log(`[AgentSession] Event from ${hostId}: ${event.type} for server ${event.serverId}`);

    // Forward to ServerConsole Durable Object for dashboard broadcast
    this.forwardEventToConsole(event.serverId, event).catch(console.error);
  }

  private async handleDisconnect(hostId: string, reason: string) {
    const connection = this.connections.get(hostId);
    if (!connection) return;

    console.log(`[AgentSession] Host ${hostId} disconnected: ${reason}`);

    // Reject pending commands
    for (const [, pending] of connection.pendingCommands) {
      clearTimeout(pending.timeout);
      pending.reject(new Error(`Agent disconnected: ${reason}`));
    }

    this.connections.delete(hostId);

    // Update host status
    await this.updateHostStatus(hostId, 'offline').catch(console.error);

    // Notify ServerConsole DOs about disconnection
    for (const serverId of connection.servers.keys()) {
      await this.forwardEventToConsole(serverId, {
        eventId: randomUUID(),
        serverId,
        type: 'agent_disconnected',
        data: { hostId, reason },
      }).catch(console.error);
    }
  }

  private async handleCommand(request: Request): Promise<Response> {
    const body = await request.json() as {
      type: 'command';
      messageId: string;
      timestamp: string;
      payload: {
        commandId: string;
        action: string;
        serverId: string;
        leaseToken: string;
        payload: Record<string, unknown>;
      };
    };

    const hostId = request.headers.get('X-Host-Id');
    if (!hostId) {
      return new Response(JSON.stringify({ error: 'Missing X-Host-Id' }), { status: 400 });
    }

    const connection = this.connections.get(hostId);
    if (!connection) {
      return new Response(JSON.stringify({ error: 'Host not connected' }), { status: 503 });
    }

    // Verify lease token matches server's current lease
    // (In production, check against database)

    // Send command to agent
    const sent = this.sendToAgent(hostId, body);
    if (!sent) {
      return new Response(JSON.stringify({ error: 'Failed to send command' }), { status: 500 });
    }

    // Wait for response with timeout
    const timeout = 30000; // 30 seconds
    const result = await new Promise<{ output: string; exitCode: number | null; data?: Record<string, unknown> }>((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pendingCommands.delete(body.payload.commandId);
        reject(new Error('Command timeout'));
      }, timeout);

      connection.pendingCommands.set(body.payload.commandId, { resolve, reject, timeout: timer });
    });

    return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
  }

  private handleStatusRequest(request: Request): Response {
    const hostId = request.headers.get('X-Host-Id');
    if (!hostId) {
      return new Response(JSON.stringify({ error: 'Missing X-Host-Id' }), { status: 400 });
    }

    const connection = this.connections.get(hostId);
    if (!connection) {
      return new Response(JSON.stringify({ status: 'offline' }), { status: 200 });
    }

    const status: HostStatus = {
      hostId,
      status: 'online',
      lastHeartbeat: connection.lastHeartbeat,
      resources: { cpuPercent: 0, ramPercent: 0, diskPercent: 0 },
      servers: Array.from(connection.servers.values()),
    };

    return new Response(JSON.stringify(status), { headers: { 'Content-Type': 'application/json' } });
  }

  private sendToAgent(hostId: string, message: unknown): boolean {
    const connection = this.connections.get(hostId);
    if (!connection || connection.websocket.readyState !== WebSocket.OPEN) {
      return false;
    }

    try {
      connection.websocket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private async updateHostStatus(hostId: string, status: 'online' | 'offline' | 'degraded') {
    // Call back to control plane API to update host status
    // This would use a service binding or direct fetch
  }

  private async broadcastServerMetrics(servers: Array<{ serverId: string; playersOnline: number; tps: number; memoryUsedMb: number; uptimeSec: number }>) {
    for (const s of servers) {
      const id = this.env.SERVER_CONSOLE.idFromName(s.serverId);
      const stub = this.env.SERVER_CONSOLE.get(id);
      await stub.fetch('https://internal/console/metrics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: s.serverId,
          playersOnline: s.playersOnline,
          tps: s.tps,
          memoryUsedMb: s.memoryUsedMb,
          uptimeSec: s.uptimeSec,
        }),
      }).catch(() => {}); // Ignore if no subscribers
    }
  }

  private async forwardEventToConsole(serverId: string, event: unknown) {
    const id = this.env.SERVER_CONSOLE.idFromName(serverId);
    const stub = this.env.SERVER_CONSOLE.get(id);
    await stub.fetch('https://internal/console/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    }).catch(() => {});
  }

  // Public methods for other Workers to call
  async connectAgent(hostId: string, websocket: WebSocket): Promise<void> {
    // Not used - WebSocket upgrade handled in fetch()
  }

  async disconnectAgent(hostId: string): Promise<void> {
    const connection = this.connections.get(hostId);
    if (connection) {
      connection.websocket.close(1000, 'Server initiated disconnect');
    }
  }

  async sendCommand(hostId: string, command: unknown): Promise<unknown> {
    // Used by REST API to send commands
    const request = new Request('https://internal/agent/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Id': hostId },
      body: JSON.stringify(command),
    });
    const response = await this.fetch(request);
    return response.json();
  }

  async getHostStatus(hostId: string): Promise<HostStatus> {
    const request = new Request('https://internal/agent/status', {
      headers: { 'X-Host-Id': hostId },
    });
    const response = await this.fetch(request);
    return response.json();
  }
}