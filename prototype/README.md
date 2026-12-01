# Delivery 4 – Vertical slice prototype (Book Accommodation + payment)

The prototype implements the most critical workflow of the Airbnb architecture: **booking an
accommodation and paying for it**. It follows the reference architecture of Delivery 3 and the
slice required by Delivery 4:

```
client/demo.ts
   │  POST /reservations (Idempotency-Key)            GET /reservations/{id}
   ▼
API Gateway (REST, stage dev)
   ▼
booking-api (Lambda, Node.js 22, TypeScript)
   ├──► DynamoDB  one transaction: night locks + reservation (PENDING_PAYMENT) + idempotency record
   └──► SQS FIFO  payment-requests.fifo  (group = reservationId, dedup = idempotency key, DLQ after 3 tries)
                     ▼
              payment-worker (Lambda, SQS event source, partial batch failures)
                     ├──► simulated external payment gateway (out of the system boundary)
                     └──► DynamoDB  one transaction: payment + reservation status + ledger entries
                                     (or compensation: release the nights)
```

Everything is written in **TypeScript**: the infrastructure is an **AWS CDK** app (CDK synthesizes
a CloudFormation template), and the two Lambda functions and the test client use the AWS SDK v3.
The layout follows the course reference projects (`bin/` + `lib/` stack, `NodejsFunction`,
`grant*` least-privilege permissions, `CfnOutput`).

The team has no AWS Academy account, so the slice runs on **[Floci](https://github.com/floci-io/floci)**,
an open-source local AWS emulator. The same CDK app and the same Lambda code run against
`http://localhost:4566` through `cdklocal`; setting `AWS_ENDPOINT=""` deploys the identical
stack to a real AWS account with the standard `cdk` CLI.

## What the demo proves

| # | Scenario | Expected result |
|---|----------|-----------------|
| 1 | Book 4 nights of `lst-001` with `tok_visa` | `202 PENDING_PAYMENT`, then `CONFIRMED`; payment `CAPTURED`; ledger: 1,070,000 = 1,000,000 host + 70,000 platform margin |
| 2 | Repeat the same request with the same `Idempotency-Key` | Same reservation returned (`replayed: true`); no second charge |
| 3 | Another guest asks for overlapping nights | `409 DATES_UNAVAILABLE` |
| 4 | Card `tok_declined` | `PAYMENT_FAILED`, payment `DECLINED`, nights released and bookable again |
| 5 | Card `tok_flaky` (gateway timeout on the first delivery) | Message returns to the queue, redelivered after the visibility timeout (90 s), then `CONFIRMED` |

## Prerequisites

* Docker (Docker Desktop on Windows/macOS), running – Floci runs each Lambda in a container
* Node.js 20 or 22 and npm
* Optional: AWS CLI, to inspect resources

No global installs are needed: the CDK CLI (`aws-cdk`), `cdklocal` (`aws-cdk-local`), `esbuild`
and `ts-node` are dev dependencies and run through `npx`.

## Run

```bash
cd prototype
./setup.sh                      # starts Floci, npm install, cdk bootstrap + deploy, seeds the listings
npm run demo                    # runs the five scenarios end to end
npm run load-test -- 200 10     # 200 bookings, 10 concurrent clients: p50/p95 latencies
npm run worker-outage -- 10 30  # disables the worker for 30 s, sends 10 bookings, measures the drain
./teardown.sh                   # cdk destroy and stops Floci
```

The logs used as evidence in the Delivery 4 report are kept in this folder: `setup.log`,
`demo.log`, `load-test.log` (with cold starts), `load-test-warm.log` and `worker-outage.log`.

On Windows run the commands from Git Bash or WSL.

`setup.sh` does, in order:

1. `docker compose up -d` (Floci on port 4566) and waits for `/_floci/health`.
2. Exports `AWS_ENDPOINT_URL=http://localhost:4566` and dummy credentials (`test`/`test`).
3. `npx cdklocal bootstrap` – creates the CDK asset bucket in Floci.
4. `npx cdklocal deploy AirbnbBookingSliceStack --outputs-file cdk-outputs.json` – bundles both
   Lambdas with esbuild, uploads them and creates the CloudFormation stack.
5. `npm run seed` – writes the two demo listings into `airbnb-listings`.

### Only look at the infrastructure

```bash
npm install
npx cdk synth     # prints the CloudFormation template (also written to cdk.out/)
```

### Inspect what happened (evidence for the report)

No AWS CLI needed:

```bash
npm run inspect                 # stack resources, functions, table counts, queue depths, recent logs
npm run inspect -- logs         # last 40 log lines of each Lambda
npm run inspect -- res-1234abcd # one reservation: record, payment, ledger lines, nights held
docker ps                       # one container per warm Lambda environment (floci-aws-airbnb-*)
docker logs -f floci            # the emulator's own log (every API call it receives)
```

Floci's web console runs at <http://localhost:4500> (tables, queues, functions, logs).

With the AWS CLI installed the same data is available directly:

```bash
export AWS_ENDPOINT_URL=http://localhost:4566 AWS_DEFAULT_REGION=us-east-1 \
       AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test
aws cloudformation describe-stacks --stack-name AirbnbBookingSliceStack
aws dynamodb scan --table-name airbnb-reservations
aws dynamodb scan --table-name airbnb-ledger
aws sqs get-queue-attributes --attribute-names ApproximateNumberOfMessages \
    --queue-url "$(node -p "require('./cdk-outputs.json').AirbnbBookingSliceStack.PaymentDlqUrl")"
aws logs tail /aws/lambda/airbnb-payment-worker
```

Floci also has a web console at <http://localhost:4566/_floci/ui>.

### Real AWS / AWS Academy

```bash
AWS_ENDPOINT="" ./setup.sh                                   # own account
AWS_ENDPOINT="" LAB_ROLE_ARN=arn:aws:iam::<account>:role/LabRole ./setup.sh   # Learner Lab
AWS_ENDPOINT="" npm run demo
```

With `LAB_ROLE_ARN` the functions use the existing LabRole instead of creating IAM roles. This
path was not tested by the team (no Academy account); in a Learner Lab `cdk bootstrap` itself
may be denied because it creates IAM roles.

## Layout

| Path | Content |
|------|---------|
| `docs/diagram/` | Architecture diagram in the course-guide style (`prototype-aws.drawio`, `.svg`, `.pdf`), generated by `build_prototype_diagram.py` with the course `diagramlib.py` |
| `docker-compose.yml` | Floci emulator (port 4566, Docker socket for Lambda containers) |
| `cdk.json`, `package.json`, `tsconfig.json` | CDK app configuration (context: `prefix`, `pricingMultiplier`, `labRoleArn`) |
| `infrastructure/bin/booking-slice.ts` | CDK app entry point |
| `infrastructure/lib/booking-slice-stack.ts` | The stack: 6 DynamoDB tables, SQS FIFO queue + DLQ, 2 Lambda functions with least-privilege roles, SQS event source, REST API |
| `src/booking-api/index.ts` | Reservation entry point (hold + idempotency + enqueue) |
| `src/payment-worker/index.ts` | Payment consumer (charge, ledger split, compensation) |
| `scripts/seed-listings.ts` | Seeds the two demo listings after the deploy |
| `client/demo.ts` | Test client for the complete flow |
| `client/load-test.ts` | Load test (latency percentiles, throughput) |
| `client/worker-outage.ts` | Resilience experiment: worker unavailable, no message lost |

## Differences from the Delivery 3 design (and why)

| Delivery 3 | Prototype | Reason |
|------------|-----------|--------|
| ECS Fargate services behind an internal ALB | Lambda functions | The slice allows Lambda; no load balancer or VPC needed to show the flow |
| RDS PostgreSQL (exclusion constraint, ledger) | DynamoDB with conditional writes and transactions | One item per night with `attribute_not_exists` gives the same no-double-booking guarantee; much faster to provision locally |
| Synchronous call Reservation → Payment Coordination, events through EventBridge | booking-api enqueues the payment in SQS; the worker updates the reservation | Required slice shape (service → queue → worker); still one payment per reservation and idempotent end to end |
| External payment gateway | In-code simulator (`tok_visa`, `tok_declined`, `tok_flaky`) | The gateway is outside the system boundary |
| Hold expiry with EventBridge Scheduler | Not implemented (`holdExpiresAt` stored) | Out of the slice; noted for the report |
| Listings managed by the Listing service | Two listings seeded by `scripts/seed-listings.ts` | The Listing service is out of the slice |
