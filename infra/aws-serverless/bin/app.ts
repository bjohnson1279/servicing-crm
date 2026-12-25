#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ServicingCrmServerlessStack } from '../lib/servicing-crm-serverless-stack';

const app = new cdk.App();

new ServicingCrmServerlessStack(app, 'ServicingCrmServerlessStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || 'us-east-1',
  },
  stageName: app.node.tryGetContext('stageName') || process.env.STAGE_NAME || 'prod',
  databaseUrl: app.node.tryGetContext('databaseUrl') || process.env.DATABASE_URL || '',
  authDatabaseUrl: app.node.tryGetContext('authDatabaseUrl') || process.env.AUTH_DATABASE_URL || '',
  workerDatabaseUrl: app.node.tryGetContext('workerDatabaseUrl') || process.env.WORKER_DATABASE_URL || '',
  redisUrl: app.node.tryGetContext('redisUrl') || process.env.REDIS_URL || '',
  jwtSecret: app.node.tryGetContext('jwtSecret') || process.env.JWT_SECRET || '',
});
