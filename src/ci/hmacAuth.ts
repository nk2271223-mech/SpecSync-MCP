import crypto from 'node:crypto';

export const SIGNATURE_HEADER_NAME = 'x-specsync-signature';
export const TIMESTAMP_HEADER_NAME = 'x-specsync-timestamp';
export const MAX_TIMESTAMP_DRIFT_SECONDS = 300;
export const CI_WEBHOOK_SECRET_ENV_VAR = 'SPECSYNC_CI_WEBHOOK_SECRET';

export type HmacFailureCode =
  | 'SECRET_NOT_CONFIGURED'
  | 'MISSING_SIGNATURE'
  | 'INVALID_SIGNATURE_FORMAT'
  | 'MISSING_TIMESTAMP'
  | 'INVALID_TIMESTAMP'
  | 'EXPIRED_TIMESTAMP'
  | 'INVALID_SIGNATURE';

export type HmacVerificationResult =
  | {
      authenticated: true;
      timestampSeconds: number;
    }
  | {
      authenticated: false;
      code: HmacFailureCode;
      httpStatus: 401 | 500;
      message: string;
    };

export interface HmacVerifyInput {
  rawBody: string;
  headers: Record<string, string[] | string | undefined>;
  nowMs?: number;
}

export interface HmacSignatureVerifier {
  verify(input: HmacVerifyInput): Promise<HmacVerificationResult> | HmacVerificationResult;
}

export type SecretProvider = () => string | undefined | Promise<string | undefined>;

export interface CreateHmacVerifierOptions {
  secretProvider?: SecretProvider;
  maxDriftSeconds?: number;
  now?: () => number;
}

const SIGNATURE_VALUE_PATTERN = /^sha256=([0-9a-fA-F]{64})$/;
const UNIX_SECONDS_PATTERN = /^\d{1,12}$/;

/**
 * Case-insensitive header extraction compatible with Forge Webtrigger's
 * `Record<string, string[]>` header map.
 */
export function getHeaderValue(
  headers: Record<string, string[] | string | undefined> | undefined,
  headerName: string
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const target = headerName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) {
      continue;
    }
    if (Array.isArray(value)) {
      const first = value[0]?.trim();
      return first ? first : undefined;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed ? trimmed : undefined;
    }
  }
  return undefined;
}

/**
 * Computes the canonical HMAC-SHA256 signature over `${timestamp}.${rawBody}`.
 */
export function computeSpecSyncHmacSignature(
  secret: string,
  timestampSeconds: string | number,
  rawBody: string
): string {
  const canonicalPayload = `${String(timestampSeconds)}.${rawBody}`;
  const hex = crypto
    .createHmac('sha256', secret)
    .update(canonicalPayload, 'utf8')
    .digest('hex');
  return `sha256=${hex}`;
}

export function defaultEnvSecretProvider(): string | undefined {
  const raw = process.env[CI_WEBHOOK_SECRET_ENV_VAR];
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Verifies incoming CI Webtrigger requests using:
 * - Encrypted Forge environment variable secret (fail-closed if missing)
 * - Unix timestamp header checked within ±300 seconds
 * - Constant-time HMAC-SHA256 comparison (`crypto.timingSafeEqual`) over `${timestamp}.${rawBody}`
 */
export function createHmacSignatureVerifier(
  options: CreateHmacVerifierOptions = {}
): HmacSignatureVerifier {
  const secretProvider = options.secretProvider ?? defaultEnvSecretProvider;
  const maxDriftSeconds = options.maxDriftSeconds ?? MAX_TIMESTAMP_DRIFT_SECONDS;
  const nowFn = options.now ?? (() => Date.now());

  return {
    async verify(input: HmacVerifyInput): Promise<HmacVerificationResult> {
      const secret = await secretProvider();
      if (!secret || secret.trim().length === 0) {
        return {
          authenticated: false,
          code: 'SECRET_NOT_CONFIGURED',
          httpStatus: 500,
          message: 'CI webhook authentication is not configured.',
        };
      }

      const rawSignature = getHeaderValue(input.headers, SIGNATURE_HEADER_NAME);
      if (!rawSignature) {
        return {
          authenticated: false,
          code: 'MISSING_SIGNATURE',
          httpStatus: 401,
          message: 'Missing webhook signature header.',
        };
      }

      const sigMatch = SIGNATURE_VALUE_PATTERN.exec(rawSignature);
      if (!sigMatch || !sigMatch[1]) {
        return {
          authenticated: false,
          code: 'INVALID_SIGNATURE_FORMAT',
          httpStatus: 401,
          message: 'Invalid webhook signature format.',
        };
      }

      const rawTimestamp = getHeaderValue(input.headers, TIMESTAMP_HEADER_NAME);
      if (!rawTimestamp) {
        return {
          authenticated: false,
          code: 'MISSING_TIMESTAMP',
          httpStatus: 401,
          message: 'Missing webhook timestamp header.',
        };
      }

      if (!UNIX_SECONDS_PATTERN.test(rawTimestamp)) {
        return {
          authenticated: false,
          code: 'INVALID_TIMESTAMP',
          httpStatus: 401,
          message: 'Invalid webhook timestamp header.',
        };
      }

      const timestampSeconds = Number.parseInt(rawTimestamp, 10);
      const nowSeconds = Math.floor((input.nowMs ?? nowFn()) / 1000);
      if (
        !Number.isSafeInteger(timestampSeconds) ||
        Math.abs(nowSeconds - timestampSeconds) > maxDriftSeconds
      ) {
        return {
          authenticated: false,
          code: 'EXPIRED_TIMESTAMP',
          httpStatus: 401,
          message: 'Webhook timestamp is outside the allowed 300-second window.',
        };
      }

      const expectedHex = crypto
        .createHmac('sha256', secret)
        .update(`${rawTimestamp}.${input.rawBody}`, 'utf8')
        .digest('hex');

      const expectedBuffer = Buffer.from(expectedHex, 'hex');
      const providedBuffer = Buffer.from(sigMatch[1].toLowerCase(), 'hex');

      if (
        expectedBuffer.length !== providedBuffer.length ||
        !crypto.timingSafeEqual(expectedBuffer, providedBuffer)
      ) {
        return {
          authenticated: false,
          code: 'INVALID_SIGNATURE',
          httpStatus: 401,
          message: 'Invalid webhook signature.',
        };
      }

      return {
        authenticated: true,
        timestampSeconds,
      };
    },
  };
}
