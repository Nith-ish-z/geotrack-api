import { ObjectId } from 'mongodb';
import { Pool } from 'pg';
import { config } from './config';
import { PushResult } from './firebase';
import { getPg, isPostgresConfigured } from './pg';

/**
 * How long after a trigger a status upload from a target still counts as its
 * response. Matches the app's 60-second live session window.
 */
export const TRIGGER_RESPONSE_WINDOW_MS = 60 * 1000;

/** Rows kept in Postgres; the oldest are deleted first, above this count. */
const MAX_ROWS = 2000;

/** One device in a live status trigger, as stored in the log. */
export interface TriggerLogTarget {
  userId: string;
  name: string;
  /** FCM accepted the message for this device. */
  accepted: boolean;
  messageId: string | null;
  errorCode: string | null;
  /** First status upload from this device after the trigger, if any. */
  respondedAt: string | null;
}

/** A row of the Postgres table, as read back for /log and response marking. */
interface TriggerLogRow {
  id: string;
  requested_at: Date;
  triggerer_name: string;
  line: string;
  targets: TriggerLogTarget[];
}

/** `[01.01.2027 : 01.00PM]` in the configured timezone (UTC by default). */
export function formatTriggerTimestamp(date: Date): string {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      ...options,
      timeZone: config.triggerLogTimeZone,
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-US', {
      ...options,
      timeZone: 'UTC',
    });
  }
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    parts[part.type] = part.value;
  }
  const period = parts.dayPeriod?.toUpperCase() ?? '';
  return `${parts.day}.${parts.month}.${parts.year} : ${parts.hour}.${parts.minute}${period}`;
}

/**
 * The one-line summary kept for every live trigger, e.g.
 * `[01.01.2027 : 01.00PM] TRIGGERER Alice; STATUS : REACHED [Bob]; RESPONSE : false`
 */
export function formatTriggerLine(log: {
  requestedAt: Date;
  triggererName: string;
  targets: Pick<TriggerLogTarget, 'name' | 'accepted'>[];
  responded: boolean;
}): string {
  const reached = log.targets
    .filter(target => target.accepted)
    .map(target => target.name);
  return (
    `[${formatTriggerTimestamp(log.requestedAt)}] ` +
    `TRIGGERER ${log.triggererName}; ` +
    `STATUS : REACHED [${reached.join(', ')}]; ` +
    `RESPONSE : ${log.responded}`
  );
}

async function emit(line: string): Promise<void> {
  console.info(line);
  const file = config.triggerLogFile;
  if (!file) {
    return;
  }
  try {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(file, `${line}\n`, 'utf8');
  } catch (error) {
    console.error('Could not append trigger log file', error);
  }
}

/**
 * Keeps only the last 24 hours and the newest MAX_ROWS entries: the oldest
 * rows go first, like a FIFO. Called after each insert.
 */
async function prune(pool: Pool): Promise<void> {
  await pool.query(
    `DELETE FROM trigger_logs WHERE requested_at < now() - interval '24 hours'`,
  );
  await pool.query(
    `DELETE FROM trigger_logs WHERE id IN (
       SELECT id FROM trigger_logs
       ORDER BY requested_at DESC, id DESC
       OFFSET ${MAX_ROWS}
     )`,
  );
}

/** Writes the log entry for a STATUS_REQUEST push and emits its summary line. */
export async function logStatusTrigger(input: {
  groupId: ObjectId;
  triggerer: { _id: ObjectId; name: string };
  requestedAt: Date;
  push: PushResult;
}): Promise<void> {
  const targets: TriggerLogTarget[] = input.push.results.map(result => ({
    userId: result.userId.toHexString(),
    name: result.name,
    accepted: result.accepted,
    messageId: result.messageId,
    errorCode: result.errorCode,
    respondedAt: null,
  }));
  const triggererName = input.triggerer.name.trim() || '(unnamed)';
  const line = formatTriggerLine({
    requestedAt: input.requestedAt,
    triggererName,
    targets,
    responded: false,
  });
  await emit(line);

  if (!isPostgresConfigured()) {
    console.warn('Trigger log not stored: POSTGRES_URL is not set');
    return;
  }
  try {
    const pool = await getPg();
    await pool.query(
      `INSERT INTO trigger_logs
         (group_id, requested_at, triggerer_name, reached, responded, targets, line)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.groupId.toHexString(),
        input.requestedAt,
        triggererName,
        targets.filter(target => target.accepted).map(target => target.name),
        false,
        JSON.stringify(targets),
        line,
      ],
    );
    await prune(pool);
  } catch (error) {
    console.error('Could not store trigger log', error);
  }
}

/**
 * Called on every status upload: any live trigger from the last window whose
 * FCM-accepted target is this user now records that device's response.
 */
export async function markTriggerResponse(
  userId: ObjectId,
  now: Date,
): Promise<void> {
  if (!isPostgresConfigured()) {
    return;
  }
  const pool = await getPg();
  const since = new Date(now.getTime() - TRIGGER_RESPONSE_WINDOW_MS);
  const { rows } = await pool.query<TriggerLogRow>(
    `SELECT id, requested_at, triggerer_name, line, targets
       FROM trigger_logs
      WHERE requested_at >= $1`,
    [since],
  );
  const id = userId.toHexString();
  for (const row of rows) {
    const pending = row.targets.some(
      target => target.userId === id && target.accepted && !target.respondedAt,
    );
    if (!pending) {
      continue;
    }
    const targets = row.targets.map(target =>
      target.userId === id && target.accepted && !target.respondedAt
        ? { ...target, respondedAt: now.toISOString() }
        : target,
    );
    const responded = targets.some(
      target => target.accepted && target.respondedAt !== null,
    );
    const line = formatTriggerLine({
      requestedAt: row.requested_at,
      triggererName: row.triggerer_name,
      targets,
      responded,
    });
    const result = await pool.query(
      `UPDATE trigger_logs SET targets = $2, responded = $3, line = $4 WHERE id = $1`,
      [row.id, JSON.stringify(targets), responded, line],
    );
    // Only re-print when the visible line changed, not for a second device
    // answering after the first already flipped RESPONSE to true.
    if (result.rowCount === 1 && line !== row.line) {
      await emit(line);
    }
  }
}
