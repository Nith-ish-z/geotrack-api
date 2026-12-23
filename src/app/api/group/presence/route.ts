import { NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { authed } from '@/lib/auth';
import { config, IN_APP_WINDOW_MS } from '@/lib/config';
import { getDb } from '@/lib/db';
import { sendStatusRequest, sendStatusStop, PushResult, PushTarget } from '@/lib/push';
import { parseBody } from '@/lib/http';
import { presenceSchema } from '@/lib/schemas';
import { logStatusTrigger } from '@/lib/triggerLog';

/**
 * Even a fresh app open waits this long after the last push to the group, so
 * a quick close/reopen can't flood phones with pushes.
 */
const MIN_PUSH_GAP_MS = 3_000;

/**
 * Foreground heartbeat.
 * - Opening the app pushes the rest of the group straight away, so their
 *   phones start reporting live within seconds.
 * - While it stays open, they are pushed again at most once per interval.
 * - When the last viewer leaves, the others are told to stop, so their live
 *   session and its notification end right away.
 */
export const POST = authed(async (request, { user }) => {
  const { active } = await parseBody(request, presenceSchema);
  const { users, groups } = await getDb();
  const now = new Date();

  // `user` is the record from before this call: was the app already open?
  const wasInApp =
    !!user.lastActiveAt &&
    now.getTime() - user.lastActiveAt.getTime() < IN_APP_WINDOW_MS;

  await users.updateOne(
    { _id: user._id },
    // An open app is a phone that is reporting in, so its heartbeat also
    // counts as hearing from it (keeps the "live" dot steady between pings).
    {
      $set: active
        ? { lastActiveAt: now, lastHeardAt: now }
        : { lastActiveAt: null },
    },
  );
  if (!user.groupId) {
    return NextResponse.json({ ok: true, pushed: 0 });
  }

  if (!active) {
    return NextResponse.json({
      ok: true,
      pushed: 0,
      stopped: await stopIfNobodyWatching(user.groupId, user._id, now),
    });
  }

  // Claiming the interval in the filter keeps several open apps in one group
  // from multiplying the pushes. A fresh open only needs a short gap.
  const gap = wasInApp ? config.livePushIntervalMs : MIN_PUSH_GAP_MS;
  const cutoff = new Date(now.getTime() - gap);
  const claim = await groups.findOneAndUpdate(
    {
      _id: user.groupId,
      $or: [{ lastLivePushAt: null }, { lastLivePushAt: { $lte: cutoff } }],
    },
    { $set: { lastLivePushAt: now } },
  );
  if (!claim) {
    return NextResponse.json({ ok: true, pushed: 0 });
  }

  const targets = await targetsOf(claim.memberIds, user._id);
  let result: PushResult = { sent: 0, failed: 0, skipped: false, results: [] };
  if (targets.length > 0) {
    try {
      result = await sendStatusRequest(targets, 'live');
    } catch (error) {
      // A push failure must not fail the heartbeat itself; record it instead.
      console.error('Status request push failed', error);
      result = {
        sent: 0,
        failed: targets.length,
        skipped: false,
        results: targets.map(target => ({
          userId: target.userId,
          name: target.name,
          provider: target.provider,
          accepted: false,
          messageId: null,
          errorCode:
            target.provider === 'hms' ? 'HMS_SEND_FAILED' : 'FCM_SEND_FAILED',
        })),
      };
    }
  }
  await logStatusTrigger({
    groupId: claim._id,
    triggerer: user,
    requestedAt: now,
    push: result,
  }).catch(error => console.error('Could not log status trigger', error));
  return NextResponse.json({ ok: true, pushed: result.sent });
});

/** The group's other members that have a push token, for status pushes. */
async function targetsOf(
  memberIds: ObjectId[],
  exceptId: ObjectId,
): Promise<PushTarget[]> {
  const { users } = await getDb();
  const others = await users
    .find(
      {
        _id: { $in: memberIds, $ne: exceptId },
        $or: [{ fcmToken: { $ne: null } }, { hmsToken: { $ne: null } }],
      },
      { projection: { fcmToken: 1, hmsToken: 1, name: 1 } },
    )
    .toArray();
  const targets: PushTarget[] = [];
  for (const member of others) {
    const name = member.name.trim() || '(unnamed)';
    if (member.fcmToken) {
      targets.push({
        userId: member._id,
        name,
        provider: 'fcm',
        token: member.fcmToken,
      });
    }
    if (member.hmsToken) {
      targets.push({
        userId: member._id,
        name,
        provider: 'hms',
        token: member.hmsToken,
      });
    }
  }
  return targets;
}

/**
 * The leaver was the last member with the app open: tell the others to end
 * their live session now. Returns how many phones were told.
 */
async function stopIfNobodyWatching(
  groupId: ObjectId,
  leaverId: ObjectId,
  now: Date,
): Promise<number> {
  const { users, groups } = await getDb();
  const group = await groups.findOne({ _id: groupId });
  if (!group) {
    return 0;
  }
  const stillWatching = await users.countDocuments({
    _id: { $in: group.memberIds, $ne: leaverId },
    lastActiveAt: { $gt: new Date(now.getTime() - IN_APP_WINDOW_MS) },
  });
  if (stillWatching > 0) {
    return 0;
  }
  // The next open should push at once, not wait out the old interval.
  await groups.updateOne({ _id: groupId }, { $set: { lastLivePushAt: null } });
  const targets = await targetsOf(group.memberIds, leaverId);
  return targets.length > 0 ? (await sendStatusStop(targets)).sent : 0;
}
