// Database Client - Drizzle ORM with D1
import { drizzle } from 'drizzle-orm/d1';
import * as schema from './schema.js';

export function getDb(env: { DB: D1Database }) {
  return drizzle(env.DB, { schema });
}

export type Db = ReturnType<typeof getDb>;
export { schema };