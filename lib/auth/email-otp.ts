import "server-only";

export {
  generateEmailOtpCode,
  hashEmailOtpCode,
  maskEmailAddress,
  verifyEmailOtpHash,
} from "./email-otp-core.ts";

export {
  captureDevEmailOtp,
  EMAIL_OTP_DEV_CAPTURE_PATH,
  isDevEmailOtpCaptureAllowed,
  readDevEmailOtpCapture,
  type DevEmailOtpCapture,
} from "./email-otp-dev-capture.ts";