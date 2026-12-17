import { Resolvers } from '../../../generated/graphql';
import { logger } from '../../../services/logger';
import { isPlausibleToken, isPushOs, supportsOptIn } from './pushTokens';

/**
 * Registers the push token of this installation. The app calls it only after the user switched push
 * on and the system granted permission, and again when the system issues a new token. A device that
 * has push switched off gets no token stored, whatever the client does.
 */
export const addToken: Resolvers['Mutation']['addToken'] = async (
  parent,
  { token, os },
  { device, version, DeviceModel, PushNotificationModel },
) => {
  // Never log the token itself.
  logger.graphql('Device.mutation.addToken', { os }, { version });

  if (
    !device.notificationSettings?.enabled ||
    !supportsOptIn(version) ||
    !isPushOs(os) ||
    !isPlausibleToken(os, token)
  ) {
    return { succeeded: false };
  }

  // One token per installation: a new token replaces the previous one. Atomic on "push on", because
  // `device` was loaded at the start of the request and a parallel switch-off must win.
  const stored = await DeviceModel.updateOne(
    { _id: device._id, 'notificationSettings.enabled': true },
    { $set: { pushTokens: [{ token, os }] } },
  );
  if (stored.n === 0) {
    return { succeeded: false };
  }

  // A token belongs to one installation. If another device still has it (reinstall, restored
  // backup), it moves here, and pushes queued for the other device are dropped.
  const moved = await DeviceModel.updateMany(
    { _id: { $ne: device._id }, 'pushTokens.token': token },
    { $pull: { pushTokens: { token } } },
  );
  const replaced = device.pushTokens.map((pushToken) => pushToken.token).filter((old) => old !== token);
  const dropQueued = moved.nModified > 0 ? [...replaced, token] : replaced;
  if (dropQueued.length > 0) {
    await PushNotificationModel.deleteMany({ token: { $in: dropQueued } });
  }

  return { succeeded: true };
};
