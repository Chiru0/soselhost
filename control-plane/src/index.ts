// Control Plane Entry Point - Cloudflare Workers
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { prettyJSON } from 'hono/pretty-json';
import { HTTPException } from 'hono/http-exception';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';

import { authRoutes } from './routes/auth.js';
import { hostRoutes } from './routes/hosts.js';
import { serverRoutes } from './routes/servers.js';
import { backupRoutes } from './routes/backups.js';
import { pluginRoutes } from './routes/plugins.js';
import { migrationRoutes } from './routes/migrations.js';
import { tunnelRoutes } from './routes/tunnels.js';
import { auditRoutes } from './routes/audit.js';
import { healthRoutes } from './routes/health.js';
import { websocketRoutes } from './routes/websocket.js';

import { AgentSession } from './durable-objects/AgentSession.js';
import { ServerConsole } from './durable-objects/ServerConsole.js';
import { MigrationCoordinator } from './durable-objects/MigrationCoordinator.js';

import { authMiddleware } from './middleware/auth.js';
import { rateLimitMiddleware } from './middleware/rate-limit.js';
import { errorHandler } from './middleware/error-handler.js';
import { requestIdMiddleware } from './middleware/request-id.js';

import type { Env, CloudflareBindings } from './types/env.js';

const app = new Hono<{ Bindings: CloudflareBindings }>();

// Global middleware
app.use('*', requestIdMiddleware);
app.use('*', logger());
app.use('*', prettyJSON());
app.use('*', cors({
  origin: ['https://soselhost.com', 'https://dashboard.soselhost.com', 'http://localhost:3000'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-Request-ID'],
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  credentials: true,
}));
app.use('*', rateLimitMiddleware);

// Health check (no auth, no rate limit)
app.route('/health', healthRoutes);

// Public auth routes
app.route('/api/v1/auth', authRoutes);

// Protected routes (require authentication)
const protectedRoutes = new Hono<{ Bindings: CloudflareBindings }>();
protectedRoutes.use('*', authMiddleware);

protectedRoutes.route('/api/v1/hosts', hostRoutes);
protectedRoutes.route('/api/v1/servers', serverRoutes);
protectedRoutes.route('/api/v1/backups', backupRoutes);
protectedRoutes.route('/api/v1/plugins', pluginRoutes);
protectedRoutes.route('/api/v1/migrations', migrationRoutes);
protectedRoutes.route('/api/v1/tunnels', tunnelRoutes);
protectedRoutes.route('/api/v1/audit', auditRoutes);
protectedRoutes.route('/api/v1/ws', websocketRoutes);

app.route('/', protectedRoutes);

// WebSocket upgrade for Agent connections (separate path, different auth)
app.get('/api/v1/agent/connect/:hostId', async (c) => {
  const hostId = c.req.param('hostId');
  const upgradeHeader = c.req.header('Upgrade');

  if (upgradeHeader !== 'websocket') {
    return c.json({ error: 'Expected WebSocket upgrade' }, 400);
  }

  // Authenticate via query param token (for WebSocket)
  const token = c.req.query('token');
  if (!token) {
    return c.json({ error: 'Missing authentication token' }, 401);
  }

  // Verify token and get host
  const { verifyAgentToken } = await import('./auth/agent.js');
  const host = await verifyAgentToken(c.env, token, hostId);
  if (!host) {
    return c.json({ error: 'Invalid or expired token' }, 401);
  }

  // Get Durable Object for this host
  const id = c.env.AGENT_SESSION.idFromName(hostId);
  const stub = c.env.AGENT_SESSION.get(id);

  // Forward WebSocket upgrade to Durable Object
  return stub.fetch(c.req.raw, {
    headers: { 'X-Host-Id': hostId },
  });
});

// OpenAPI schema endpoint
app.get('/openapi', (c) => {
  return c.redirect('/openapi.yaml');
});

app.get('/openapi.yaml', (c) => {
  // In production, serve static generated OpenAPI spec
  return c.text('# OpenAPI spec - generate with `npm run openapi:generate`');
});

// Global error handler
app.onError(errorHandler);

// 404
app.notFound((c) => c.json({ error: 'Not found' }, 404));

export default app;
export { AgentSession, ServerConsole, MigrationCoordinator };