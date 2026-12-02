// Server Console Durable Object - Manages WebSocket connections for dashboard real-time console
import { DurableObject } from 'cloudflare:workers';
import { randomUUID } from 'crypto';
import type { CloudflareBindings } from '../types/env.js';

interface DashboardConnection {
  websocket: WebSocket;
  userId: string;
  serverId: string;
  includeConsole: boolean;
  includeMetrics: boolean;
  includePlayers: boolean;
  connectedAt: number;
}

interface ServerState {
  serverId: string;
  status: 'stopped' | 'starting' | 'running' | 'stopping' | 'error' | 'migrating';
  playersOnline: number;
  tps: number;
  memoryUsedMb: number;
  memoryMaxMb: number;
  uptimeSec: number;
  consoleBuffer: string[]; // Ring buffer of recent lines
  players: Array<{ name: string; uuid: string; joinedAt: number; ping: number }>;
  lastMetrics: number;
}

export class ServerConsole extends DurableObject<CloudflareBindings> {
  private connections: Map<string, DashboardConnection> = new Map(); // connectionId -> connection
  private serverState: ServerState;
  private consoleBufferSize = 1000;

  constructor(ctx: DurableObjectState, env: CloudflareBindings) {
    super(ctx, env);
    this.serverState = {
      serverId: ctx.id.toString(),
      status: 'stopped',
      playersOnline: 0,
      tps: 20,
      memoryUsedMb: 0,
      memoryMaxMb: 0,
      uptimeSec: 0,
      consoleBuffer: [],
      players: [],
      lastMetrics: 0,
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // WebSocket upgrade from Dashboard
    if (request.headers.get('Upgrade') === 'websocket') {
      return this.handleWebSocketUpgrade(request);
    }

    // Internal API from AgentSession
    if (path === '/console/metrics') {
      return this.handleMetrics(request);
    }

    if (path === '/console/event') {
      return this.handleEvent(request);
    }

    if (path === '/console/command') {
      return this.handleCommand(request);
    }

    return new Response('Not found', { status: 404 });
  }

  private async handleWebSocketUpgrade(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const serverId = request.headers.get('X-Server-Id');
    const userId = request.headers.get('X-User-Id');

    if (!serverId || !userId) {
      return new Response('Missing required headers', { status: 400 });
    }

    // Parse query params
    const includeConsole = url.searchParams.get('includeConsole') !== 'false';
    const includeMetrics = url.searchParams.get('includeMetrics') !== 'false';
    const includePlayers = url.searchParams.get('includePlayers') !== 'false';
    const consoleTailLines = parseInt(url.searchParams.get('consoleTailLines') || '100');

    const webSocketPair = new WebSocketPair();
    const [client, server] = Object.values(webSocketPair);

    server.accept();

    const connectionId = randomUUID();
    const connection: DashboardConnection = {
      websocket: server,
      userId,
      serverId,
      includeConsole,
      includeMetrics,
      includePlayers,
      connectedAt: Date.now(),
    };

    this.connections.set(connectionId, connection);

    server.addEventListener('message', (event) => this.handleDashboardMessage(connectionId, event.data));
    server.addEventListener('close', () => this.handleDisconnect(connectionId));
    server.addEventListener('error', (err) => {
      console.error(`[ServerConsole] WebSocket error for ${connectionId}:`, err);
      this.handleDisconnect(connectionId);
    });

    // Send initial state
    this.sendToConnection(connectionId, {
      type: 'subscribe_ack',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        serverId,
        initialState: {
          status: this.serverState.status,
          playersOnline: this.serverState.playersOnline,
          tps: this.serverState.tps,
          memoryUsedMb: this.serverState.memoryUsedMb,
          memoryMaxMb: this.serverState.memoryMaxMb,
          uptimeSec: this.serverState.uptimeSec,
          consoleTail: this.serverState.consoleBuffer.slice(-consoleTailLines),
          players: this.serverState.players,
        },
      },
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private handleDashboardMessage(connectionId: string, data: string) {
    const connection = this.connections.get(connectionId);
    if (!connection) return;

    try {
      const message = JSON.parse(data);

      switch (message.type) {
        case 'command_request':
          this.handleCommandRequest(connectionId, message.payload);
          break;
        case 'unsubscribe':
          this.handleDisconnect(connectionId);
          break;
        default:
          console.warn(`[ServerConsole] Unknown dashboard message: ${message.type}`);
      }
    } catch (err) {
      console.error(`[ServerConsole] Error parsing dashboard message:`, err);
    }
  }

  private handleCommandRequest(connectionId: string, payload: { commandId: string; command: string }) {
    const connection = this.connections.get(connectionId);
    if (!connection) return;

    // Forward to agent via AGENT_SESSION DO
    // This would need the server's current host
    // For now, we'll send back a response via the REST API path
    // In practice, the dashboard should use REST API for commands
    this.sendToConnection(connectionId, {
      type: 'command_response',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        commandId: payload.commandId,
        status: 'error',
        output: 'Use REST API for console commands',
        exitCode: -1,
      },
    });
  }

  private handleDisconnect(connectionId: string) {
    this.connections.delete(connectionId);
  }

  private async handleMetrics(request: Request): Promise<Response> {
    const body = await request.json() as {
      serverId: string;
      playersOnline: number;
      tps: number;
      memoryUsedMb: number;
      uptimeSec: number;
    };

    this.serverState.playersOnline = body.playersOnline;
    this.serverState.tps = body.tps;
    this.serverState.memoryUsedMb = body.memoryUsedMb;
    this.serverState.uptimeSec = body.uptimeSec;
    this.serverState.lastMetrics = Date.now();

    // Broadcast to subscribed dashboards
    this.broadcast({
      type: 'metrics',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        serverId: body.serverId,
        timestamp: new Date().toISOString(),
        tps: body.tps,
        playersOnline: body.playersOnline,
        maxPlayers: 100, // Would come from server properties
        memoryUsedMb: body.memoryUsedMb,
        memoryMaxMb: this.serverState.memoryMaxMb,
        cpuPercent: 0, // Would come from agent
        gcCount: 0,
        gcTimeMs: 0,
      },
    }, { includeMetrics: true });

    return new Response('OK');
  }

  private async handleEvent(request: Request): Promise<Response> {
    const body = await request.json() as {
      eventId: string;
      serverId: string;
      type: string;
      data: Record<string, unknown>;
    };

    switch (body.type) {
      case 'server_started':
        this.serverState.status = 'running';
        this.broadcastStatusChange('running', 'starting');
        break;
      case 'server_stopped':
        this.serverState.status = 'stopped';
        this.broadcastStatusChange('stopped', 'running');
        break;
      case 'server_crashed':
      case 'server_oom':
        this.serverState.status = 'error';
        this.broadcastStatusChange('error', 'running');
        break;
      case 'player_joined':
        this.handlePlayerJoined(body.data);
        break;
      case 'player_left':
        this.handlePlayerLeft(body.data);
        break;
      case 'console_line':
        this.handleConsoleLine(body.data);
        break;
      case 'agent_disconnected':
        this.handleAgentDisconnected(body.data);
        break;
    }

    return new Response('OK');
  }

  private async handleCommand(request: Request): Promise<Response> {
    // Used by REST API to send console commands
    const body = await request.json() as { command: string; commandId: string };
    // Forward to agent - would need host info
    return new Response(JSON.stringify({ output: '', exitCode: 0 }), { headers: { 'Content-Type': 'application/json' } });
  }

  private handleConsoleLine(data: { line: string; timestamp: string; stream: 'stdout' | 'stderr' | 'system' }) {
    // Add to buffer
    this.serverState.consoleBuffer.push(JSON.stringify(data));
    if (this.serverState.consoleBuffer.length > this.consoleBufferSize) {
      this.serverState.consoleBuffer.shift();
    }

    // Broadcast to consoles
    this.broadcast({
      type: 'console_line',
      messageId: randomUUID(),
      timestamp: data.timestamp,
      payload: {
        serverId: this.serverState.serverId,
        line: data.line,
        timestamp: data.timestamp,
        stream: data.stream,
      },
    }, { includeConsole: true });
  }

  private handlePlayerJoined(data: { name: string; uuid: string; ping: number }) {
    const player = {
      name: data.name,
      uuid: data.uuid,
      joinedAt: Date.now(),
      ping: data.ping,
    };
    this.serverState.players.push(player);
    this.serverState.playersOnline = this.serverState.players.length;

    this.broadcast({
      type: 'player_list',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        serverId: this.serverState.serverId,
        players: this.serverState.players,
      },
    }, { includePlayers: true });
  }

  private handlePlayerLeft(data: { name: string; uuid: string }) {
    this.serverState.players = this.serverState.players.filter(p => p.uuid !== data.uuid);
    this.serverState.playersOnline = this.serverState.players.length;

    this.broadcast({
      type: 'player_list',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        serverId: this.serverState.serverId,
        players: this.serverState.players,
      },
    }, { includePlayers: true });
  }

  private handleAgentDisconnected(data: { hostId: string; reason: string }) {
    this.broadcast({
      type: 'error',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        code: 'AGENT_DISCONNECTED',
        message: `Host agent disconnected: ${data.reason}`,
        recoverable: true,
      },
    }, {});
  }

  private broadcastStatusChange(newStatus: ServerState['status'], previousStatus: ServerState['status']) {
    this.serverState.status = newStatus;
    this.broadcast({
      type: 'server_status',
      messageId: randomUUID(),
      timestamp: new Date().toISOString(),
      payload: {
        serverId: this.serverState.serverId,
        status: newStatus,
        previousStatus,
      },
    }, {});
  }

  private broadcast(message: unknown, filter: { includeConsole?: boolean; includeMetrics?: boolean; includePlayers?: boolean }) {
    const msg = JSON.stringify(message);
    for (const [, connection] of this.connections) {
      if (connection.websocket.readyState === WebSocket.OPEN) {
        const shouldSend =
          (!filter.includeConsole || connection.includeConsole) &&
          (!filter.includeMetrics || connection.includeMetrics) &&
          (!filter.includePlayers || connection.includePlayers);

        if (shouldSend) {
          try {
            connection.websocket.send(msg);
          } catch {
            // Connection will be cleaned up on close event
          }
        }
      }
    }
  }

  private sendToConnection(connectionId: string, message: unknown) {
    const connection = this.connections.get(connectionId);
    if (connection && connection.websocket.readyState === WebSocket.OPEN) {
      try {
        connection.websocket.send(JSON.stringify(message));
      } catch {
        this.handleDisconnect(connectionId);
      }
    }
  }

  // Public methods
  async subscribe(serverId: string, websocket: WebSocket): Promise<void> {
    // Not used - handled via fetch with upgrade
  }

  async unsubscribe(serverId: string, websocket: WebSocket): Promise<void> {
    // Not used - handled via close event
  }

  async broadcast(serverId: string, message: unknown): Promise<void> {
    this.broadcast(message, {});
  }

  async sendCommand(serverId: string, command: string): Promise<{ success: boolean; output: string; exitCode: number | null }> {
    // Called by REST API
    return { success: true, output: '', exitCode: 0 };
  }
}