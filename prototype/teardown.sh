#!/usr/bin/env bash
# Destroys the stack and, on Floci, stops the emulator.
set -euo pipefail
cd "$(dirname "$0")"
ENDPOINT="${AWS_ENDPOINT-http://localhost:4566}"

if [ -n "$ENDPOINT" ]; then
  export AWS_ENDPOINT_URL="$ENDPOINT" AWS_ENDPOINT_URL_S3="$ENDPOINT"
  export AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-test}" AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-test}"
  export AWS_REGION="${AWS_REGION:-us-east-1}" AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-us-east-1}"
  hostport="${ENDPOINT#*://}"
  export LOCALSTACK_HOSTNAME="${hostport%%:*}" EDGE_PORT="${hostport##*:}"
  CDK="npx cdklocal"
else
  CDK="npx cdk"
fi

CTX=()
[ -n "${LAB_ROLE_ARN:-}" ] && CTX=(-c "labRoleArn=$LAB_ROLE_ARN")

$CDK destroy AirbnbBookingSliceStack "${CTX[@]}" --force
rm -f cdk-outputs.json
if [ -n "$ENDPOINT" ]; then docker compose down; fi
