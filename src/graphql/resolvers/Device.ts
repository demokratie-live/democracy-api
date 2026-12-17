import ms from 'ms';
import _ from 'lodash';
import crypto from 'crypto';

import CONFIG from '../../config';
import { createTokens, headerToken } from '../../express/auth';
import { sendSMS, statusSMS } from '../../services/sms';
import { Resolvers, NotificationSettings } from '../../generated/graphql';
import { logger } from '../../services/logger';
import { addToken } from './Device/addToken';
import { removeToken } from './Device/removeToken';
import { clearPushTokens, supportsOptIn } from './Device/pushTokens';
import { isPhoneNumberValid } from '../../utils/validatePhone';

const calculateResendTime = ({
  latestCodeTime,
  codesCount,
  expires,
}: {
  latestCodeTime: number;
  codesCount: number;
  expires: number;
}): Date =>
  new Date(
    Math.min(expires, latestCodeTime + (ms(CONFIG.SMS_VERIFICATION_CODE_RESEND_BASETIME) / 1000) ** codesCount * 1000),
  );

// Verifications are read and written through the native collection: the shared
// schema has no attempts field, mongoose would strip it on save or update.
type VerificationEntry = {
  deviceHash?: string;
  oldPhoneHash?: string;
  codes?: { code: string; time: Date; SMSID?: string | null }[];
  expires: Date;
  attempts?: number;
};
type VerificationDoc = { phoneHash: string; verifications?: VerificationEntry[] };
type VerificationCollection = {
  findOne(filter: object): Promise<VerificationDoc | null>;
  insertOne(doc: object): Promise<unknown>;
  updateOne(filter: object, update: object, options?: object): Promise<{ modifiedCount: number }>;
  findOneAndUpdate(filter: object, update: object, options: object): Promise<{ value: VerificationDoc | null }>;
};
const verificationCollection = (model: { collection: unknown }) => model.collection as VerificationCollection;

const isLocked = ({ attempts }: VerificationEntry) => (attempts || 0) >= CONFIG.SMS_VERIFICATION_CODE_MAX_ATTEMPTS;

const findActiveVerification = (doc: VerificationDoc | null, deviceHash: string, now: Date) =>
  doc?.verifications?.find((entry) => entry.deviceHash === deviceHash && now < new Date(entry.expires));

// Verification entries have no _id, device and expiry identify one
const entryMatch = ({ deviceHash, expires }: VerificationEntry, extra: Record<string, unknown> = {}) => ({
  $elemMatch: { deviceHash, expires, ...extra },
});

const waitResponse = (entry: VerificationEntry) => {
  const latestCode = entry.codes?.reduce((max, p) => (p.time > max.time ? p : max), entry.codes[0]);
  return {
    reason: 'You have to wait till you can request another Code',
    resendTime: calculateResendTime({
      latestCodeTime: latestCode ? new Date(latestCode.time).getTime() : Date.now(),
      codesCount: entry.codes?.length || 0,
      expires: new Date(entry.expires).getTime(),
    }),
    expireTime: entry.expires,
    succeeded: false,
  };
};

const DeviceApi: Resolvers = {
  Query: {
    notificationSettings: async (_parent, args, { device }) => {
      logger.graphql('Device.query.notificationSettings', args, { device });
      const result: NotificationSettings = {
        ...device.notificationSettings,
        procedures: device.notificationSettings.procedures.map((procedure) => {
          if ('_id' in procedure) {
            return procedure._id;
          }
          return procedure;
        }),
      };
      return result;
    },
  },

  Mutation: {
    // ************
    // REQUEST CODE
    // ************
    requestCode: async (parent, { newPhone, oldPhoneHash }, { user, device, phone, PhoneModel, VerificationModel }) => {
      logger.graphql('Device.mutation.requestCode', { newPhone, oldPhoneHash }, { user, device });
      // Check for SMS Verification
      if (!CONFIG.SMS_VERIFICATION) {
        return {
          reason: 'SMS Verification is disabled!',
          succeeded: false,
        };
      }

      if (!oldPhoneHash && user.isVerified()) {
        return {
          reason: 'You are already verified!',
          succeeded: false,
        };
      }

      // check newPhone prefix & length, 3 prefix, min. length 10
      if (!isPhoneNumberValid(newPhone)) {
        return {
          reason:
            'newPhone is invalid - does not have the required length of min. 12 digits or does not start with countrycode +49',
          succeeded: false,
        };
      }

      // Check for invalid transfere
      const newPhoneHash = crypto.createHash('sha256').update(newPhone).digest('hex');
      const newPhoneDBHash = crypto.createHash('sha256').update(newPhoneHash).digest('hex');
      const oldPhoneDBHash = oldPhoneHash ? crypto.createHash('sha256').update(oldPhoneHash).digest('hex') : null;
      if (newPhoneHash === oldPhoneHash) {
        return {
          reason: 'newPhoneHash equals oldPhoneHash',
          succeeded: false,
        };
      }

      // Check for valid oldPhoneHash
      if ((oldPhoneHash && !user.isVerified()) || (oldPhoneHash && !phone)) {
        return {
          reason: 'Provided oldPhoneHash is invalid',
          succeeded: false,
        };
      }

      const verifications = verificationCollection(VerificationModel);
      const now = new Date();
      const verification = await verifications.findOne({ phoneHash: newPhoneDBHash });

      // Genrate Code
      const minVal = 100000;
      const maxVal = 999999;

      let code: string = crypto.randomInt(minVal, maxVal + 1).toString();
      if (CONFIG.SMS_SIMULATE) {
        code = '000000';
      }

      // Send the reserved code, a failed request removes the reservation again
      const deliverCode = async (entry: VerificationEntry, index: number, rollback: object) => {
        const filter = { phoneHash: newPhoneDBHash, verifications: entryMatch(entry) };
        let sent: { status: boolean; SMSID: string };
        try {
          sent = await sendSMS(newPhone, code);
        } catch (error) {
          logger.error(error);
          await verifications.updateOne(filter, rollback);
          return false;
        }
        // The SMS is out, keep the code even if storing the SMS id fails
        await verifications
          .updateOne(filter, { $set: { [`verifications.$.codes.${index}.SMSID`]: sent.SMSID } })
          .catch((error) => logger.error(error));
        return sent.status;
      };

      // Check if there is still a valid Code for this device
      const activeCode = findActiveVerification(verification, device.deviceHash, now);
      if (activeCode) {
        // ***********
        // Resend Code
        // ***********
        // Find Code Count & latest Code Time
        const codesCount = activeCode.codes?.length || 0;
        const latestCode = activeCode.codes?.reduce((max, p) => (p.time > max.time ? p : max), activeCode.codes[0]);

        // Check code time
        if (
          latestCode &&
          new Date(latestCode.time).getTime() + ms(CONFIG.SMS_VERIFICATION_CODE_RESEND_BASETIME) ** codesCount >=
            now.getTime()
        ) {
          return waitResponse(activeCode);
        }

        // Validate that the Number has recieved the Code
        const smsstatus = await statusSMS(latestCode?.SMSID || '');
        if (!smsstatus.succeeded && [102, 103].includes(smsstatus.code)) {
          console.log('DEBUG latestCode', { latestCode, activeCode });
          return {
            reason: 'Your number seems incorrect, please correct it!',
            succeeded: false,
          };
        } else if (!smsstatus.succeeded) {
          // TODO better error handling
          console.error('SMS ERROR', latestCode, smsstatus);
        }

        // Add the code only if no parallel request added one meanwhile,
        // a locked verification gets its attempts back with the new code
        const { modifiedCount } = await verifications.updateOne(
          { phoneHash: newPhoneDBHash, verifications: entryMatch(activeCode, { codes: { $size: codesCount } }) },
          {
            $push: { 'verifications.$.codes': { code, time: now, SMSID: null } },
            $set: { updatedAt: now, ...(isLocked(activeCode) ? { 'verifications.$.attempts': 0 } : {}) },
          },
        );
        if (!modifiedCount) {
          return waitResponse(activeCode);
        }

        // Send SMS
        const status = await deliverCode(activeCode, codesCount, {
          $pull: { 'verifications.$.codes': { code, time: now } },
        });

        // Check Status here to make sure the Verification request is saved
        if (!status) {
          return {
            reason: 'Could not send SMS to given newPhone',
            succeeded: false,
          };
        }

        return {
          succeeded: true,
          resendTime: calculateResendTime({
            latestCodeTime: now.getTime(),
            codesCount: codesCount + 1,
            expires: new Date(activeCode.expires).getTime(),
          }),
          expireTime: activeCode.expires,
        };
        // ***********
        // Resend Code
        // ********END
      }

      // Code expiretime
      const expires = new Date(now.getTime() + ms(CONFIG.SMS_VERIFICATION_CODE_TTL));
      const entry: VerificationEntry = {
        deviceHash: device.deviceHash,
        oldPhoneHash: oldPhoneDBHash || '',
        codes: [{ code, time: now, SMSID: null }],
        expires,
        attempts: 0,
      };
      if (!verification) {
        try {
          await verifications.insertOne({
            phoneHash: newPhoneDBHash,
            verifications: [],
            createdAt: now,
            updatedAt: now,
            __v: 0,
          });
        } catch (error) {
          // Created by a parallel request
          if ((error as { code?: number }).code !== 11000) {
            throw error;
          }
        }
      }
      // Add the verification only if the number has no open one, also not from
      // another device, so a new device hash does not trigger another SMS
      const { modifiedCount } = await verifications.updateOne(
        {
          phoneHash: newPhoneDBHash,
          verifications: { $not: { $elemMatch: { expires: { $gt: now } } } },
        },
        { $push: { verifications: entry }, $set: { updatedAt: now } },
      );
      if (!modifiedCount) {
        const current = await verifications.findOne({ phoneHash: newPhoneDBHash });
        const own = findActiveVerification(current, device.deviceHash, now);
        if (own) {
          return waitResponse(own);
        }
        const other = current?.verifications?.find(({ expires }) => now < new Date(expires));
        return other
          ? {
              reason: 'You have to wait till you can request another Code',
              resendTime: other.expires,
              expireTime: other.expires,
              succeeded: false,
            }
          : { reason: 'Could not send SMS to given newPhone', succeeded: false };
      }

      // Send SMS
      const status = await deliverCode(entry, 0, {
        $pull: { verifications: { deviceHash: entry.deviceHash, expires: entry.expires } },
      });

      // Allow to create new user based on last usage
      const verificationPhone = await PhoneModel.findOne({
        phoneHash: newPhoneDBHash,
      });
      let allowNewUser = false; // Is only set if there was a user registered
      if (
        verificationPhone &&
        verificationPhone.updatedAt < new Date(now.getTime() - ms(CONFIG.SMS_VERIFICATION_NEW_USER_DELAY))
      ) {
        // Older then 6 Months
        allowNewUser = true;
      }

      // Check Status here to make sure the Verification request is saved
      if (!status) {
        return {
          reason: 'Could not send SMS to given newPhone',
          succeeded: false,
        };
      }

      return {
        allowNewUser,
        resendTime: calculateResendTime({
          latestCodeTime: now.getTime(),
          codesCount: 1,
          expires: expires.getTime(),
        }),
        expireTime: expires,
        succeeded: true,
      };
    },

    // ********************
    // REQUEST VERIFICATION
    // ********************
    requestVerification: async (
      parent,
      { code, newPhoneHash, newUser },
      { res, device, phone, UserModel, PhoneModel, VerificationModel },
    ) => {
      logger.graphql('Device.mutation.requestVerification', { code, newPhoneHash, newUser }, { device, phone });
      // Check for SMS Verification
      if (!CONFIG.SMS_VERIFICATION) {
        return {
          reason: 'SMS Verification is disabled!',
          succeeded: false,
        };
      }

      const newPhoneDBHash = crypto.createHash('sha256').update(newPhoneHash).digest('hex');
      const verificationsCollection = verificationCollection(VerificationModel);
      // Find Verification
      const verifications = await verificationsCollection.findOne({
        phoneHash: newPhoneDBHash,
      });
      if (!verifications) {
        return {
          reason: 'Could not find verification request',
          succeeded: false,
        };
      }

      // Find the open verification of this device
      const now = new Date();
      const activeVerification = findActiveVerification(verifications, device.deviceHash, now);
      if (!activeVerification || isLocked(activeVerification)) {
        return {
          reason: 'Invalid Code or Code expired',
          succeeded: false,
        };
      }

      // Count the attempt before the code is compared, so parallel requests
      // cannot try more codes than allowed
      const counted = await verificationsCollection.findOneAndUpdate(
        {
          phoneHash: newPhoneDBHash,
          verifications: entryMatch(activeVerification, {
            attempts: { $not: { $gte: CONFIG.SMS_VERIFICATION_CODE_MAX_ATTEMPTS } },
          }),
        },
        { $inc: { 'verifications.$.attempts': 1 } },
        { returnDocument: 'after' },
      );
      const verification = counted.value?.verifications?.find(
        ({ deviceHash, expires }) =>
          deviceHash === activeVerification.deviceHash &&
          new Date(expires).getTime() === new Date(activeVerification.expires).getTime(),
      );

      // Code valid?
      if (!verification || !verification.codes?.some(({ code: dbCode }) => code === dbCode)) {
        return {
          reason: 'Invalid Code or Code expired',
          succeeded: false,
        };
      }

      // User has phoneHash, but no oldPhoneHash?
      if (
        verification.oldPhoneHash &&
        (!phone || (typeof phone.phoneHash === 'string' && phone.phoneHash !== verification.oldPhoneHash))
      ) {
        return {
          reason: 'User phoneHash and oldPhoneHash inconsistent',
          succeeded: false,
        };
      }

      // Invalidate Code, only one request can use it
      const { modifiedCount } = await verificationsCollection.updateOne(
        { phoneHash: newPhoneDBHash, verifications: entryMatch(verification) },
        { $set: { 'verifications.$.expires': now, updatedAt: now } },
      );
      if (!modifiedCount) {
        return {
          reason: 'Invalid Code or Code expired',
          succeeded: false,
        };
      }

      // New Phone
      let newPhone = await PhoneModel.findOne({
        phoneHash: newPhoneDBHash,
      });
      // Phone exists & New User?
      if (
        newPhone &&
        newUser &&
        newPhone.updatedAt < new Date(now.getTime() - ms(CONFIG.SMS_VERIFICATION_NEW_USER_DELAY))
      ) {
        // Allow new User - Invalidate newPhone
        newPhone.phoneHash = `Invalidated at '${now}': ${newPhone.phoneHash}`;
        await newPhone.save();
        newPhone = null;
      }

      // oldPhoneHash and no newPhone
      if (verification.oldPhoneHash && !newPhone) {
        // Find old Phone
        const oldPhone = await PhoneModel.findOne({ phoneHash: verification.oldPhoneHash });
        // We found an old phone and no new User is requested
        if (
          oldPhone &&
          (!newUser || oldPhone.updatedAt >= new Date(now.getTime() - ms(CONFIG.SMS_VERIFICATION_NEW_USER_DELAY)))
        ) {
          newPhone = oldPhone;
          newPhone.phoneHash = newPhoneHash;
          await newPhone.save();
        }
      }

      // Still no newPhone?
      if (!newPhone) {
        // Create Phone
        newPhone = new PhoneModel({
          phoneHash: newPhoneDBHash,
        });
        await newPhone.save();
      }

      // Delete Existing User
      await UserModel.deleteOne({ device: device._id, phone: newPhone._id });

      // Unverify all of the same device or phone
      await UserModel.update(
        { $or: [{ device: device._id }, { phone: newPhone._id }] },
        { verified: false },
        { multi: true },
      );

      // Create new User and update session User
      const saveUser = await UserModel.create({
        device: device._id,
        phone: newPhone._id,
        verified: true,
      });
      await saveUser.save();
      // This should not be necessary since the call ends here - but you never know
      // phone = newPhone;

      // Send new tokens since user id has been changed
      const [token, refreshToken] = await createTokens(saveUser._id);
      await headerToken({ res, token, refreshToken });

      return {
        succeeded: true,
      };
    },

    addToken,
    removeToken,

    updateNotificationSettings: async (
      parent,
      {
        enabled,
        disableUntil,
        procedures,
        tags,
        newVote,
        newPreperation,
        conferenceWeekPushs,
        voteConferenceWeekPushs,
        voteTOP100Pushs,
        outcomePushs,
        outcomePushsEnableOld,
      },
      { phone, device, version, DeviceModel, VoteModel, PushNotificationModel },
    ) => {
      logger.graphql(
        'Device.mutation.updateNotificationSettings',
        {
          enabled,
          disableUntil,
          procedures,
          tags,
          newVote,
          newPreperation,
          conferenceWeekPushs,
          voteConferenceWeekPushs,
          voteTOP100Pushs,
          outcomePushs,
          outcomePushsEnableOld,
        },
        {
          phone,
          device,
        },
      );

      // Only app versions that ask first may switch push on: older ones switched it on without asking
      // (or with the system permission denied), and a newer app would then register a token for it.
      const enabledByUser = enabled === true && !supportsOptIn(version) ? undefined : enabled;

      const changes = _.omitBy(
        {
          enabled: enabledByUser,
          disableUntil,
          procedures,
          tags,
          newVote,
          newPreperation,
          // traversal of old settings -> new settings
          conferenceWeekPushs,
          voteConferenceWeekPushs: newVote && !voteConferenceWeekPushs ? newVote : voteConferenceWeekPushs,
          voteTOP100Pushs: newPreperation && !voteTOP100Pushs ? newPreperation : voteTOP100Pushs,
          // new setting
          outcomePushs,
        },
        _.isNil,
      );

      // Only the fields sent, atomically: a parallel request (e.g. another switch while push is being
      // switched off) must not write back the older state it loaded.
      if (Object.keys(changes).length > 0) {
        await DeviceModel.updateOne(
          { _id: device._id, notificationSettings: { $not: { $type: 'object' } } },
          { $set: { notificationSettings: {} } },
        );
        await DeviceModel.updateOne(
          { _id: device._id },
          { $set: _.mapKeys(changes, (_value, key) => `notificationSettings.${key}`) },
        );
        device = (await DeviceModel.findById(device._id)) ?? device;
      }

      // Push switched off: no token stays on the server (the app also calls removeToken).
      if (enabled === false) {
        await clearPushTokens(device, PushNotificationModel);
      }

      // Enable all old Procedures to be pushed
      // TODO here we use two write Operations since $addToSet is used
      // to ensure uniqueness of items - this can be done serverside aswell
      // reducing write operations - but required ObjectId comparison
      // Without a verified phone (with SMS verification) there are no votes to subscribe to.
      const actor = CONFIG.SMS_VERIFICATION ? phone?._id : device._id;
      if (outcomePushs && outcomePushsEnableOld && actor) {
        const kind = CONFIG.SMS_VERIFICATION ? 'Phone' : 'Device';
        const votedProcedures = await VoteModel.find({ type: kind, 'voters.voter': actor }, { procedure: 1 });

        const proceduresOld = votedProcedures.map(({ procedure }) => procedure);

        await DeviceModel.updateOne(
          { _id: device._id },
          { $addToSet: { 'notificationSettings.procedures': { $each: proceduresOld } } },
        );
        // TODO this additional read operation is also not nessecarily required
        // if the calculation is done serverside
        device = (await DeviceModel.findOne({ _id: device._id }).then((d) => (d ? d.toObject() : null))) as any;
      }

      const result: NotificationSettings = {
        ...device.notificationSettings,
        procedures: device.notificationSettings.procedures.map((procedure) => {
          if ('_id' in procedure) {
            return procedure._id;
          }
          return procedure;
        }),
      };
      return result;
    },

    toggleNotification: async (parent, { procedureId }, { device, ProcedureModel }): Promise<any> => {
      logger.graphql('Device.mutation.toggleNotification', { procedureId }, { device });
      const procedure = await ProcedureModel.findOne({ procedureId });
      if (procedure) {
        const index = device.notificationSettings.procedures.indexOf(procedure?._id);
        let notify;
        if (index > -1) {
          notify = false;
          device.notificationSettings.procedures.splice(index, 1);
        } else {
          notify = true;
          device.notificationSettings.procedures.push(procedure._id);
        }
        await device.save();
        return { ...procedure.toObject(), notify };
      }
    },
  },
};

export default DeviceApi;
