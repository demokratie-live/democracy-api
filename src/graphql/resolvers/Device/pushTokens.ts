import { compare, validate } from 'compare-versions';
import { Device, PushNotificationModel as PushNotificationModelType } from '@democracy-deutschland/democracy-common';

/**
 * The last app version that may still send tokens without the user having switched push on: the old
 * native app registered a token at every start, and the Expo app up to this version never asked.
 * Tokens from these versions are ignored.
 */
const LAST_VERSION_WITHOUT_OPT_IN = '1.5.13';

/** New devices start with every push switched off (opt-in), whatever democracy-common's defaults are. */
export const PUSH_OFF = {
  enabled: false,
  conferenceWeekPushs: false,
  voteConferenceWeekPushs: false,
  voteTOP100Pushs: false,
  outcomePushs: false,
};

const PUSH_OS = ['ios', 'android'] as const;
type PushOs = (typeof PUSH_OS)[number];

export const isPushOs = (os: string): os is PushOs => (PUSH_OS as readonly string[]).includes(os);

export const supportsOptIn = (version: string | undefined) =>
  !!version && validate(version) && compare(version, LAST_VERSION_WITHOUT_OPT_IN, '>');

/** APNs device tokens are hex; FCM registration tokens are URL-safe text. Neither contains spaces. */
export const isPlausibleToken = (os: PushOs, token: string) =>
  os === 'ios' ? /^[0-9a-f]{64,200}$/i.test(token) : /^[A-Za-z0-9_:\-.]{20,4096}$/.test(token);

type PushNotificationModel = typeof PushNotificationModelType;

/** Removes all tokens of the device and every queued push for them. */
export const clearPushTokens = async (device: Device, PushNotificationModel: PushNotificationModel) => {
  const tokens = device.pushTokens.map(({ token }) => token);
  if (tokens.length === 0) return;
  device.pushTokens = [];
  await device.save();
  await PushNotificationModel.deleteMany({ token: { $in: tokens } });
};
