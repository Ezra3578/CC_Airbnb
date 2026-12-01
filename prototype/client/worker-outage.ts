/**
 * Resilience experiment: the payment worker becomes unavailable.
 *
 * 1. Disables the SQS -> payment-worker event source mapping (the worker stops consuming).
 * 2. Sends N bookings: the API keeps answering 202 and the messages wait in the queue.
 * 3. Re-enables the mapping and measures how long the backlog takes to drain.
 * Expected: no request fails, no message is lost, every reservation ends CONFIRMED.
 *
 * Usage:  npm run worker-outage -- [N=10] [OUTAGE_SECONDS=30]
 */
import { randomUUID } from 'crypto';
import {
  LambdaClient, ListEventSourceMappingsCommand, UpdateEventSourceMappingCommand,
} from '@aws-sdk/client-lambda';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { addDays, apiUrl, awsConfig, call, outputs, sleep, today, waitFinal } from './common';

const lambda = new LambdaClient(awsConfig());
const sqs = new SQSClient(awsConfig());

async function queueDepth(queueUrl: string): Promise<string> {
  const r = await sqs.send(new GetQueueAttributesCommand({
    QueueUrl: queueUrl,
    AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
  }));
  return `visible=${r.Attributes?.ApproximateNumberOfMessages ?? '?'} in-flight=${r.Attributes?.ApproximateNumberOfMessagesNotVisible ?? '?'}`;
}

async function setMapping(uuid: string, enabled: boolean) {
  await lambda.send(new UpdateEventSourceMappingCommand({ UUID: uuid, Enabled: enabled }));
}

const stamp = () => new Date().toISOString().slice(11, 19);

async function main() {
  const n = Number(process.argv[2] ?? 10);
  const outageS = Number(process.argv[3] ?? 30);
  const base = apiUrl();
  const queueUrl: string = outputs().PaymentQueueUrl;

  const mappings = await lambda.send(new ListEventSourceMappingsCommand({ FunctionName: 'airbnb-payment-worker' }));
  const uuid = mappings.EventSourceMappings?.[0]?.UUID;
  if (!uuid) throw new Error('event source mapping of airbnb-payment-worker not found');

  console.log(`[${stamp()}] Disabling the SQS event source of airbnb-payment-worker (worker outage)`);
  await setMapping(uuid, false);
  await sleep(3000);

  const first = addDays(today(), 400 + Math.floor(Math.random() * 20_000));
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const checkIn = addDays(first, i);
    const [status, b] = await call('POST', `${base}/reservations`, {
      listingId: 'lst-001', guestId: `guest-outage-${i}`, checkIn, checkOut: addDays(checkIn, 1),
      paymentMethodToken: 'tok_visa',
    }, `outage-${randomUUID()}`);
    console.log(`[${stamp()}]   POST ${i + 1}/${n} -> HTTP ${status} ${b.status ?? b.error}`);
    if (status === 202) ids.push(b.reservationId);
  }

  console.log(`[${stamp()}] Worker down for ${outageS} s. Queue: ${await queueDepth(queueUrl)}`);
  await sleep(outageS * 1000);
  const [, sample] = await call('GET', `${base}/reservations/${ids[0]}`);
  console.log(`[${stamp()}] Reservation ${ids[0]} is still ${sample.reservation.status}. Queue: ${await queueDepth(queueUrl)}`);

  console.log(`[${stamp()}] Re-enabling the event source (worker recovered)`);
  const t0 = Date.now();
  await setMapping(uuid, true);
  const finals = await Promise.all(ids.map(id => waitFinal(base, id, 300)));
  const drainS = (Date.now() - t0) / 1000;

  const counts = finals.reduce<Record<string, number>>((acc, s) => ({ ...acc, [s]: (acc[s] ?? 0) + 1 }), {});
  console.log(`[${stamp()}] Backlog drained in ${drainS.toFixed(1)} s. Final states: ${JSON.stringify(counts)}`);
  console.log(`[${stamp()}] Queue: ${await queueDepth(queueUrl)}`);
  console.log(`Accepted ${ids.length}/${n} bookings during the outage; lost messages: ${n - (counts.CONFIRMED ?? 0)}`);
}

main().catch(err => { console.error(err); process.exit(1); });
