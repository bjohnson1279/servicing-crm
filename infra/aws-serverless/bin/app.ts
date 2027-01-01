#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { readConfig } from '../lib/config';
import { ServicingCrmServerlessStack } from '../lib/servicing-crm-serverless-stack';

const app = new cdk.App();
const config = readConfig(name => app.node.tryGetContext(name)?.toString());

new ServicingCrmServerlessStack(app, `servicing-crm-${config.stageName}`, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || 'us-east-1',
  },
  ...config,
});
