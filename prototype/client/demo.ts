/**
 * Test client for the booking + payment vertical slice (Node 22, no extra dependencies).
 *
 * Usage:  npm run demo [-- API_URL]
 * If API_URL is omitted it is built from cdk-outputs.json (written by setup.sh):
 *   - Floci (AWS_ENDPOINT set, default http://localhost:4566): <endpoint>/restapis/<id>/dev/_user_request_
 *   - real AWS (AWS_ENDPOINT=""): the stage invoke URL
 */
import { readFileSync } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

const FINAL = new Set(['CONFIRMED', 'PAYMENT_FAILED']);
type Json = Record<string, any>;

function apiUrl(): string {
  if (process.argv[2]) return process.argv[2].replace(/\/$/, '');
  const out = JSON.parse(readFileSync(path.join(__dirname, '..', 'cdk-outputs.json'), 'utf8')).AirbnbBookingSliceStack;
  const endpoint = process.env.AWS_ENDPOINT ?? 'http://localhost:4566';
  return endpoint
    ? `${endpoint.replace(/\/$/, '')}/restapis/${out.ApiId}/${out.ApiStage}/_user_request_`
    : String(out.ApiUrl).replace(/\/$/, '');
}

async function call(method: string, url: string, body?: unknown, key?: string): Promise<[number, Json]> {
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

function show(title: string, status: number, body: Json) {
  console.log(`\n=== ${title}\n  HTTP ${status}\n  ` + JSON.stringify(body, null, 2).replace(/\n/g, '\n  '));
}

const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

async function waitFinal(base: string, rid: string, timeoutS = 90): Promise<[number, Json]> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutS * 1000) {
    const [status, body] = await call('GET', `${base}/reservations/${rid}`);
    if (status === 200 && FINAL.has(body.reservation.status)) {
      body._seconds_to_final_state = Math.round((Date.now() - t0) / 100) / 10;
      return [status, body];
    }
    await sleep(1000);
  }
  throw new Error(`reservation ${rid} did not reach a final state in ${timeoutS}s`);
}

const addDays = (iso: string, days: number) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);

async function main() {
  const base = apiUrl();
  console.log(`API: ${base}`);
  const start = addDays(today(), 30 + Math.floor(Math.random() * 300));   // fresh dates on every run
  const stay = {
    listingId: 'lst-001', guestId: 'guest-204',
    checkIn: start, checkOut: addDays(start, 4),
    paymentMethodToken: 'tok_visa',
  };

  // 1. Happy path: API Gateway -> booking-api -> DynamoDB + SQS -> payment-worker
  const key = `book-${randomUUID()}`;
  let [s, b] = await call('POST', `${base}/reservations`, stay, key);
  show('1. POST /reservations (hold dates, enqueue payment)', s, b);
  if (s !== 202) throw new Error('booking failed; is the stack deployed and seeded?');
  show('   ...worker consumed the message: reservation + payment + ledger', ...await waitFinal(base, b.reservationId));

  // 2. Same request retried with the same Idempotency-Key: no second reservation or charge
  show('2. Retry with the same Idempotency-Key', ...await call('POST', `${base}/reservations`, stay, key));

  // 3. Another guest asks for overlapping nights
  const other = { ...stay, guestId: 'guest-777', checkIn: addDays(start, 2), checkOut: addDays(start, 6) };
  show('3. Overlapping dates (double booking)', ...await call('POST', `${base}/reservations`, other, `book-${randomUUID()}`));

  // 4. Declined card: saga compensation releases the nights
  const s2 = addDays(stay.checkOut, 10);
  const declined = { ...stay, checkIn: s2, checkOut: addDays(s2, 2), paymentMethodToken: 'tok_declined' };
  [s, b] = await call('POST', `${base}/reservations`, declined, `book-${randomUUID()}`);
  show('4. Declined card', s, b);
  show('   ...final state', ...await waitFinal(base, b.reservationId));
  [s, b] = await call('POST', `${base}/reservations`, { ...declined, paymentMethodToken: 'tok_visa' }, `book-${randomUUID()}`);
  show('   ...the released nights can be booked again', s, b);
  await waitFinal(base, b.reservationId);

  // 5. Gateway timeout on the first delivery: SQS redelivers after the visibility timeout
  const s3 = addDays(s2, 10);
  const flaky = { ...stay, listingId: 'lst-002', checkIn: s3, checkOut: addDays(s3, 3), paymentMethodToken: 'tok_flaky' };
  [s, b] = await call('POST', `${base}/reservations`, flaky, `book-${randomUUID()}`);
  show('5. Gateway timeout then retry (waits for the SQS visibility timeout)', s, b);
  show('   ...final state', ...await waitFinal(base, b.reservationId, 240));
  console.log('\nVertical slice completed.');
}

main().catch(err => { console.error(err); process.exit(1); });
