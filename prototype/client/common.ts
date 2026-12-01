/** Helpers shared by the evidence scripts (load test and worker outage). */
import { readFileSync } from 'fs';
import * as path from 'path';

export type Json = Record<string, any>;

export const outputs = (): Json =>
  JSON.parse(readFileSync(path.join(__dirname, '..', 'cdk-outputs.json'), 'utf8')).AirbnbBookingSliceStack;

/** Floci (AWS_ENDPOINT set, default http://localhost:4566) or the real stage URL (AWS_ENDPOINT=""). */
export function apiUrl(): string {
  const out = outputs();
  const endpoint = process.env.AWS_ENDPOINT ?? 'http://localhost:4566';
  return endpoint
    ? `${endpoint.replace(/\/$/, '')}/restapis/${out.ApiId}/${out.ApiStage}/_user_request_`
    : String(out.ApiUrl).replace(/\/$/, '');
}

export async function call(method: string, url: string, body?: unknown, key?: string): Promise<[number, Json]> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const r = await fetch(url, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await r.text();
  return [r.status, text ? JSON.parse(text) : {}];
}

export const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

export const addDays = (iso: string, days: number) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export const today = () => new Date().toISOString().slice(0, 10);

export function percentile(values: number[], p: number): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

export const FINAL = new Set(['CONFIRMED', 'PAYMENT_FAILED']);

/** Polls GET /reservations/{id} until a final state; returns the final status. */
export async function waitFinal(base: string, rid: string, timeoutS = 240): Promise<string> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutS * 1000) {
    const [status, body] = await call('GET', `${base}/reservations/${rid}`);
    if (status === 200 && FINAL.has(body.reservation.status)) return body.reservation.status;
    await sleep(500);
  }
  throw new Error(`reservation ${rid} did not reach a final state in ${timeoutS}s`);
}

/** SDK client config: Floci endpoint and dummy credentials unless AWS_ENDPOINT="" (real AWS). */
export function awsConfig() {
  const endpoint = process.env.AWS_ENDPOINT ?? 'http://localhost:4566';
  if (!endpoint) return {};
  return {
    endpoint,
    region: process.env.AWS_REGION ?? 'us-east-1',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  };
}
