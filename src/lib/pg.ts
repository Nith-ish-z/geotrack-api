import { Pool } from 'pg';
import { config } from './config';

/**
 * The trigger log table. It keeps what /log shows plus the per-device detail
 * behind each line. Rows are pruned to the last 24 hours and at most
 * MAX_TRIGGER_LOG_ROWS entries, oldest first, after every insert.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS trigger_logs (
  id bigserial PRIMARY KEY,
  group_id text NOT NULL,
  requested_at timestamptz NOT NULL,
  triggerer_name text NOT NULL,
  reached text[] NOT NULL DEFAULT '{}',
  responded boolean NOT NULL DEFAULT false,
  targets jsonb NOT NULL DEFAULT '[]'::jsonb,
  line text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trigger_logs_requested_at_idx
  ON trigger_logs (requested_at DESC);
`;

// Cached on globalThis so dev hot reloads and warm serverless invocations
// reuse one connection pool.
const globalCache = globalThis as typeof globalThis & {
  __geotrackerPg?: Promise<Pool>;
};

/**
 * Builds a pool from a libpq-style URL. The SSL mode is read here rather than
 * left to pg, whose `sslmode=require` currently means "verify the full chain";
 * Aiven's certificate is not in Node's trust store, so require means encrypt
 * without verification unless verify-ca/verify-full is asked for.
 */
function createPool(url: string): Pool {
  const parsed = new URL(url);
  const sslMode = parsed.searchParams.get('sslmode');
  const ssl =
    sslMode && sslMode !== 'disable'
      ? sslMode === 'verify-ca' || sslMode === 'verify-full'
        ? true
        : { rejectUnauthorized: false }
      : undefined;
  return new Pool({
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 5432,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: decodeURIComponent(parsed.pathname.replace(/^\//, '')) || 'postgres',
    ssl,
    max: 3,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
  });
}

async function connect(): Promise<Pool> {
  const url = config.postgresUrl;
  if (!url) {
    throw new Error('Missing environment variable POSTGRES_URL');
  }
  const pool = createPool(url);
  try {
    await pool.query(SCHEMA);
  } catch (error) {
    // Two cold starts can race on the first CREATE TABLE; the table exists
    // either way, so only a real failure is worth raising.
    const code = (error as { code?: string }).code;
    if (code !== '42P07' && code !== '23505') {
      await pool.end().catch(() => {});
      throw error;
    }
  }
  return pool;
}

/** True when a Postgres URL is configured; the log is optional. */
export function isPostgresConfigured(): boolean {
  return config.postgresUrl !== null;
}

export function getPg(): Promise<Pool> {
  if (!globalCache.__geotrackerPg) {
    globalCache.__geotrackerPg = connect().catch(error => {
      globalCache.__geotrackerPg = undefined;
      throw error;
    });
  }
  return globalCache.__geotrackerPg;
}
