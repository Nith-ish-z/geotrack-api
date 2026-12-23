import { NextResponse } from 'next/server';
import { authed } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { parseBody } from '@/lib/http';
import { pushTokenSchema } from '@/lib/schemas';

/** Registers this device's push token (FCM or Huawei Push Kit) for status requests. */
export const PUT = authed(async (request, { user }) => {
  const { token, provider } = await parseBody(request, pushTokenSchema);
  const { users } = await getDb();
  // A device belongs to whoever logged in on it last.
  if (provider === 'hms') {
    await users.updateMany(
      { hmsToken: token, _id: { $ne: user._id } },
      { $set: { hmsToken: null } },
    );
    await users.updateOne(
      { _id: user._id },
      { $set: { hmsToken: token, fcmToken: null } },
    );
  } else {
    await users.updateMany(
      { fcmToken: token, _id: { $ne: user._id } },
      { $set: { fcmToken: null } },
    );
    await users.updateOne(
      { _id: user._id },
      { $set: { fcmToken: token, hmsToken: null } },
    );
  }
  return NextResponse.json({ ok: true });
});
