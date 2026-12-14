// Falls back to 5 unless the value is a whole number of at least 1
const maxAttempts = (value?: string) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 5;
};

export default {
  SMS_VERIFICATION: !(process.env.SMS_VERIFICATION === 'false'),
  SMS_VERIFICATION_CODE_TTL: process.env.SMS_VERIFICATION_CODE_TTL || '30m',
  SMS_VERIFICATION_CODE_MAX_ATTEMPTS: maxAttempts(process.env.SMS_VERIFICATION_CODE_MAX_ATTEMPTS),
  SMS_VERIFICATION_CODE_RESEND_BASETIME: process.env.SMS_VERIFICATION_CODE_RESEND_BASETIME || '1d',
  SMS_VERIFICATION_NEW_USER_DELAY: process.env.SMS_VERIFICATION_NEW_USER_DELAY || '24w',
  SMS_PROVIDER_KEY: process.env.SMS_PROVIDER_KEY,
  SMS_SIMULATE: process.env.SMS_SIMULATE === 'true',
};
