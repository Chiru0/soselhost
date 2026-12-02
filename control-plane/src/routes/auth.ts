// Auth Routes
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { setCookie, deleteCookie, getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { getDb, schema } from '../db/index.js';
import { eq, and, gt } from 'drizzle-orm';
import {
  hashPassword,
  verifyPassword,
  createAccessToken,
  createRefreshToken,
  verifyAndRotateRefreshToken,
  revokeRefreshToken,
  generateTotpSecret,
  generateTotpUri,
  verifyTotp,
  generateBackupCodes,
  hashBackupCode,
  registerSchema,
  loginSchema,
  refreshSchema,
  totpVerifySchema,
} from '../auth/index.js';
import type { CloudflareBindings } from '../types/env.js';

const authRoutes = new Hono<{ Bindings: CloudflareBindings }>();

// Register
authRoutes.post('/register', zValidator('json', registerSchema), async (c) => {
  const { email, password, totpEnabled } = c.req.valid('json');
  const db = getDb(c.env);

  // Check if user exists
  const existing = await db.query.users.findFirst({
    where: eq(schema.users.email, email),
  });
  if (existing) {
    throw new HTTPException(409, { message: 'Email already registered' });
  }

  // Hash password
  const passwordHash = await hashPassword(password);

  // Generate TOTP if enabled
  let totpSecret: string | null = null;
  let backupCodes: string[] = [];
  if (totpEnabled) {
    totpSecret = generateTotpSecret();
    backupCodes = generateBackupCodes();
  }

  // Create user
  const [user] = await db.insert(schema.users).values({
    email,
    passwordHash,
    role: 'user',
    totpSecret,
    totpEnabled: totpEnabled ?? false,
    backupCodes: backupCodes.map(hashBackupCode),
  }).returning();

  // Create tokens
  const accessToken = await createAccessToken(c.env, { id: user.id, email: user.email, role: user.role });
  const { token: refreshToken, expiresAt } = await createRefreshToken(c.env, user.id);

  // Set cookies
  setCookie(c, 'access_token', accessToken, {
    httpOnly: true,
    secure: c.env.ENVIRONMENT !== 'development',
    sameSite: 'lax',
    maxAge: 15 * 60,
    path: '/',
  });
  setCookie(c, 'refresh_token', refreshToken, {
    httpOnly: true,
    secure: c.env.ENVIRONMENT !== 'development',
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60,
    path: '/',
  });

  return c.json({
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      totpEnabled: user.totpEnabled,
    },
    accessToken,
    refreshToken,
    expiresAt,
    totp: totpSecret ? { secret: totpSecret, uri: generateTotpUri(email, totpSecret), backupCodes } : null,
  }, 201);
});

// Login
authRoutes.post('/login', zValidator('json', loginSchema), async (c) => {
  const { email, password, totpCode, rememberMe } = c.req.valid('json');
  const db = getDb(c.env);

  const user = await db.query.users.findFirst({
    where: eq(schema.users.email, email),
  });
  if (!user) {
    throw new HTTPException(401, { message: 'Invalid credentials' });
  }

  const valid = await verifyPassword(password, user.passwordHash);
  if (!valid) {
    throw new HTTPException(401, { message: 'Invalid credentials' });
  }

  // Check TOTP if enabled
  if (user.totpEnabled) {
    if (!totpCode) {
      throw new HTTPException(401, { message: 'TOTP code required' });
    }
    if (!verifyTotp(user.totpSecret!, totpCode)) {
      throw new HTTPException(401, { message: 'Invalid TOTP code' });
    }
  }

  // Create tokens
  const accessToken = await createAccessToken(c.env, { id: user.id, email: user.email, role: user.role });
  const { token: refreshToken, expiresAt } = await createRefreshToken(c.env, user.id, c.req.header('CF-Connecting-IP'), c.req.header('User-Agent'));

  // Set cookies
  setCookie(c, 'access_token', accessToken, {
    httpOnly: true,
    secure: c.env.ENVIRONMENT !== 'development',
    sameSite: 'lax',
    maxAge: rememberMe ? 30 * 24 * 60 * 60 : 15 * 60,
    path: '/',
  });
  setCookie(c, 'refresh_token', refreshToken, {
    httpOnly: true,
    secure: c.env.ENVIRONMENT !== 'development',
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60,
    path: '/',
  });

  // Update last login
  await db.update(schema.users).set({ lastLoginAt: new Date() }).where(eq(schema.users.id, user.id));

  return c.json({
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      totpEnabled: user.totpEnabled,
    },
    accessToken,
    refreshToken,
    expiresAt,
  });
});

// Refresh
authRoutes.post('/refresh', zValidator('json', refreshSchema), async (c) => {
  const { refreshToken } = c.req.valid('json');
  const result = await verifyAndRotateRefreshToken(c.env, refreshToken);

  if (!result) {
    throw new HTTPException(401, { message: 'Invalid or expired refresh token' });
  }

  // Set new cookies
  setCookie(c, 'access_token', result.newAccessToken, {
    httpOnly: true,
    secure: c.env.ENVIRONMENT !== 'development',
    sameSite: 'lax',
    maxAge: 15 * 60,
    path: '/',
  });
  setCookie(c, 'refresh_token', result.newRefreshToken, {
    httpOnly: true,
    secure: c.env.ENVIRONMENT !== 'development',
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60,
    path: '/',
  });

  return c.json({
    accessToken: result.newAccessToken,
    refreshToken: result.newRefreshToken,
  });
});

// Logout
authRoutes.post('/logout', async (c) => {
  const refreshToken = getCookie(c, 'refresh_token');
  if (refreshToken) {
    await revokeRefreshToken(c.env, refreshToken);
  }

  deleteCookie(c, 'access_token', { path: '/' });
  deleteCookie(c, 'refresh_token', { path: '/' });

  return c.json({ success: true });
});

// Get current user
authRoutes.get('/me', async (c) => {
  const user = c.get('user');
  if (!user) {
    throw new HTTPException(401, { message: 'Not authenticated' });
  }

  const db = getDb(c.env);
  const fullUser = await db.query.users.findFirst({
    where: eq(schema.users.id, user.sub),
    columns: { passwordHash: false, totpSecret: false, backupCodes: false },
  });

  return c.json({ user: fullUser });
});

// TOTP setup
authRoutes.post('/totp/setup', async (c) => {
  const user = c.get('user');
  if (!user) throw new HTTPException(401, { message: 'Not authenticated' });

  const db = getDb(c.env);
  const existing = await db.query.users.findFirst({
    where: eq(schema.users.id, user.sub),
  });

  if (existing?.totpEnabled) {
    throw new HTTPException(400, { message: 'TOTP already enabled' });
  }

  const secret = generateTotpSecret();
  const backupCodes = generateBackupCodes();

  return c.json({
    secret,
    uri: generateTotpUri(existing!.email, secret),
    backupCodes,
  });
});

// TOTP enable
authRoutes.post('/totp/enable', zValidator('json', totpVerifySchema), async (c) => {
  const user = c.get('user');
  if (!user) throw new HTTPException(401, { message: 'Not authenticated' });

  const { code } = c.req.valid('json');
  const db = getDb(c.env);

  const existing = await db.query.users.findFirst({
    where: eq(schema.users.id, user.sub),
  });
  if (!existing?.totpSecret) {
    throw new HTTPException(400, { message: 'No TOTP setup pending' });
  }

  if (!verifyTotp(existing.totpSecret, code)) {
    throw new HTTPException(400, { message: 'Invalid TOTP code' });
  }

  const backupCodes = generateBackupCodes();
  await db.update(schema.users).set({
    totpEnabled: true,
    backupCodes: backupCodes.map(hashBackupCode),
  }).where(eq(schema.users.id, user.sub));

  return c.json({ backupCodes });
});

// TOTP disable
authRoutes.post('/totp/disable', zValidator('json', totpVerifySchema), async (c) => {
  const user = c.get('user');
  if (!user) throw new HTTPException(401, { message: 'Not authenticated' });

  const { code } = c.req.valid('json');
  const db = getDb(c.env);

  const existing = await db.query.users.findFirst({
    where: eq(schema.users.id, user.sub),
  });
  if (!existing?.totpEnabled) {
    throw new HTTPException(400, { message: 'TOTP not enabled' });
  }

  if (!verifyTotp(existing.totpSecret!, code) && !verifyBackupCode(code, existing.backupCodes)) {
    throw new HTTPException(400, { message: 'Invalid code' });
  }

  await db.update(schema.users).set({
    totpEnabled: false,
    totpSecret: null,
    backupCodes: [],
  }).where(eq(schema.users.id, user.sub));

  return c.json({ success: true });
});

export { authRoutes };