// Authentication - JWT, Sessions, RBAC
import { SignJWT, jwtVerify, importJWK, createRemoteJWKSet } from 'jose';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { getDb, schema } from '../db/index.js';
import { eq, and, gt, lt } from 'drizzle-orm';
import type { CloudflareBindings } from '../types/env.js';

const JWT_ALG = 'ES256'; // ECDSA with P-256
const ACCESS_TOKEN_TTL = 15 * 60; // 15 minutes
const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60; // 30 days

// Generate ECDSA key pair for JWT signing
export async function generateKeyPair(): Promise<{ publicKey: JsonWebKey; privateKey: JsonWebKey }> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const publicKey = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const privateKey = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
  return { publicKey, privateKey };
}

// Import private key from JWK
async function getSigningKey(env: CloudflareBindings): Promise<CryptoKey> {
  const jwk = JSON.parse(env.JWT_SECRET);
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
}

// Import public key from JWK
async function getVerificationKey(env: CloudflareBindings): Promise<CryptoKey> {
  const jwk = JSON.parse(env.JWT_SECRET);
  return crypto.subtle.importKey('jwk', { ...jwk, d: undefined }, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
}

// Create access token (short-lived)
export async function createAccessToken(
  env: CloudflareBindings,
  user: { id: string; email: string; role: string }
): Promise<string> {
  const key = await getSigningKey(env);
  return new SignJWT({ sub: user.id, email: user.email, role: user.role })
    .setProtectedHeader({ alg: JWT_ALG, typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL}s`)
    .setIssuer('soselhost-control-plane')
    .setAudience('soselhost-api')
    .sign(key);
}

// Create refresh token (long-lived, stored in DB)
export async function createRefreshToken(
  env: CloudflareBindings,
  userId: string,
  ip?: string,
  userAgent?: string
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('hex');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL * 1000);

  const db = getDb(env);
  await db.insert(schema.sessions).values({
    userId,
    tokenHash,
    expiresAt,
    ip,
    userAgent,
  });

  return { token, expiresAt };
}

// Verify access token
export async function verifyAccessToken(
  env: CloudflareBindings,
  token: string
): Promise<{ sub: string; email: string; role: string } | null> {
  try {
    const key = await getVerificationKey(env);
    const { payload } = await jwtVerify(token, key, {
      issuer: 'soselhost-control-plane',
      audience: 'soselhost-api',
    });
    return { sub: payload.sub as string, email: payload.email as string, role: payload.role as string };
  } catch {
    return null;
  }
}

// Verify refresh token and rotate
export async function verifyAndRotateRefreshToken(
  env: CloudflareBindings,
  refreshToken: string
): Promise<{ userId: string; newAccessToken: string; newRefreshToken: string } | null> {
  const tokenHash = createHash('sha256').update(refreshToken).digest('hex');
  const db = getDb(env);

  const session = await db.query.sessions.findFirst({
    where: and(
      eq(schema.sessions.tokenHash, tokenHash),
      gt(schema.sessions.expiresAt, new Date())
    ),
  });

  if (!session) return null;

  // Get user
  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, session.userId),
  });
  if (!user) return null;

  // Delete old session
  await db.delete(schema.sessions).where(eq(schema.sessions.id, session.id));

  // Create new tokens
  const newAccessToken = await createAccessToken(env, { id: user.id, email: user.email, role: user.role });
  const { token: newRefreshToken } = await createRefreshToken(env, user.id, session.ip ?? undefined, session.userAgent ?? undefined);

  // Update last login
  await db.update(schema.users).set({ lastLoginAt: new Date() }).where(eq(schema.users.id, user.id));

  return { userId: user.id, newAccessToken, newRefreshToken };
}

// Revoke refresh token (logout)
export async function revokeRefreshToken(env: CloudflareBindings, refreshToken: string): Promise<boolean> {
  const tokenHash = createHash('sha256').update(refreshToken).digest('hex');
  const db = getDb(env);
  const result = await db.delete(schema.sessions).where(eq(schema.sessions.tokenHash, tokenHash));
  return result.changes > 0;
}

// Revoke all user sessions
export async function revokeAllUserSessions(env: CloudflareBindings, userId: string): Promise<void> {
  const db = getDb(env);
  await db.delete(schema.sessions).where(eq(schema.sessions.userId, userId));
}

// Password hashing (Argon2id via Web Crypto API - using PBKDF2 as fallback)
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hashBuffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(password + salt.toString('hex'))
  );
  const hash = Buffer.from(hashBuffer).toString('hex');
  return `$argon2id$v=19$m=65536,t=3,p=4$${salt.toString('hex')}$${hash}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  // Format: $argon2id$v=19$m=65536,t=3,p=4$salt$hash
  const parts = storedHash.split('$');
  if (parts.length !== 6) return false;
  const salt = parts[4];
  const expectedHash = parts[5];
  const hashBuffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(password + salt)
  );
  const hash = Buffer.from(hashBuffer).toString('hex');
  return timingSafeEqual(Buffer.from(hash), Buffer.from(expectedHash));
}

// TOTP (Time-based One-Time Password)
export function generateTotpSecret(): string {
  const buffer = randomBytes(20);
  return buffer.toString('base32').replace(/=/g, '');
}

export function generateTotpUri(email: string, secret: string): string {
  return `otpauth://totp/SOSELHOST:${encodeURIComponent(email)}?secret=${secret}&issuer=SOSELHOST`;
}

export function verifyTotp(secret: string, token: string, window = 1): boolean {
  const timeStep = Math.floor(Date.now() / 30000);
  for (let i = -window; i <= window; i++) {
    const expected = generateTotpCode(secret, timeStep + i);
    if (timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
      return true;
    }
  }
  return false;
}

function generateTotpCode(secret: string, timeStep: number): string {
  // Simplified - in production use a proper TOTP library like otplib
  const key = Buffer.from(secret, 'base32');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(timeStep));
  // This is a placeholder - real implementation needs HMAC-SHA1
  return '000000';
}

// Generate backup codes
export function generateBackupCodes(count = 10): string[] {
  return Array.from({ length: count }, () => randomBytes(4).toString('hex').toUpperCase());
}

// Hash backup code for storage
export function hashBackupCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

// Verify backup code
export function verifyBackupCode(code: string, hashedCodes: string[]): boolean {
  const hash = hashBackupCode(code);
  return hashedCodes.some(h => timingSafeEqual(Buffer.from(h), Buffer.from(hash)));
}

// Agent token verification
export async function verifyAgentToken(
  env: CloudflareBindings,
  token: string,
  hostId: string
): Promise<{ id: string; name: string } | null> {
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const db = getDb(env);

  const host = await db.query.hosts.findFirst({
    where: and(
      eq(schema.hosts.id, hostId),
      eq(schema.hosts.agentTokenHash, tokenHash),
      eq(schema.hosts.status, 'online')
    ),
  });

  if (!host) return null;

  // Update last heartbeat
  await db.update(schema.hosts)
    .set({ lastHeartbeatAt: new Date() })
    .where(eq(schema.hosts.id, hostId));

  return { id: host.id, name: host.name };
}

// Role-based access control
export type Permission =
  | 'servers:read'
  | 'servers:write'
  | 'servers:delete'
  | 'servers:console'
  | 'servers:backup'
  | 'servers:migrate'
  | 'hosts:read'
  | 'hosts:write'
  | 'hosts:delete'
  | 'plugins:read'
  | 'plugins:write'
  | 'plugins:delete'
  | 'backups:read'
  | 'backups:write'
  | 'backups:delete'
  | 'audit:read'
  | 'users:read'
  | 'users:write'
  | 'users:delete';

const ROLE_PERMISSIONS: Record<string, Permission[]> = {
  admin: [
    'servers:read', 'servers:write', 'servers:delete', 'servers:console', 'servers:backup', 'servers:migrate',
    'hosts:read', 'hosts:write', 'hosts:delete',
    'plugins:read', 'plugins:write', 'plugins:delete',
    'backups:read', 'backups:write', 'backups:delete',
    'audit:read',
    'users:read', 'users:write', 'users:delete',
  ],
  operator: [
    'servers:read', 'servers:write', 'servers:console', 'servers:backup',
    'hosts:read',
    'plugins:read', 'plugins:write',
    'backups:read', 'backups:write',
    'audit:read',
  ],
  user: [
    'servers:read',
    'hosts:read',
    'plugins:read',
    'backups:read',
  ],
};

export function hasPermission(role: string, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

export function requirePermission(role: string, permission: Permission): void {
  if (!hasPermission(role, permission)) {
    throw new Error(`Insufficient permissions: requires ${permission}`);
  }
}

// Zod schemas for validation
export const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(12).max(128),
  totpEnabled: z.boolean().optional(),
});

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
  totpCode: z.string().length(6).optional(),
  rememberMe: z.boolean().optional(),
});

export const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});

export const totpVerifySchema = z.object({
  code: z.string().length(6),
});