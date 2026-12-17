import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import {
  DeviceModel,
  PushNotificationModel,
  VoteModel,
  ProcedureModel,
  Device,
} from '@democracy-deutschland/democracy-common';
import { connectDB, disconnectDB } from '../../../services/mongoose';
import DeviceApi from '../Device';
import { isPlausibleToken, PUSH_OFF, supportsOptIn } from './pushTokens';

const { addToken, removeToken, updateNotificationSettings } = DeviceApi.Mutation as any;

const IOS_TOKEN = 'a'.repeat(64);
const IOS_TOKEN_NEW = 'b'.repeat(64);
const ANDROID_TOKEN = 'fcm-token_ABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789';
const NEW_VERSION = '1.6.0';

let mongo: MongoMemoryServer;

const createDevice = (name: string, extra: Record<string, unknown> = {}) =>
  DeviceModel.create({
    deviceHash: crypto.createHash('sha256').update(name).digest('hex'),
    notificationSettings: { ...PUSH_OFF, enabled: true },
    ...extra,
  });

const reload = (device: Device) => DeviceModel.findById(device._id).then((d) => d!);

const context = (device: Device, version: string | null = NEW_VERSION) => ({
  device,
  version,
  phone: null,
  DeviceModel,
  PushNotificationModel,
  VoteModel,
  ProcedureModel,
});

const queue = (token: string, procedureId = '1') =>
  PushNotificationModel.create({
    type: 'procedure',
    category: 'outcome',
    title: 't',
    message: 'm',
    procedureIds: [procedureId],
    token,
    os: 'ios',
    time: new Date(),
  });

const queuedTokens = async () => (await PushNotificationModel.find({}, { token: 1 })).map(({ token }) => token).sort();

describe('push tokens', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await connectDB(mongo.getUri(), { debug: false });
  }, 120000);

  afterAll(async () => {
    await disconnectDB();
    await mongo?.stop();
  });

  beforeEach(async () => {
    await Promise.all([DeviceModel.deleteMany({}), PushNotificationModel.deleteMany({})]);
  });

  describe('rules', () => {
    it('accepts tokens only from app versions that ask first', () => {
      expect(supportsOptIn(undefined)).toBe(false);
      expect(supportsOptIn('1.5.4')).toBe(false);
      expect(supportsOptIn('1.5.13')).toBe(false);
      expect(supportsOptIn('1.5.14')).toBe(true);
      expect(supportsOptIn('1.6.0')).toBe(true);
      expect(supportsOptIn('nonsense')).toBe(false);
    });

    it('checks the token format per platform', () => {
      expect(isPlausibleToken('ios', IOS_TOKEN)).toBe(true);
      expect(isPlausibleToken('ios', 'xyz')).toBe(false);
      expect(isPlausibleToken('android', ANDROID_TOKEN)).toBe(true);
      expect(isPlausibleToken('android', 'with space token 1234567890')).toBe(false);
    });
  });

  describe('addToken', () => {
    it('stores the token with its platform', async () => {
      const device = await createDevice('a');
      const result = await addToken(null, { token: IOS_TOKEN, os: 'ios' }, context(device));
      expect(result).toEqual({ succeeded: true });
      const saved = await reload(device);
      expect(Array.from(saved.pushTokens, ({ token, os }) => ({ token, os }))).toEqual([
        { token: IOS_TOKEN, os: 'ios' },
      ]);
    });

    it.each([
      ['an old app version', { token: IOS_TOKEN, os: 'ios' }, '1.5.13'],
      ['no app version', { token: IOS_TOKEN, os: 'ios' }, null],
      ['an unknown platform', { token: IOS_TOKEN, os: 'fcm' }, NEW_VERSION],
      ['an implausible token', { token: 'abc', os: 'ios' }, NEW_VERSION],
    ])('ignores %s', async (_label, args, version) => {
      const device = await createDevice('a');
      const result = await addToken(null, args, context(device, version));
      expect(result).toEqual({ succeeded: false });
      expect((await reload(device)).pushTokens).toHaveLength(0);
    });

    it('ignores a device with push switched off', async () => {
      const device = await createDevice('a', { notificationSettings: PUSH_OFF });
      const result = await addToken(null, { token: IOS_TOKEN, os: 'ios' }, context(device));
      expect(result).toEqual({ succeeded: false });
      expect((await reload(device)).pushTokens).toHaveLength(0);
    });

    it('loses against a parallel switch-off (device loaded before it)', async () => {
      const device = await createDevice('a');
      await DeviceModel.updateOne({ _id: device._id }, { $set: { 'notificationSettings.enabled': false } });
      const result = await addToken(null, { token: IOS_TOKEN, os: 'ios' }, context(device));
      expect(result.succeeded).toBe(false);
      expect((await reload(device)).pushTokens).toHaveLength(0);
    });

    it('replaces the previous token and drops what was queued for it', async () => {
      const device = await createDevice('a');
      await addToken(null, { token: IOS_TOKEN, os: 'ios' }, context(device));
      await queue(IOS_TOKEN);
      await addToken(null, { token: IOS_TOKEN_NEW, os: 'ios' }, context(await reload(device)));
      expect(Array.from((await reload(device)).pushTokens, ({ token }) => token)).toEqual([IOS_TOKEN_NEW]);
      expect(await queuedTokens()).toEqual([]);
    });

    it('keeps the queue when the same token is registered again', async () => {
      const device = await createDevice('a');
      await addToken(null, { token: IOS_TOKEN, os: 'ios' }, context(device));
      await queue(IOS_TOKEN);
      await addToken(null, { token: IOS_TOKEN, os: 'ios' }, context(await reload(device)));
      expect((await reload(device)).pushTokens).toHaveLength(1);
      expect(await queuedTokens()).toEqual([IOS_TOKEN]);
    });

    it('moves a token from another device and drops pushes queued for that device', async () => {
      const old = await createDevice('old', { pushTokens: [{ token: IOS_TOKEN, os: 'ios' }] });
      await queue(IOS_TOKEN);
      const device = await createDevice('new');
      await addToken(null, { token: IOS_TOKEN, os: 'ios' }, context(device));
      expect((await reload(old)).pushTokens).toHaveLength(0);
      expect(Array.from((await reload(device)).pushTokens, ({ token }) => token)).toEqual([IOS_TOKEN]);
      expect(await queuedTokens()).toEqual([]);
    });
  });

  describe('removeToken', () => {
    it('deletes the tokens and their queue but keeps the switches', async () => {
      const device = await createDevice('a', {
        pushTokens: [{ token: ANDROID_TOKEN, os: 'android' }],
        notificationSettings: { ...PUSH_OFF, enabled: true, outcomePushs: true },
      });
      const other = await createDevice('b', { pushTokens: [{ token: IOS_TOKEN, os: 'ios' }] });
      await queue(ANDROID_TOKEN);
      await queue(IOS_TOKEN);
      expect(await removeToken(null, {}, context(device))).toEqual({ succeeded: true });
      const saved = await reload(device);
      expect(saved.pushTokens).toHaveLength(0);
      expect(saved.notificationSettings.enabled).toBe(true);
      expect(saved.notificationSettings.outcomePushs).toBe(true);
      expect(await queuedTokens()).toEqual([IOS_TOKEN]);
      expect((await reload(other)).pushTokens).toHaveLength(1);
    });
  });

  describe('updateNotificationSettings', () => {
    it('deletes the tokens when push is switched off', async () => {
      const device = await createDevice('a', {
        pushTokens: [{ token: IOS_TOKEN, os: 'ios' }],
        notificationSettings: { ...PUSH_OFF, enabled: true, outcomePushs: true },
      });
      await queue(IOS_TOKEN);
      const result = await updateNotificationSettings(null, { enabled: false }, context(device));
      expect(result.enabled).toBe(false);
      expect((await reload(device)).pushTokens).toHaveLength(0);
      expect(await queuedTokens()).toEqual([]);
    });

    it('lets only app versions that ask first switch push on', async () => {
      const device = await createDevice('a', { notificationSettings: { ...PUSH_OFF } });
      await updateNotificationSettings(null, { enabled: true, outcomePushs: true }, context(device, '1.5.13'));
      expect((await reload(device)).notificationSettings.enabled).toBe(false);
      await updateNotificationSettings(null, { enabled: true }, context(device));
      expect((await reload(device)).notificationSettings.enabled).toBe(true);
      await updateNotificationSettings(null, { enabled: false }, context(device, '1.5.13'));
      expect((await reload(device)).notificationSettings.enabled).toBe(false);
    });

    it('switches outcomes on for a user without a verified phone', async () => {
      const device = await createDevice('a', { notificationSettings: { ...PUSH_OFF } });
      const result = await updateNotificationSettings(
        null,
        { enabled: true, outcomePushs: true, outcomePushsEnableOld: true },
        context(device),
      );
      expect(result.enabled).toBe(true);
      expect(result.outcomePushs).toBe(true);
      expect(result.procedures).toEqual([]);
    });

    it('does not write back an older state it loaded (parallel switch-off)', async () => {
      const device = await createDevice('a', {
        notificationSettings: { ...PUSH_OFF, enabled: true, outcomePushs: true },
      });
      await DeviceModel.updateOne({ _id: device._id }, { $set: { 'notificationSettings.enabled': false } });
      await updateNotificationSettings(null, { voteTOP100Pushs: true }, context(device));
      const saved = await reload(device);
      expect(saved.notificationSettings.enabled).toBe(false);
      expect(saved.notificationSettings.voteTOP100Pushs).toBe(true);
    });

    it('keeps the token when only a single kind is switched', async () => {
      const device = await createDevice('a', {
        pushTokens: [{ token: IOS_TOKEN, os: 'ios' }],
        notificationSettings: { ...PUSH_OFF, enabled: true, outcomePushs: true },
      });
      await updateNotificationSettings(null, { voteTOP100Pushs: true, outcomePushs: false }, context(device));
      const saved = await reload(device);
      expect(saved.pushTokens).toHaveLength(1);
      expect(saved.notificationSettings.voteTOP100Pushs).toBe(true);
      expect(saved.notificationSettings.outcomePushs).toBe(false);
    });
  });
});
