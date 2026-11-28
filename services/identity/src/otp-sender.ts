import type { OtpSender } from './identity.js';

/** Sends OTPs straight to the SMS provider (stand-in). OTP texts never go through the event bus. */
export class HttpSmsOtpSender implements OtpSender {
  constructor(private readonly baseUrl: string) {}
  async send(phone: string, text: string, clientRef: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/sms/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientRef, to: phone, body: text, ttlSeconds: 300 }),
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) throw new Error(`SMS provider returned ${res.status}`);
  }
}
