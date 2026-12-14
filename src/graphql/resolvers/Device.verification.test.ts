import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, type Mock } from 'vitest';
import crypto from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import { DeviceModel, PhoneModel, UserModel, VerificationModel } from '@democracy-deutschland/democracy-common';
import { connectDB, disconnectDB } from '../../services/mongoose';
import { sendSMS } from '../../services/sms';
import CONFIG from '../../config';
import DeviceApi from './Device';

vi.mock('../../services/sms', () => ({
  sendSMS: vi.fn(async () => ({ status: true, SMSID: 'sms-id' })),
  statusSMS: vi.fn(async () => ({ succeeded: true, code: 100 })),
}));

vi.mock('../../express/auth', () => ({
  createTokens: vi.fn(async () => ['token', 'refreshToken']),
  headerToken: vi.fn(),
}));

const PHONE_NUMBER = '+4915112345678';
const xPhoneHash = crypto.createHash('sha256').update(PHONE_NUMBER).digest('hex');
const phoneHash = crypto.createHash('sha256').update(xPhoneHash).digest('hex');

const { requestCode, requestVerification } = DeviceApi.Mutation as any;

let mongo: MongoMemoryServer;

const createDevice = (name: string) =>
  DeviceModel.create({ deviceHash: crypto.createHash('sha256').update(name).digest('hex') });

const context = (device: unknown) => ({
  device,
  user: { isVerified: () => false },
  phone: null,
  res: {},
  PhoneModel,
  UserModel,
  VerificationModel,
});

const askCode = async (device: unknown) => {
  (sendSMS as Mock).mockClear();
  const result = await requestCode(null, { newPhone: PHONE_NUMBER }, context(device));
  const code = (sendSMS as Mock).mock.calls[0]?.[1] as string | undefined;
  return { result, code };
};

const verify = (device: unknown, code: string) =>
  requestVerification(null, { code, newPhoneHash: xPhoneHash, newUser: true }, context(device));

const wrongCode = (code: string, offset = 1) => String(((Number(code) - 100000 + offset) % 900000) + 100000);

const rawEntries = async () => {
  const collection = VerificationModel.collection as unknown as {
    findOne(
      filter: object,
    ): Promise<{ verifications: { attempts?: number; codes: { SMSID?: string | null }[] }[] } | null>;
  };
  const doc = await collection.findOne({ phoneHash });
  return doc!.verifications;
};

describe('Device verification', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await connectDB(mongo.getUri(), { debug: false });
  }, 120000);

  afterAll(async () => {
    await disconnectDB();
    await mongo?.stop();
  });

  beforeEach(async () => {
    CONFIG.SMS_VERIFICATION_CODE_RESEND_BASETIME = '1d';
    await Promise.all([
      VerificationModel.deleteMany({}),
      DeviceModel.deleteMany({}),
      PhoneModel.deleteMany({}),
      UserModel.deleteMany({}),
    ]);
  });

  it('issues a code that expires within 30 minutes', async () => {
    const device = await createDevice('device-a');
    const before = Date.now();
    const { result, code } = await askCode(device);

    expect(result.succeeded).toBe(true);
    expect(code).toMatch(/^\d{6}$/);
    expect(new Date(result.expireTime).getTime() - before).toBeLessThanOrEqual(30 * 60 * 1000 + 1000);
  });

  it('accepts the correct code after a few wrong ones, but only once', async () => {
    const device = await createDevice('device-a');
    const { code } = await askCode(device);

    for (let i = 1; i <= 4; i += 1) {
      expect(await verify(device, wrongCode(code!, i))).toEqual({
        reason: 'Invalid Code or Code expired',
        succeeded: false,
      });
    }
    expect(await verify(device, code!)).toEqual({ succeeded: true });
    expect((await verify(device, code!)).succeeded).toBe(false);
  });

  it('locks the verification after 5 wrong codes', async () => {
    const device = await createDevice('device-a');
    const { code } = await askCode(device);

    for (let i = 1; i <= 5; i += 1) {
      expect((await verify(device, wrongCode(code!, i))).succeeded).toBe(false);
    }

    expect(await verify(device, code!)).toEqual({ reason: 'Invalid Code or Code expired', succeeded: false });
    expect((await rawEntries())[0].attempts).toBe(5);
  });

  it('counts every code of a parallel batch', async () => {
    const device = await createDevice('device-a');
    const { code } = await askCode(device);

    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => verify(device, wrongCode(code!, i + 1))));

    expect(results.every(({ succeeded }) => !succeeded)).toBe(true);
    expect((await rawEntries())[0].attempts).toBe(5);
    expect((await verify(device, code!)).succeeded).toBe(false);
  });

  it('lets only one of many parallel requests with the correct code succeed', async () => {
    const device = await createDevice('device-a');
    const { code } = await askCode(device);

    const results = await Promise.all(Array.from({ length: 10 }, () => verify(device, code!)));

    expect(results.filter(({ succeeded }) => succeeded)).toHaveLength(1);
    expect(await UserModel.countDocuments({ verified: true })).toBe(1);
  });

  it('keeps the attempt count on resend', async () => {
    CONFIG.SMS_VERIFICATION_CODE_RESEND_BASETIME = '1ms';
    const device = await createDevice('device-a');
    const { code } = await askCode(device);
    await verify(device, wrongCode(code!, 1));
    await verify(device, wrongCode(code!, 2));

    await new Promise((resolve) => setTimeout(resolve, 5));
    const resend = await askCode(device);

    expect(resend.result.succeeded).toBe(true);
    const [entry] = await rawEntries();
    expect(entry.codes).toHaveLength(2);
    expect(entry.attempts).toBe(2);
  });

  it('allows a new code once the verification is locked', async () => {
    CONFIG.SMS_VERIFICATION_CODE_RESEND_BASETIME = '1ms';
    const device = await createDevice('device-a');
    const { code } = await askCode(device);
    for (let i = 1; i <= 5; i += 1) {
      await verify(device, wrongCode(code!, i));
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
    const fresh = await askCode(device);

    expect(fresh.result.succeeded).toBe(true);
    const entries = await rawEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].codes).toHaveLength(2);
    expect(entries[0].attempts).toBe(0);
    expect(await verify(device, fresh.code!)).toEqual({ succeeded: true });
  });

  it('makes a locked device wait for a new code with the default resend time', async () => {
    const device = await createDevice('device-a');
    const { code } = await askCode(device);
    for (let i = 1; i <= 5; i += 1) {
      await verify(device, wrongCode(code!, i));
    }

    const { result } = await askCode(device);

    expect(result.succeeded).toBe(false);
    expect(result.reason).toBe('You have to wait till you can request another Code');
    expect(result.resendTime).toBeDefined();
    expect(result.expireTime).toBeDefined();
  });

  it('lets another device wait while the number has an open verification', async () => {
    const deviceA = await createDevice('device-a');
    const deviceB = await createDevice('device-b');
    const a = await askCode(deviceA);
    const b = await askCode(deviceB);

    expect(b.code).toBeUndefined();
    expect(b.result).toEqual({
      reason: 'You have to wait till you can request another Code',
      resendTime: a.result.expireTime,
      expireTime: a.result.expireTime,
      succeeded: false,
    });
    const entries = await rawEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].codes).toHaveLength(1);

    // B cannot use or burn the code of A
    expect((await verify(deviceB, a.code!)).succeeded).toBe(false);
    expect((await rawEntries())[0].attempts).toBe(0);
    expect(await verify(deviceA, a.code!)).toEqual({ succeeded: true });
  });

  it('sends no further SMS to a number from parallel requests of new devices', async () => {
    const devices = await Promise.all(Array.from({ length: 5 }, (_, i) => createDevice(`device-${i}`)));
    (sendSMS as Mock).mockClear();

    const results = await Promise.all(
      devices.map((device) => requestCode(null, { newPhone: PHONE_NUMBER }, context(device))),
    );

    expect(results.filter(({ succeeded }) => succeeded)).toHaveLength(1);
    expect(sendSMS).toHaveBeenCalledTimes(1);
    expect(await rawEntries()).toHaveLength(1);
  });

  it('creates only one verification for parallel code requests of one device', async () => {
    const device = await createDevice('device-a');

    const results = await Promise.all(
      Array.from({ length: 5 }, () => requestCode(null, { newPhone: PHONE_NUMBER }, context(device))),
    );

    expect(results.filter(({ succeeded }) => succeeded)).toHaveLength(1);
    expect(await rawEntries()).toHaveLength(1);
  });

  it('stores the SMS id of a sent code', async () => {
    const device = await createDevice('device-a');
    await askCode(device);

    expect((await rawEntries())[0].codes[0].SMSID).toBe('sms-id');
  });

  it('allows a new code right away when sending the SMS failed', async () => {
    const device = await createDevice('device-a');
    (sendSMS as Mock).mockRejectedValueOnce(new Error('network'));
    const failed = await requestCode(null, { newPhone: PHONE_NUMBER }, context(device));

    expect(failed).toEqual({ reason: 'Could not send SMS to given newPhone', succeeded: false });
    expect(await rawEntries()).toHaveLength(0);

    const { result, code } = await askCode(device);
    expect(result.succeeded).toBe(true);
    expect(await verify(device, code!)).toEqual({ succeeded: true });
  });

  it('counts attempts on an open verification from before the limit existed', async () => {
    const device = await createDevice('device-a');
    const collection = VerificationModel.collection as unknown as { insertOne(doc: object): Promise<unknown> };
    await collection.insertOne({
      phoneHash,
      verifications: [
        {
          deviceHash: (device as { deviceHash: string }).deviceHash,
          oldPhoneHash: '',
          codes: [{ code: '123456', time: new Date(), SMSID: 'old' }],
          expires: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
        },
      ],
    });

    for (let i = 1; i <= 5; i += 1) {
      expect((await verify(device, wrongCode('123456', i))).succeeded).toBe(false);
    }

    expect((await verify(device, '123456')).succeeded).toBe(false);
    expect((await rawEntries())[0].attempts).toBe(5);
  });

  it('keeps a sent code when storing the SMS id fails', async () => {
    const device = await createDevice('device-a');
    const collection = VerificationModel.collection as unknown as { updateOne: (...args: unknown[]) => unknown };
    (sendSMS as Mock).mockImplementationOnce(async () => {
      vi.spyOn(collection, 'updateOne').mockRejectedValueOnce(new Error('db'));
      return { status: true, SMSID: 'sms-id' };
    });

    const { result, code } = await askCode(device);
    vi.restoreAllMocks();

    expect(result.succeeded).toBe(true);
    expect(await verify(device, code!)).toEqual({ succeeded: true });
  });
});
