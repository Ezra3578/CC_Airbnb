/**
 * Shows what is deployed and what happened in Floci (or AWS), without the AWS CLI.
 *
 * Usage:
 *   npm run inspect                 # stack, functions, tables, queues and recent logs
 *   npm run inspect -- logs         # only the recent Lambda logs
 *   npm run inspect -- res-1234abcd # one reservation with its payment and ledger lines
 */
import { CloudFormationClient, DescribeStackResourcesCommand, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { LambdaClient, GetFunctionConfigurationCommand, ListEventSourceMappingsCommand } from '@aws-sdk/client-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { awsConfig, outputs } from './common';

const STACK = 'AirbnbBookingSliceStack';
const PREFIX = 'airbnb';
const TABLES = ['listings', 'calendar', 'reservations', 'idempotency', 'payments', 'ledger'];
const FUNCTIONS = [`${PREFIX}-booking-api`, `${PREFIX}-payment-worker`];

const cfn = new CloudFormationClient(awsConfig());
const lambda = new LambdaClient(awsConfig());
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient(awsConfig()));
const sqs = new SQSClient(awsConfig());
const logs = new CloudWatchLogsClient(awsConfig());

const title = (s: string) => console.log(`\n=== ${s} ${'='.repeat(Math.max(0, 70 - s.length))}`);
const pad = (s: unknown, n: number) => String(s ?? '').padEnd(n);

async function stack() {
  title(`CloudFormation stack ${STACK}`);
  const s = (await cfn.send(new DescribeStacksCommand({ StackName: STACK }))).Stacks?.[0];
  console.log(`status: ${s?.StackStatus}   created: ${s?.CreationTime?.toISOString()}`);
  const res = (await cfn.send(new DescribeStackResourcesCommand({ StackName: STACK }))).StackResources ?? [];
  const byType = new Map<string, number>();
  for (const r of res) byType.set(r.ResourceType!, (byType.get(r.ResourceType!) ?? 0) + 1);
  console.log(`${res.length} resources:`);
  for (const [t, n] of [...byType].sort()) console.log(`  ${pad(n, 3)} ${t}`);
}

async function functions() {
  title('Lambda functions');
  for (const name of FUNCTIONS) {
    const f = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: name }));
    console.log(`${pad(name, 26)} ${pad(f.Runtime, 11)} ${pad(`${f.MemorySize} MB`, 8)} timeout ${pad(`${f.Timeout} s`, 6)} state ${f.State}`);
  }
  const m = (await lambda.send(new ListEventSourceMappingsCommand({ FunctionName: FUNCTIONS[1] }))).EventSourceMappings ?? [];
  for (const e of m) console.log(`  event source: ${e.EventSourceArn?.split(':').pop()} -> ${FUNCTIONS[1]}  state=${e.State} batch=${e.BatchSize}`);
}

async function tables() {
  title('DynamoDB tables (item counts)');
  for (const t of TABLES) {
    const r = await ddb.send(new ScanCommand({ TableName: `${PREFIX}-${t}`, Select: 'COUNT' }));
    console.log(`  ${pad(`${PREFIX}-${t}`, 22)} ${r.Count} items`);
  }
  const res = (await ddb.send(new ScanCommand({ TableName: `${PREFIX}-reservations` }))).Items ?? [];
  const byStatus: Record<string, number> = {};
  for (const r of res) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  console.log(`  reservations by status: ${JSON.stringify(byStatus)}`);
  const latest = res.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 5);
  console.log('  latest reservations:');
  for (const r of latest) {
    console.log(`    ${pad(r.reservationId, 13)} ${pad(r.listingId, 8)} ${r.checkIn} -> ${r.checkOut}  ${pad(r.status, 16)} total ${r.priceSnapshot?.total} ${r.priceSnapshot?.currency}`);
  }
}

async function queues() {
  title('SQS queues');
  const out = outputs();
  for (const [name, url] of [['payment-requests.fifo', out.PaymentQueueUrl], ['payment-requests-dlq.fifo', out.PaymentDlqUrl]]) {
    const a = (await sqs.send(new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'VisibilityTimeout'],
    }))).Attributes ?? {};
    console.log(`  ${pad(name, 27)} waiting=${a.ApproximateNumberOfMessages}  in-flight=${a.ApproximateNumberOfMessagesNotVisible}  visibility=${a.VisibilityTimeout ?? '-'} s`);
  }
}

async function recentLogs(limit = 15) {
  for (const name of FUNCTIONS) {
    title(`Last log lines of ${name}`);
    try {
      const r = await logs.send(new FilterLogEventsCommand({
        logGroupName: `/aws/lambda/${name}`, startTime: Date.now() - 6 * 3600_000,
      }));
      const events = (r.events ?? []).filter(e => e.message?.trim()).slice(-limit);
      if (!events.length) console.log('  (no log events in the last 6 hours)');
      for (const e of events) console.log(`  ${new Date(e.timestamp!).toISOString().slice(11, 19)}  ${e.message!.trim().slice(0, 160)}`);
    } catch (e) {
      console.log(`  logs not available: ${(e as Error).message}`);
    }
  }
}

async function reservation(id: string) {
  title(`Reservation ${id}`);
  const r = (await ddb.send(new GetCommand({ TableName: `${PREFIX}-reservations`, Key: { reservationId: id } }))).Item;
  if (!r) { console.log('  not found'); return; }
  console.log(JSON.stringify(r, null, 2));
  title('Payment');
  const p = (await ddb.send(new GetCommand({ TableName: `${PREFIX}-payments`, Key: { reservationId: id } }))).Item;
  console.log(p ? JSON.stringify(p, null, 2) : '  (no payment yet)');
  title('Ledger lines');
  const l = (await ddb.send(new QueryCommand({
    TableName: `${PREFIX}-ledger`, KeyConditionExpression: 'reservationId = :r', ExpressionAttributeValues: { ':r': id },
  }))).Items ?? [];
  for (const e of l) console.log(`  ${pad(e.direction, 7)} ${pad(e.account, 24)} ${e.amount} ${e.currency}`);
  const debit = l.filter(e => e.direction === 'DEBIT').reduce((s, e) => s + Number(e.amount), 0);
  const credit = l.filter(e => e.direction === 'CREDIT').reduce((s, e) => s + Number(e.amount), 0);
  if (l.length) console.log(`  balanced: ${debit === credit} (debits ${debit} = credits ${credit})`);
  title('Calendar nights held');
  const n = (await ddb.send(new QueryCommand({
    TableName: `${PREFIX}-calendar`, KeyConditionExpression: 'listingId = :l', ExpressionAttributeValues: { ':l': r.listingId },
  }))).Items ?? [];
  const mine = n.filter(x => x.reservationId === id).map(x => x.night);
  console.log(`  ${mine.length ? mine.join(', ') : '(none: released or never held)'}`);
}

async function main() {
  const arg = process.argv[2];
  if (arg?.startsWith('res-')) return reservation(arg);
  if (arg === 'logs') return recentLogs(40);
  await stack();
  await functions();
  await tables();
  await queues();
  await recentLogs();
}

main().catch(err => { console.error(err); process.exit(1); });
