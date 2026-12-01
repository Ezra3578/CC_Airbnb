/**
 * booking-api: Reservation entry point of the vertical slice (API Gateway -> Lambda).
 *
 * POST /reservations       create a held reservation (PENDING_PAYMENT) and enqueue the payment
 * GET  /reservations/{id}  read the reservation, its payment and its ledger entries
 *
 * One DynamoDB transaction writes the night locks, the reservation and the idempotency
 * record, so a retried request can never create a second reservation and two guests can
 * never hold the same night (Delivery 2: ADR-RES-01; Delivery 4: ADR-D4-01, ADR-D4-02).
 */
import { createHash, randomUUID } from 'crypto';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';

// The SDK reads AWS_ENDPOINT_URL (Floci injects it), so the same code runs on Floci and on AWS.
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const sqs = new SQSClient({});

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
};
const LISTINGS = env('LISTINGS_TABLE');
const RESERVATIONS = env('RESERVATIONS_TABLE');
const CALENDAR = env('CALENDAR_TABLE');
const IDEMPOTENCY = env('IDEMPOTENCY_TABLE');
const PAYMENTS = env('PAYMENTS_TABLE');
const LEDGER = env('LEDGER_TABLE');
const QUEUE_URL = env('PAYMENT_QUEUE_URL');
const MULTIPLIER = Number(process.env.PRICING_MULTIPLIER ?? '1.07');   // stands in for the Pricing Engine
const HOLD_MINUTES = Number(process.env.HOLD_MINUTES ?? '10');

interface BookingRequest {
  listingId: string;
  guestId: string;
  checkIn: string;
  checkOut: string;
  paymentMethodToken: string;
}

interface IdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  statusCode: number;
  responseBody: string;
}

const resp = (statusCode: number, body: unknown): APIGatewayProxyResult => ({
  statusCode,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const header = (event: APIGatewayProxyEvent, name: string): string | undefined =>
  Object.entries(event.headers ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

// JSON with sorted keys, so the same body always hashes the same way.
const canonical = (o: Record<string, unknown>): string =>
  JSON.stringify(Object.keys(o).sort().reduce<Record<string, unknown>>((acc, k) => ({ ...acc, [k]: o[k] }), {}));

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

// Structured JSON log line (CloudWatch Logs; `npm run inspect -- logs` shows them).
const log = (level: string, msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ level, msg, ...extra }));

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export const nightsBetween = (checkIn: string, checkOut: string): string[] => {
  if (!ISO_DATE.test(checkIn) || !ISO_DATE.test(checkOut)) throw new Error('dates must be YYYY-MM-DD');
  const d0 = Date.parse(`${checkIn}T00:00:00Z`);
  const d1 = Date.parse(`${checkOut}T00:00:00Z`);
  if (Number.isNaN(d0) || Number.isNaN(d1)) throw new Error('invalid date');
  const count = Math.round((d1 - d0) / DAY_MS);
  if (count <= 0) throw new Error('checkOut must be after checkIn');
  if (count > 30) throw new Error('stays longer than 30 nights are not supported');
  return Array.from({ length: count }, (_, i) => new Date(d0 + i * DAY_MS).toISOString().slice(0, 10));
};

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const reservationId = event.pathParameters?.reservationId;
  if (event.httpMethod === 'POST') return createReservation(event);
  if (event.httpMethod === 'GET' && reservationId) return getReservation(reservationId);
  return resp(404, { error: 'NOT_FOUND' });
};

async function createReservation(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const key = header(event, 'Idempotency-Key');
  if (!key) return resp(400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });

  let body: BookingRequest;
  let nights: string[];
  try {
    body = JSON.parse(event.body ?? '{}');
    for (const f of ['listingId', 'guestId', 'checkIn', 'checkOut', 'paymentMethodToken'] as const) {
      if (typeof body[f] !== 'string' || !body[f]) throw new Error(`missing field ${f}`);
    }
    nights = nightsBetween(body.checkIn, body.checkOut);
  } catch (e) {
    return resp(400, { error: 'INVALID_REQUEST', detail: (e as Error).message });
  }

  const requestHash = sha256(canonical(body as unknown as Record<string, unknown>));

  // Replay of a key already used: return the original answer (or 422 if the body changed).
  const existing = await getIdempotency(key);
  if (existing) return replay(existing, requestHash);

  const listing = (await ddb.send(new GetCommand({ TableName: LISTINGS, Key: { listingId: body.listingId } }))).Item;
  if (!listing) return resp(404, { error: 'LISTING_NOT_FOUND' });
  const basePrice = Number(listing.basePrice);
  const hostId = String(listing.hostId);
  const currency = String(listing.currency);

  // Price snapshot frozen at booking time (amounts in integer minor units).
  const hostAmount = basePrice * nights.length;
  const total = Math.round(basePrice * MULTIPLIER) * nights.length;
  const reservationId = `res-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const now = new Date();
  const holdExpiresAt = new Date(now.getTime() + HOLD_MINUTES * 60_000).toISOString();

  const responseBody = { reservationId, status: 'PENDING_PAYMENT', total, currency, holdExpiresAt };

  const items = [
    ...nights.map(night => ({
      Put: {
        TableName: CALENDAR,
        Item: { listingId: body.listingId, night, reservationId },
        ConditionExpression: 'attribute_not_exists(night)',
      },
    })),
    {
      Put: {
        TableName: RESERVATIONS,
        Item: {
          reservationId, listingId: body.listingId, guestId: body.guestId, hostId,
          checkIn: body.checkIn, checkOut: body.checkOut, nights: nights.length,
          status: 'PENDING_PAYMENT',
          priceSnapshot: { basePrice, multiplier: MULTIPLIER, hostAmount, total, currency },
          holdExpiresAt, createdAt: now.toISOString(),
        },
      },
    },
    {
      Put: {
        TableName: IDEMPOTENCY,
        Item: {
          idempotencyKey: key, requestHash, statusCode: 202,
          responseBody: JSON.stringify(responseBody),
          expiresAt: Math.floor(now.getTime() / 1000) + 24 * 3600,
        },
        ConditionExpression: 'attribute_not_exists(idempotencyKey)',
      },
    },
  ];

  try {
    await ddb.send(new TransactWriteCommand({ TransactItems: items }));
  } catch (e) {
    if (!(e instanceof TransactionCanceledException) && (e as Error).name !== 'TransactionCanceledException') throw e;
    const reasons = (e as TransactionCanceledException).CancellationReasons ?? [];
    if (reasons.length === items.length && reasons[reasons.length - 1]?.Code === 'ConditionalCheckFailed') {
      // Same key raced with us: answer what the first request stored.
      const raced = await getIdempotency(key);
      if (raced) return replay(raced, requestHash);
    }
    log('INFO', 'dates unavailable', { listingId: body.listingId, checkIn: body.checkIn, checkOut: body.checkOut });
    return resp(409, { error: 'DATES_UNAVAILABLE' });
  }

  // Payment request for the worker. FIFO: one message group per reservation and
  // deduplication by the idempotency key, so a duplicate send is dropped by SQS.
  await sqs.send(new SendMessageCommand({
    QueueUrl: QUEUE_URL,
    MessageBody: JSON.stringify({
      type: 'PaymentRequested', eventId: randomUUID(), reservationId,
      guestId: body.guestId, hostId, amount: total, hostAmount, currency,
      paymentMethodToken: body.paymentMethodToken,
      idempotencyKey: `book:${reservationId}:auth:1`,
      occurredAt: now.toISOString(),
    }),
    MessageGroupId: reservationId,
    MessageDeduplicationId: sha256(key),
  }));
  log('INFO', 'reservation held, payment requested', { reservationId, listingId: body.listingId, nights: nights.length, total });
  return resp(202, responseBody);
}

async function getIdempotency(key: string): Promise<IdempotencyRecord | undefined> {
  const r = await ddb.send(new GetCommand({ TableName: IDEMPOTENCY, Key: { idempotencyKey: key }, ConsistentRead: true }));
  return r.Item as IdempotencyRecord | undefined;
}

function replay(item: IdempotencyRecord, requestHash: string): APIGatewayProxyResult {
  log('INFO', 'idempotent replay', { idempotencyKey: item.idempotencyKey, sameBody: item.requestHash === requestHash });
  if (item.requestHash !== requestHash) return resp(422, { error: 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY' });
  return resp(Number(item.statusCode), { ...JSON.parse(item.responseBody), replayed: true });
}

async function getReservation(reservationId: string): Promise<APIGatewayProxyResult> {
  const reservation = (await ddb.send(new GetCommand({
    TableName: RESERVATIONS, Key: { reservationId }, ConsistentRead: true,
  }))).Item;
  if (!reservation) return resp(404, { error: 'RESERVATION_NOT_FOUND' });
  const payment = (await ddb.send(new GetCommand({
    TableName: PAYMENTS, Key: { reservationId }, ConsistentRead: true,
  }))).Item ?? null;
  const ledgerEntries = (await ddb.send(new QueryCommand({
    TableName: LEDGER,
    KeyConditionExpression: 'reservationId = :r',
    ExpressionAttributeValues: { ':r': reservationId },
  }))).Items ?? [];
  return resp(200, { reservation, payment, ledgerEntries });
}
