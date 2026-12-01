import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';

export interface BookingSliceStackProps extends cdk.StackProps {
  /** Prefix of every physical name (tables, queues, functions). */
  prefix: string;
  /** Stands in for the Pricing Engine multiplier frozen in the price snapshot. */
  pricingMultiplier: string;
  /** Existing execution role (AWS Academy LabRole). Empty = create a least-privilege role per function. */
  labRoleArn?: string;
}

// Vertical slice:
//   Client -> API Gateway -> booking-api (Lambda) -> DynamoDB + SQS FIFO -> payment-worker (Lambda)
export class BookingSliceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: BookingSliceStackProps) {
    super(scope, id, props);
    const p = props.prefix;

    // ------------------------------------------------------------------ DynamoDB
    const table = (name: string, partitionKey: string, sortKey?: string, ttl?: string) =>
      new dynamodb.Table(this, `${name}Table`, {
        tableName: `${p}-${name.toLowerCase()}`,
        partitionKey: { name: partitionKey, type: dynamodb.AttributeType.STRING },
        sortKey: sortKey ? { name: sortKey, type: dynamodb.AttributeType.STRING } : undefined,
        timeToLiveAttribute: ttl,
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,   // lab only
      });

    const listings = table('Listings', 'listingId');
    const reservations = table('Reservations', 'reservationId');
    // One item per (listing, night): a conditional put is the lock that prevents double booking.
    const calendar = table('Calendar', 'listingId', 'night');
    const idempotency = table('Idempotency', 'idempotencyKey', undefined, 'expiresAt');
    const payments = table('Payments', 'reservationId');
    const ledger = table('Ledger', 'reservationId', 'entryId');

    // ------------------------------------------------------------------ SQS (FIFO + DLQ)
    const paymentDlq = new sqs.Queue(this, 'PaymentRequestsDlq', {
      queueName: `${p}-payment-requests-dlq.fifo`,
      fifo: true,
      retentionPeriod: cdk.Duration.days(14),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const paymentQueue = new sqs.Queue(this, 'PaymentRequests', {
      queueName: `${p}-payment-requests.fifo`,
      fifo: true,
      visibilityTimeout: cdk.Duration.seconds(90),   // 6x the worker timeout
      retentionPeriod: cdk.Duration.days(4),
      deadLetterQueue: { queue: paymentDlq, maxReceiveCount: 3 },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ------------------------------------------------------------------ Lambda
    const labRole = props.labRoleArn
      ? iam.Role.fromRoleArn(this, 'LabRole', props.labRoleArn, { mutable: false })
      : undefined;

    const tableEnv = {
      LISTINGS_TABLE: listings.tableName,
      RESERVATIONS_TABLE: reservations.tableName,
      CALENDAR_TABLE: calendar.tableName,
      IDEMPOTENCY_TABLE: idempotency.tableName,
      PAYMENTS_TABLE: payments.tableName,
      LEDGER_TABLE: ledger.tableName,
    };

    const fnDefaults = (name: string): NodejsFunctionProps => ({
      functionName: `${p}-${name}`,
      entry: path.join(__dirname, '..', '..', 'src', name, 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      role: labRole,
      logGroup: new logs.LogGroup(this, `${name}Logs`, {
        logGroupName: `/aws/lambda/${p}-${name}`,
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,   // lab only
      }),
      // The AWS SDK v3 is bundled (not taken from the runtime) so the same code runs on Floci and on AWS.
      bundling: { minify: true, sourceMap: true, externalModules: [] },
    });

    const bookingApi = new NodejsFunction(this, 'BookingApiFn', {
      ...fnDefaults('booking-api'),
      timeout: cdk.Duration.seconds(10),
      environment: {
        ...tableEnv,
        PAYMENT_QUEUE_URL: paymentQueue.queueUrl,
        PRICING_MULTIPLIER: props.pricingMultiplier,
        HOLD_MINUTES: '10',
      },
    });

    const paymentWorker = new NodejsFunction(this, 'PaymentWorkerFn', {
      ...fnDefaults('payment-worker'),
      timeout: cdk.Duration.seconds(15),
      environment: tableEnv,
    });

    // Least privilege: each function gets only the tables and queue actions it uses.
    listings.grantReadData(bookingApi);
    for (const t of [reservations, calendar, idempotency]) t.grantReadWriteData(bookingApi);
    for (const t of [payments, ledger]) t.grantReadData(bookingApi);
    paymentQueue.grantSendMessages(bookingApi);

    for (const t of [reservations, calendar, payments, ledger]) t.grantReadWriteData(paymentWorker);

    // SQS -> worker. Partial batch responses: only the failed messages return to the queue.
    paymentWorker.addEventSource(new SqsEventSource(paymentQueue, {
      batchSize: 5,
      reportBatchItemFailures: true,
    }));

    // ------------------------------------------------------------------ API Gateway (REST)
    const api = new apigateway.RestApi(this, 'BookingApi', {
      restApiName: `${p}-booking`,
      deployOptions: { stageName: 'dev' },
      cloudWatchRole: false,   // no account-level role (not allowed in AWS Academy, not needed locally)
    });
    const integration = new apigateway.LambdaIntegration(bookingApi);   // AWS_PROXY
    // The JWT authorizer of Identity & Access is out of the slice: methods use no authorization.
    const reservationsResource = api.root.addResource('reservations');
    reservationsResource.addMethod('POST', integration);
    reservationsResource.addResource('{reservationId}').addMethod('GET', integration);

    // ------------------------------------------------------------------ Outputs
    new cdk.CfnOutput(this, 'ApiUrl', { value: api.url });
    new cdk.CfnOutput(this, 'ApiId', { value: api.restApiId });
    new cdk.CfnOutput(this, 'ApiStage', { value: api.deploymentStage.stageName });
    new cdk.CfnOutput(this, 'ListingsTableName', { value: listings.tableName });
    new cdk.CfnOutput(this, 'PaymentQueueUrl', { value: paymentQueue.queueUrl });
    new cdk.CfnOutput(this, 'PaymentDlqUrl', { value: paymentDlq.queueUrl });
  }
}
