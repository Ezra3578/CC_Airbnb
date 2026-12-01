#!/usr/bin/env bash
# Provisions the vertical slice with AWS CDK (TypeScript).
#   Floci (default):  ./setup.sh
#   Real AWS:         AWS_ENDPOINT="" ./setup.sh        (AWS Academy: also LAB_ROLE_ARN=arn:aws:iam::<acct>:role/LabRole)
set -euo pipefail
cd "$(dirname "$0")"
ENDPOINT="${AWS_ENDPOINT-http://localhost:4566}"

for bin in node npm; do
  command -v "$bin" >/dev/null || { echo "Missing dependency: $bin"; exit 1; }
done

if [ -n "$ENDPOINT" ]; then
  command -v docker >/dev/null || { echo "Missing dependency: docker"; exit 1; }
  echo "Starting Floci..."
  docker compose up -d
  echo -n "Waiting for Floci on $ENDPOINT"
  for _ in $(seq 1 60); do
    if curl -sf -o /dev/null "$ENDPOINT/_floci/health"; then echo " ok"; break; fi
    echo -n "."; sleep 2
  done
  echo "Pre-pulling the Lambda runtime image (first run only)..."
  docker pull -q public.ecr.aws/lambda/nodejs:22 >/dev/null || true

  # Everything (CDK CLI, cdklocal, SDK in the seed script) goes to Floci with dummy credentials.
  export AWS_ENDPOINT_URL="$ENDPOINT" AWS_ENDPOINT_URL_S3="$ENDPOINT"
  export AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-test}" AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-test}"
  export AWS_REGION="${AWS_REGION:-us-east-1}" AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-us-east-1}"
  hostport="${ENDPOINT#*://}"
  export LOCALSTACK_HOSTNAME="${hostport%%:*}" EDGE_PORT="${hostport##*:}"
  CDK="npx cdklocal"
else
  CDK="npx cdk"
fi

echo "Installing dependencies..."
npm install --no-audit --no-fund

CTX=()
[ -n "${LAB_ROLE_ARN:-}" ] && CTX=(-c "labRoleArn=$LAB_ROLE_ARN")

echo "Bootstrapping CDK (S3 asset bucket, once per account/region)..."
$CDK bootstrap "${CTX[@]}"

echo "Deploying AirbnbBookingSliceStack..."
$CDK deploy AirbnbBookingSliceStack "${CTX[@]}" --require-approval never --outputs-file cdk-outputs.json

echo "Seeding listings..."
npm run --silent seed

echo
echo "Stack deployed. Run the demo with:  npm run demo"
