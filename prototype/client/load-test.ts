/**
 * Small load test of the slice: N bookings sent with C concurrent clients.
 * Measures POST /reservations latency, GET latency and end-to-end time until CONFIRMED.
 *
 * Usage:  npm run load-test -- [N=200] [C=10]
 */
import { randomUUID } from 'crypto';
import { addDays, apiUrl, call, percentile, today, waitFinal } from './common';

async function main() {
  const n = Number(process.argv[2] ?? 200);
  const c = Number(process.argv[3] ?? 10);
  const base = apiUrl();
  // One night per booking on distinct dates, far in the future, so no request conflicts with another.
  const first = addDays(today(), 400 + Math.floor(Math.random() * 20_000));
  console.log(`API: ${base}\nBookings: ${n}, concurrent clients: ${c}`);

  const postMs: number[] = [];
  const getMs: number[] = [];
  const e2eMs: number[] = [];
  const codes: Record<number, number> = {};
  const finals: Record<string, number> = {};
  let next = 0;

  async function client() {
    while (true) {
      const i = next++;
      if (i >= n) return;
      const checkIn = addDays(first, i);
      const body = {
        listingId: i % 2 ? 'lst-002' : 'lst-001', guestId: `guest-load-${i}`,
        checkIn, checkOut: addDays(checkIn, 1), paymentMethodToken: 'tok_visa',
      };
      const t0 = Date.now();
      const [status, b] = await call('POST', `${base}/reservations`, body, `load-${randomUUID()}`);
      postMs.push(Date.now() - t0);
      codes[status] = (codes[status] ?? 0) + 1;
      if (status !== 202) continue;
      const g0 = Date.now();
      await call('GET', `${base}/reservations/${b.reservationId}`);
      getMs.push(Date.now() - g0);
      const final = await waitFinal(base, b.reservationId);
      e2eMs.push(Date.now() - t0);
      finals[final] = (finals[final] ?? 0) + 1;
    }
  }

  const t0 = Date.now();
  await Promise.all(Array.from({ length: c }, client));
  const seconds = (Date.now() - t0) / 1000;

  const row = (name: string, v: number[]) =>
    console.log(`  ${name.padEnd(28)} n=${String(v.length).padStart(4)}  p50=${percentile(v, 50)} ms  p95=${percentile(v, 95)} ms  max=${Math.max(...v)} ms`);
  console.log(`\nHTTP status codes: ${JSON.stringify(codes)}`);
  console.log(`Final reservation states: ${JSON.stringify(finals)}`);
  console.log(`Duration: ${seconds.toFixed(1)} s, throughput: ${(n / seconds).toFixed(2)} bookings/s (${Math.round(n / seconds * 3600)} bookings/h)`);
  row('POST /reservations', postMs);
  row('GET /reservations/{id}', getMs);
  row('End-to-end until CONFIRMED', e2eMs);
}

main().catch(err => { console.error(err); process.exit(1); });
