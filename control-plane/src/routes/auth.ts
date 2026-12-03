// Auth Routes
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, gt } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import {
  createAccessToken,
  createRefreshToken,
  verifyAccessToken,
  verifyAndRotateRefreshToken,
  revokeRefreshToken,
  revokeAllUserSessions,
  hashPassword,
  verifyPassword,
  generateTotpSecret,
  generateTotpUri,
  verifyTotp,
  generateBackupCodes,
  hashBackupCode,
  verifyBackupCode,
  registerSchema,
  loginSchema,
  refreshSchema,
  totpVerifySchema,
  requirePermission,
} from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const authRoutes = new Hono<{ Bindings: CloudflareBindings }>();

// Register
authRoutes.post('/register', zValidator('json', registerSchema), async (c) => {
  const input = c.req.valid('json');
  const db = getDb(c.env);

  // Check if email exists
  const existing = await db.query.users.findFirst({
    where: eq(schema.users.email, input.email),
  });

  if (existing) {
    throw new HTTPException(409, { message: 'Email already registered' });
  }

  const passwordHash = await hashPassword(input.password);
  const totpSecret = input.totpEnabled ? generateTotpSecret() : null;

  const [user] = await db.insert(schema.users).values({
    email: input.email,
    passwordHash,
    role: 'user',
    totpSecret,
    totpEnabled: false, // Require verification first
  }).returning();

  const accessToken = await createAccessToken(c.env, { id: user.id, email: user.email, role: user.role });
  const { token: refreshToken, expiresAt } = await createRefreshToken(c.env, user.id);

  return c.json({
    user: { id: user.id, email: user.email, role: user.role, totpEnabled: user.totpEnabled, createdAt: user.createdAt },
    accessToken,
    refreshToken,
    expiresAt: expiresAt.toISOString(),
  }, 201);
});

// Login
authRoutes.post('/login', zValidator('json', loginSchema), async (c) => {
  const input = c.req.valid('json');
  const db = getDb(c.env);

  const user = await db.query.users.findFirst({
    where: eq(schema.users.email, input.email),
  });

  if (!user || !(await verifyPassword(input.password, user.passwordHash))) {
    throw new HTTPException(401, { message: 'Invalid credentials' });
  }

  // Check TOTP if enabled
  if (user.totpEnabled) {
    if (!input.totpCode) {
      throw new HTTPException(400, { message: 'TOTP code required' });
    }
    if (!user.totpSecret || !verifyTotp(user.totpSecret, input.totpCode)) {
      // Check backup codes
      const hashedCodes = user.backupCodes || [];
      if (!verifyBackupCode(input.totpCode, hashedCodes)) {
        throw new HTTPException(401, { message: 'Invalid TOTP code' });
      }
      // Remove used backup code
      const newCodes = hashedCodes.filter(c => c !== hashBackupCode(input.totpCode));
      await db.update(schema.users).set({ backupCodes: newCodes }).where(eq(schema.users.id, user.id));
    }
  }

  const accessToken = await createAccessToken(c.env, { id: user.id, email: user.email, role: user.role });
  const { token: refreshToken, expiresAt } = await createRefreshToken(c.env, user.id, c.req.header('X-Forwarded-For'), c.req.header('User-Agent'));

  await db.update(schema.users).set({ lastLoginAt: new Date() }).where(eq(schema.users.id, user.id));

  return c.json({
    user: { id: user.id, email: user.email, role: user.role, totpEnabled: user.totpEnabled, createdAt: user.createdAt },
    accessToken,
    refreshToken,
    expiresAt: expiresAt.toISOString(),
  });
});

// Logout
authRoutes.post('/logout', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    // In production, could add token to blocklist
  }
  return c.json({ success: true });
});

// Refresh token
authRoutes.post('/refresh', zValidator('json', refreshSchema), async (c) => {
  const { refreshToken } = c.req.valid('json');
  const result = await verifyAndRotateRefreshToken(c.env, refreshToken);

  if (!result) {
    throw new HTTPException(401, { message: 'Invalid or expired refresh token' });
  }

  return c.json({
    accessToken: result.newAccessToken,
    refreshToken: result.newRefreshToken,
  });
});

// Get current user
authRoutes.get('/me', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    throw new HTTPException(401, { message: 'Missing authorization header' });
  }

  const token = authHeader.slice(7);
  const payload = await verifyAccessToken(c.env, token);

  if (!payload) {
    throw new HTTPException(401, { message: 'Invalid token' });
  }

  const db = getDb(c.env);
  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, payload.sub),
    columns: { id: true, email: true, role: true, totpEnabled: true, createdAt: true, lastLoginAt: true },
  });

  if (!user) {
    throw new HTTPException(404, { message: 'User not found' });
  }

  return c.json({ user });
});

// TOTP setup
authRoutes.post('/totp/setup', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    throw new HTTPException(401, { message: 'Missing authorization header' });
  }

  const token = authHeader.slice(7);
  const payload = await verifyAccessToken(c.env, token);

  if (!payload) {
    throw new HTTPException(401, { message: 'Invalid token' });
  }

  const db = getDb(c.env);
  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, payload.sub),
  });

  if (!user) {
    throw new HTTPException(404, { message: 'User not found' });
  }

  if (user.totpEnabled) {
    throw new HTTPException(409, { message: 'TOTP already enabled' });
  }

  const secret = generateTotpSecret();
  const qrCodeUrl = generateTotpUri(user.email, secret);
  const backupCodes = generateBackupCodes(10);
  const hashedCodes = backupCodes.map(hashBackupCode);

  // Store secret temporarily (not enabled yet)
  await db.update(schema.users).set({ totpSecret: secret }).where(eq(schema.users.id, user.id));

  return c.json({ secret, qrCodeUrl, backupCodes });
});

// Enable TOTP
authRoutes.post('/totp/enable', zValidator('json', totpVerifySchema), async (c) => {
  const { code } = c.req.valid('json');
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    throw new HTTPException(401, { message: 'Missing authorization header' });
  }

  const token = authHeader.slice(7);
  const payload = await verifyAccessToken(c.env, token);

  if (!payload) {
    throw new HTTPException(401, { message: 'Invalid token' });
  }

  const db = getDb(c.env);
  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, payload.sub),
  });

  if (!user || !user.totpSecret) {
    throw new HTTPException(400, { message: 'No TOTP setup in progress' });
  }

  if (!verifyTotp(user.totpSecret, code)) {
    throw new HTTPException(401, { message: 'Invalid TOTP code' });
  }

  const backupCodes = generateBackupCodes(10);
  const hashedCodes = backupCodes.map(hashBackupCode);

  await db.update(schema.users).set({
    totpEnabled: true,
    backupCodes: hashedCodes,
  }).where(eq(schema.users.id, user.id));

  return c.json({ backupCodes });
});

// Disable TOTP
authRoutes.post('/totp/disable', zValidator('json', totpVerifySchema), async (c) => {
  const { code } = c.req.valid('json');
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    throw new HTTPException(401, { message: 'Missing authorization header' });
  }

  const token = authHeader.slice(7);
  const payload = await verifyAccessToken(c.env, token);

  if (!payload) {
    throw new HTTPException(401, { message: 'Invalid token' });
  }

  const db = getDb(c.env);
  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, payload.sub),
  });

  if (!user) {
    throw new HTTPException(404, { message: 'User not found' });
  }

  if (!user.totpEnabled) {
    throw new HTTPException(400, { message: 'TOTP not enabled' });
  }

  const verified = user.totpSecret && verifyTotp(user.totpSecret, code);
  const backupVerified = verifyBackupCode(code, user.backupCodes || []);

  if (!verified && !backupVerified) {
    throw new HTTPException(401, { message: 'Invalid code' });
  }

  await db.update(schema.users).set({
    totpEnabled: false,
    totpSecret: null,
    backupCodes: [],
  }).where(eq(schema.users.id, user.id));

  return c.json({ success: true });
});

export { authRoutes };