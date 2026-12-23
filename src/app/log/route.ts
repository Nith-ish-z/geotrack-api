import { NextResponse } from 'next/server';
import { config } from '@/lib/config';
import { getPg, isPostgresConfigured } from '@/lib/pg';
import { formatTriggerLine } from '@/lib/triggerLog';

/**
 * `GET /log` — the live-trigger log, newest line first, as plain text (or
 * `?format=json`). It mirrors what the Postgres table keeps: the newest 2000
 * entries, however old. Optional `?limit=` trims the list.
 *
 * When LOG_TOKEN is set, the request must carry it as `?token=` or as a
 * bearer token; otherwise the endpoint is open.
 */
export const dynamic = 'force-dynamic';

const MAX_LINES = 2000;

export async function GET(request: Request) {
  const url = new URL(request.url);
  if (!tokenMatches(request, url)) {
    return plain('Unauthorized\n', 401);
  }
  if (!isPostgresConfigured()) {
    return plain('Trigger log is not configured: set POSTGRES_URL.\n', 503);
  }

  const rawLimit = url.searchParams.get('limit');
  const requested = rawLimit === null ? MAX_LINES : Number(rawLimit);
  const limit = Number.isFinite(requested)
    ? Math.min(Math.max(Math.trunc(requested), 1), MAX_LINES)
    : MAX_LINES;

  try {
    const pool = await getPg();
    const { rows } = await pool.query<{
      requested_at: Date;
      triggerer_name: string;
      reached: string[];
      responded: boolean;
      targets:
        | {
            name: string;
            provider?: string;
            accepted: boolean;
            errorCode: string | null;
            respondedAt: string | null;
          }[]
        | null;
    }>(
      `SELECT requested_at, triggerer_name, reached, responded, targets
         FROM trigger_logs
        ORDER BY requested_at DESC, id DESC
        LIMIT $1`,
      [limit],
    );
    // Format on read so every line, old or new, uses the current
    // TRIGGER_LOG_TIMEZONE instead of the timezone it was stored in.
    const lines = rows.map(row =>
      formatTriggerLine({
        requestedAt: row.requested_at,
        triggererName: row.triggerer_name,
        targets: row.reached.map(name => ({ name, accepted: true })),
        responded: row.responded,
      }),
    );
    if (url.searchParams.get('format') === 'json') {
      const body: {
        count: number;
        lines: string[];
        entries?: {
          requestedAt: Date;
          triggerer: string;
          responded: boolean;
          targets: {
            name: string;
            provider?: string;
            accepted: boolean;
            errorCode: string | null;
            respondedAt: string | null;
          }[];
        }[];
      } = { count: lines.length, lines };
      if (url.searchParams.get('details') === '1') {
        body.entries = rows.map(row => ({
          requestedAt: row.requested_at,
          triggerer: row.triggerer_name,
          responded: row.responded,
          targets: (row.targets ?? []).map(target => ({
            name: target.name,
            provider: target.provider,
            accepted: target.accepted,
            errorCode: target.errorCode,
            respondedAt: target.respondedAt,
          })),
        }));
      }
      return NextResponse.json(body, {
        headers: { 'cache-control': 'no-store' },
      });
    }
    return plain(
      lines.length > 0 ? `${lines.join('\n')}\n` : '(no triggers yet)\n',
      200,
    );
  } catch (error) {
    console.error('Could not read trigger log', error);
    return plain('Trigger log is unavailable.\n', 503);
  }
}

function tokenMatches(request: Request, url: URL): boolean {
  const expected = config.logToken;
  if (!expected) {
    return true;
  }
  const header = request.headers.get('authorization');
  const bearer = header?.toLowerCase().startsWith('bearer ')
    ? header.slice(7).trim()
    : null;
  return (url.searchParams.get('token') ?? bearer) === expected;
}

function plain(body: string, status: number) {
  return new NextResponse(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    },
  });
}
