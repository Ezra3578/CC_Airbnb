#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { BookingSliceStack } from '../lib/booking-slice-stack';

const app = new cdk.App();
new BookingSliceStack(app, 'AirbnbBookingSliceStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1' },
  prefix: app.node.tryGetContext('prefix') ?? 'airbnb',
  pricingMultiplier: app.node.tryGetContext('pricingMultiplier') ?? '1.07',
  // AWS Academy: pass -c labRoleArn=arn:aws:iam::<account>:role/LabRole (IAM roles cannot be created there).
  labRoleArn: app.node.tryGetContext('labRoleArn'),
});
