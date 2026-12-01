/**
 * Seeds the two listings used by the demo (amounts in integer minor units, COP).
 * Run by setup.sh after `cdk deploy`; reads the table name from cdk-outputs.json.
 * The SDK reads AWS_ENDPOINT_URL, so it writes to Floci or to real AWS.
 */
import { readFileSync } from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

const outputs = JSON.parse(readFileSync(path.join(__dirname, '..', 'cdk-outputs.json'), 'utf8'));
const tableName: string = outputs.AirbnbBookingSliceStack.ListingsTableName;

const listings = [
  { listingId: 'lst-001', hostId: 'host-678', title: 'Apartment in Chapinero', basePrice: 250000, currency: 'COP' },
  { listingId: 'lst-002', hostId: 'host-912', title: 'Cabin in Guatavita', basePrice: 180000, currency: 'COP' },
];

async function main() {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  for (const item of listings) {
    await ddb.send(new PutCommand({ TableName: tableName, Item: item }));
    console.log(`  seeded ${item.listingId} (${item.title}) into ${tableName}`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
