import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vm from 'node:vm';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { readConfig } from '../lib/config';
import { SECRET_KEYS, ServicingCrmServerlessStack } from '../lib/servicing-crm-serverless-stack';

const apps = mkdtempSync(path.join(tmpdir(), 'crm-apps-'));
for (const name of ['customer', 'admin']) {
  mkdirSync(path.join(apps, `${name}-portal`, 'dist'), { recursive: true });
  writeFileSync(path.join(apps, `${name}-portal`, 'dist', 'index.html'), name);
}
const config = (options: Record<string, string> = {}, env = {}) => readConfig(name => options[name], env, apps);
function synth(options?: Record<string, string>, env?: Record<string, string>) {
  const stack = new ServicingCrmServerlessStack(new cdk.App(), 'test', {
    env: { account: '123456789012', region: 'us-west-2' }, ...config(options, env),
  });
  return Template.fromStack(stack);
}
const apiFunctions = (template: Template) => Object.entries(template.findResources('AWS::Lambda::Function'))
  .filter(([, resource]) => resource.Properties.PackageType === 'Image');
const template = synth();

test('deploys Express only, with its three handlers', () => {
  const commands = apiFunctions(template).map(([, f]) => f.Properties.ImageConfig.Command[0]).sort();
  assert.deepEqual(commands, ['dist/lambda.handler', 'dist/workerLambda.handler', 'dist/wsLambda.handler']);
});

test('every function gets sign-in, email and database settings', () => {
  for (const [id, f] of apiFunctions(template)) {
    const variables = f.Properties.Environment.Variables;
    for (const key of [...SECRET_KEYS, 'CUSTOMER_PORTAL_URL', 'PUBLIC_API_URL']) assert.ok(variables[key], `${id} lacks ${key}`);
    assert.match(JSON.stringify(variables.CUSTOMER_PORTAL_URL), /CustomerPortalDistribution/);
  }
});

test('secrets are only references in the template', () => {
  for (const [, f] of apiFunctions(template)) {
    for (const key of SECRET_KEYS) {
      assert.equal(f.Properties.Environment.Variables[key],
        `{{resolve:secretsmanager:servicing-crm/staging:SecretString:${key}::}}`);
    }
  }
});

test('a new secrets revision changes the functions, so that they read the secret again', () => {
  const revision = (t: Template) => apiFunctions(t).map(([, f]) => f.Properties.Environment.Variables.SECRETS_REVISION);
  assert.deepEqual(revision(synth({ secretsRevision: '2' })), ['2', '2', '2']);
});

test('both portals serve /api uncached from the API, and no error page hides its answers', () => {
  const distributions = Object.values(template.findResources('AWS::CloudFront::Distribution'));
  assert.equal(distributions.length, 2);
  for (const { Properties: { DistributionConfig: d } } of distributions) {
    const [api] = d.CacheBehaviors;
    assert.equal(api.PathPattern, '/api/*');
    assert.equal(api.CachePolicyId, '4135ea2d-6df8-44a3-9df3-4b5a84be39ad'); // CachingDisabled
    assert.equal(api.OriginRequestPolicyId, 'b689b0a8-53d0-40ab-baf2-68738e2966ac'); // AllViewerExceptHostHeader
    assert.ok(api.AllowedMethods.includes('POST'));
    assert.equal(d.CustomErrorResponses, undefined);
  }
});

test('page addresses load the app, and files keep their own address', () => {
  const [code] = Object.values(template.findResources('AWS::CloudFront::Function')).map(f => f.Properties.FunctionCode);
  const rewrite = (uri: string) => vm.runInNewContext(`${code}; handler({ request: { uri: ${JSON.stringify(uri)} } }).uri`);
  assert.equal(rewrite('/sign-in'), '/index.html');
  assert.equal(rewrite('/visits/1/reschedule'), '/index.html');
  assert.equal(rewrite('/'), '/index.html');
  assert.equal(rewrite('/assets/index-Ab1.js'), '/assets/index-Ab1.js');
});

test('scheduled jobs run by default and can be switched off', () => {
  const states = (t: Template) => Object.values(t.findResources('AWS::Events::Rule')).map(r => r.Properties.State);
  assert.deepEqual(states(template), Array(7).fill('ENABLED'));
  assert.deepEqual(states(synth({ schedules: 'off' })), Array(7).fill('DISABLED'));
});

test('uploads are kept in prod and removed with any other stage', () => {
  const policy = (t: Template) => Object.entries(t.findResources('AWS::S3::Bucket')).find(([id]) => id.startsWith('Uploads'))![1].DeletionPolicy;
  assert.equal(policy(template), 'Delete');
  assert.equal(policy(synth({ stageName: 'prod' })), 'Retain');
});

test('optional secrets and booking rules are passed on', () => {
  const [[, f]] = apiFunctions(synth({ optionalSecrets: 'STRIPE_SECRET_KEY' }, { BOOKING_OPEN_DAYS: '1,2,3,4,5,6' }));
  assert.match(f.Properties.Environment.Variables.STRIPE_SECRET_KEY, /^\{\{resolve:/);
  assert.equal(f.Properties.Environment.Variables.BOOKING_OPEN_DAYS, '1,2,3,4,5,6');
  assert.equal(f.Properties.Environment.Variables.TWILIO_AUTH_TOKEN, undefined);
});

test('mistakes are reported before anything is deployed', () => {
  assert.throws(() => config({ optionalSecrets: 'STRIPE' }), /Unknown optionalSecrets: STRIPE/);
  assert.throws(() => config({ backends: 'graphql-api' }), /start with express-api/);
  assert.throws(() => config({ schedules: 'no' }), /on or off/);
  assert.throws(() => config({ stageName: 'Prod!' }), /stageName/);
  assert.throws(() => readConfig(() => undefined, {}, path.join(apps, 'none')), /build:portals/);
});
