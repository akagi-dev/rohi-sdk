export type ErrorCode =
  | "manifest-malformed"
  | "manifest-unsigned"
  | "manifest-signature"
  | "layout-invalid"
  | "asset-mismatch"
  | "firmware-signature"
  | "target-mismatch"
  | "device-unsupported"
  | "plan-refused";

export class FlasherError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "FlasherError";
    this.code = code;
  }
}

export function fail(code: ErrorCode, message: string): never {
  throw new FlasherError(code, message);
}
