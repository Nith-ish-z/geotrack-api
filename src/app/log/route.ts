import { NextResponse } from 'next/server';
import { config } from '@/lib/config';
import { getPg, isPostgresConfigured } from '@/lib/pg';

/**
 * `GET /log` — the live-trigger log, newest line first, as plain text (or
 * `?format=json`). It mirrors what the Postgres table keeps: at most the last
 * 24 hours and 2000 entries. Optional `?limit=` trims the list.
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

  const requested = Number(url.searchParams.get('limit'));
  const limit = Number.isFinite(requested)
    ? Math.min(Math.max(Math.trunc(requested), 1), MAX_LINES)
    : MAX_LINES;

  try {
    const pool = await getPg();
    const { rows } = await pool.query<{ line: string }>(
      `SELECT line FROM trigger_logs
        WHERE requested_at >= now() - interval '24 hours'
        ORDER BY requested_at DESC, id DESC
        LIMIT $1`,
      [limit],
    );
    const lines = rows.map(row => row.line);
    if (url.searchParams.get('format') === 'json') {
      return NextResponse.json(
        { count: lines.length, lines },
        { headers: { 'cache-control': 'no-store' } },
      );
    }
    return plain(
      lines.length > 0
        ? `${lines.join('\n')}\n`
        : '(no triggers in the last 24 hours)\n',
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
