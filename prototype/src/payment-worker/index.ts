/**
 * payment-worker: SQS consumer of the vertical slice (SQS -> Lambda).
 *
 * For each PaymentRequested message it charges the guest through a simulated external
 * gateway and then, in one DynamoDB transaction:
 *   - success  -> payment CAPTURED, reservation CONFIRMED, balanced ledger entries
 *                 (host amount vs. platform margin);
 *   - declined -> payment DECLINED, reservation PAYMENT_FAILED, nights released
 *                 (saga compensation).
 * The payment record is created with a conditional write, so a redelivered message never
 * charges twice; the gateway call carries the same idempotency key on every retry.
 */
import { randomUUID } from 'crypto';
import { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
};
const RESERVATIONS = env('RESERVATIONS_TABLE');
const CALENDAR = env('CALENDAR_TABLE');
const PAYMENTS = env('PAYMENTS_TABLE');
const LEDGER = env('LEDGER_TABLE');

interface PaymentRequested {
  type: 'PaymentRequested';
  eventId: string;
  reservationId: string;
  guestId: string;
  hostId: string;
  amount: number;
  hostAmount: number;
  currency: string;
  paymentMethodToken: string;
  idempotencyKey: string;
  occurredAt: string;
}

type GatewayResult =
  | { approved: true; gatewayReference: string }
  | { approved: false; declineCode: string };

/** Transient gateway error: the message goes back to the queue and is retried. */
class GatewayUnavailable extends Error {}

const log = (level: string, msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ level, msg, ...extra }));

const shortId = () => randomUUID().replace(/-/g, '');

// ---------------------------------------------------------------- simulated gateway
// idempotency key -> result (the real gateway keeps this on its side)
const gatewayCharges = new Map<string, GatewayResult>();

/**
 * Stand-in for the external payment gateway (out of the system boundary).
 *   tok_visa      -> approved
 *   tok_declined  -> declined by the bank
 *   tok_flaky     -> times out on the first delivery, approved on the retry
 */
function gatewayCharge(idempotencyKey: string, token: string, attempt: number): GatewayResult {
  const previous = gatewayCharges.get(idempotencyKey);
  if (previous) return previous;
  if (token === 'tok_flaky' && attempt < 2) throw new GatewayUnavailable('gateway timeout (simulated)');
  const result: GatewayResult = token === 'tok_declined'
    ? { approved: false, declineCode: 'insufficient_funds' }
    : { approved: true, gatewayReference: `gw_${shortId().slice(0, 10)}` };
  gatewayCharges.set(idempotencyKey, result);
  return result;
}

// ---------------------------------------------------------------- handler
export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
  for (const record of event.Records) {
    try {
      const attempt = Number(record.attributes.ApproximateReceiveCount ?? '1');
      await processMessage(JSON.parse(record.body) as PaymentRequested, attempt);
    } catch (e) {
      if (!(e instanceof GatewayUnavailable)) throw e;
      log('WARN', e.message, { messageId: record.messageId });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  // Partial batch response: only failed messages return to the queue (then to the DLQ).
  return { batchItemFailures };
};

async function processMessage(msg: PaymentRequested, attempt: number): Promise<void> {
  const rid = msg.reservationId;
  const now = new Date().toISOString();

  // 1. Claim the payment (exactly one per reservation).
  try {
    await ddb.send(new PutCommand({
      TableName: PAYMENTS,
      Item: {
        reservationId: rid, paymentId: `pay-${shortId().slice(0, 8)}`,
        amount: msg.amount, currency: msg.currency, status: 'PROCESSING',
        idempotencyKey: msg.idempotencyKey, createdAt: now,
      },
      ConditionExpression: 'attribute_not_exists(reservationId)',
    }));
  } catch (e) {
    if (!(e instanceof ConditionalCheckFailedException) && (e as Error).name !== 'ConditionalCheckFailedException') throw e;
    const current = (await ddb.send(new GetCommand({
      TableName: PAYMENTS, Key: { reservationId: rid }, ConsistentRead: true,
    }))).Item;
    if (current?.status !== 'PROCESSING') {
      log('INFO', 'duplicate message ignored', { reservationId: rid });
      return;
    }
    // PROCESSING: a previous attempt died before finishing; continue with the same key.
  }

  // 2. Call the gateway (same idempotency key on every attempt).
  const result = gatewayCharge(msg.idempotencyKey, msg.paymentMethodToken, attempt);

  // 3. Record the outcome atomically.
  if (result.approved) {
    const margin = msg.amount - msg.hostAmount;
    const txn = `jt-${shortId().slice(0, 8)}`;
    const entries: Array<[string, 'DEBIT' | 'CREDIT', number]> = [
      ['GATEWAY_CLEARING', 'DEBIT', msg.amount],
      [`HOST_PAYABLE:${msg.hostId}`, 'CREDIT', msg.hostAmount],
      ['PLATFORM_MARGIN', 'CREDIT', margin],
    ];
    await ddb.send(new TransactWriteCommand({
      TransactItems: [
        updatePayment(rid, 'CAPTURED', { gatewayReference: result.gatewayReference }, now),
        updateReservation(rid, 'CONFIRMED', now),
        ...entries.map(([account, direction, amount], i) => ({
          Put: {
            TableName: LEDGER,
            Item: {
              reservationId: rid, entryId: `${txn}#${i}`, txnId: txn,
              account, direction, amount, currency: msg.currency, occurredAt: now,
            },
          },
        })),
      ],
    }));
    log('INFO', 'payment captured', { reservationId: rid, amount: msg.amount, hostAmount: msg.hostAmount, margin });
  } else {
    const r = (await ddb.send(new GetCommand({
      TableName: RESERVATIONS, Key: { reservationId: rid }, ConsistentRead: true,
    }))).Item!;
    // Compensation: release the nights held by this reservation.
    const d0 = Date.parse(`${r.checkIn}T00:00:00Z`);
    const nights = Number(r.nights);
    const releases = Array.from({ length: nights }, (_, i) => ({
      Delete: {
        TableName: CALENDAR,
        Key: { listingId: r.listingId, night: new Date(d0 + i * 86_400_000).toISOString().slice(0, 10) },
        ConditionExpression: 'reservationId = :r',
        ExpressionAttributeValues: { ':r': rid },
      },
    }));
    await ddb.send(new TransactWriteCommand({
      TransactItems: [
        updatePayment(rid, 'DECLINED', { declineCode: result.declineCode }, now),
        updateReservation(rid, 'PAYMENT_FAILED', now),
        ...releases,
      ],
    }));
    log('INFO', 'payment declined, dates released', { reservationId: rid });
  }
}

function updatePayment(rid: string, status: string, extra: Record<string, string>, now: string) {
  const sets = ['#s = :s', 'updatedAt = :u'];
  const values: Record<string, string> = { ':s': status, ':p': 'PROCESSING', ':u': now };
  for (const [k, v] of Object.entries(extra)) {
    sets.push(`${k} = :${k}`);
    values[`:${k}`] = v;
  }
  return {
    Update: {
      TableName: PAYMENTS,
      Key: { reservationId: rid },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ConditionExpression: '#s = :p',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: values,
    },
  };
}

function updateReservation(rid: string, status: string, now: string) {
  return {
    Update: {
      TableName: RESERVATIONS,
      Key: { reservationId: rid },
      UpdateExpression: 'SET #s = :s, updatedAt = :u',
      ConditionExpression: '#s = :p',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':s': status, ':p': 'PENDING_PAYMENT', ':u': now },
    },
  };
}
