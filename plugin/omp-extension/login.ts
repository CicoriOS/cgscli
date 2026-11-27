// Device login and email registration live in @cgscli/connect: the desktop sidecar runs the same flow (ADR 0046 §4).
export {
  LoginError,
  RESTART_CODES,
  completeRegister,
  deviceLogin,
  requestRegisterCode,
  revokeDeviceClient,
  solvePow,
  type CompleteRegisterOptions,
  type DeviceLoginOptions,
  type DeviceLoginResult,
  type LoginErrorCode,
  type LoginProgress,
  type RegisterCodeOptions,
  type RegisterCodeSent,
  type RegisterProgress,
} from "@cgscli/connect";
