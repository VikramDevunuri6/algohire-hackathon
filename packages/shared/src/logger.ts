import { pino, type Logger } from 'pino';
import { trace } from '@opentelemetry/api';

/**
 * Structured JSON logger. Personal data and secrets are redacted by path so that a careless
 * `log.info({ candidate })` cannot leak a phone number, OTP or API key into the log pipeline.
 */
export const REDACT_PATHS = [
  'phone', '*.phone', '*.*.phone',
  'otp', '*.otp', 'code', '*.code',
  'password', '*.password',
  'apiKey', '*.apiKey', 'secret', '*.secret', 'secretHash', '*.secretHash',
  'token', '*.token', 'accessToken', '*.accessToken',
  'idNumber', '*.idNumber', '*.*.idNumber',
  'authorization', '*.authorization', 'headers.authorization', '*.headers.authorization',
  'headers["x-api-key"]', '*.headers["x-api-key"]',
];

export function createLogger(service: string): Logger {
  return pino({
    name: service,
    level: process.env.LOG_LEVEL ?? 'info',
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    base: { service },
    mixin() {
      const span = trace.getActiveSpan();
      return span ? { traceId: span.spanContext().traceId } : {};
    },
  });
}

export type { Logger };
