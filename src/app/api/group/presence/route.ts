import { NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { authed } from '@/lib/auth';
import { config, IN_APP_WINDOW_MS } from '@/lib/config';
import { getDb } from '@/lib/db';
import { sendStatusRequest, sendStatusStop } from '@/lib/firebase';
import { parseBody } from '@/lib/http';
import { presenceSchema } from '@/lib/schemas';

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

  const tokens = await tokensOf(claim.memberIds, user._id);
  const result =
    tokens.length > 0
      ? await sendStatusRequest(tokens, 'live')
      : { sent: 0, failed: 0, skipped: false };
  return NextResponse.json({ ok: true, pushed: result.sent });
});

/** Push tokens of the group's other members. */
async function tokensOf(memberIds: ObjectId[], exceptId: ObjectId) {
  const { users } = await getDb();
  const others = await users
    .find(
      { _id: { $in: memberIds, $ne: exceptId }, fcmToken: { $ne: null } },
      { projection: { fcmToken: 1 } },
    )
    .toArray();
  return others.map(member => member.fcmToken as string);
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
  const tokens = await tokensOf(group.memberIds, leaverId);
  return tokens.length > 0 ? (await sendStatusStop(tokens)).sent : 0;
}
