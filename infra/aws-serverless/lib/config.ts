import { existsSync } from 'fs';
import * as path from 'path';
import { OPTIONAL_SECRET_KEYS, OptionalSecretKey, PortalName, ServerlessBackendName, ServicingCrmServerlessStackProps } from './servicing-crm-serverless-stack';

const BACKENDS: ServerlessBackendName[] = ['express-api', 'graphql-api', 'fastapi-api'];
const BOOKING_RULES = ['BOOKING_OPEN_DAYS', 'BOOKING_MIN_NOTICE_HOURS', 'BOOKING_BLACKOUT_DATES'];

const list = (value?: string) => (value ?? '').split(',').map(item => item.trim()).filter(Boolean);

function choices<T extends string>(name: string, value: string | undefined, allowed: readonly T[]): T[] {
  const chosen = list(value);
  const unknown = chosen.filter(item => !allowed.includes(item as T));
  if (unknown.length) throw new Error(`Unknown ${name}: ${unknown.join(', ')}. Choose from: ${allowed.join(', ')}`);
  return chosen as T[];
}

/** Turns `-c name=value` options into stack settings. Nothing secret is passed this way. */
export function readConfig(
  context: (name: string) => string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  appsRoot = path.resolve(__dirname, '../../../apps')
): Omit<ServicingCrmServerlessStackProps, keyof import('aws-cdk-lib').StackProps> {
  const stageName = context('stageName') || 'staging';
  if (!/^[a-z][a-z0-9-]{0,19}$/.test(stageName)) throw new Error('stageName: use lowercase letters, digits and hyphens');
  const schedules = context('schedules') ?? 'on';
  if (!['on', 'off'].includes(schedules)) throw new Error('schedules must be on or off');
  const backends = choices('backends', context('backends') || 'express-api', BACKENDS);
  // Customer sign-in and online booking exist only in Express, and the portals use the first backend.
  if (backends[0] !== 'express-api') throw new Error('backends must start with express-api: the portals need it');

  const portals = Object.fromEntries((['customer', 'admin'] as PortalName[]).map(name => {
    const dist = path.join(appsRoot, `${name}-portal`, 'dist');
    if (!existsSync(path.join(dist, 'index.html'))) {
      throw new Error(`The ${name} portal is not built (${dist}). Run "npm run build:portals" first.`);
    }
    return [name, dist];
  })) as Record<PortalName, string>;

  return {
    stageName,
    backends,
    portals,
    secretName: context('secretName') || `servicing-crm/${stageName}`,
    optionalSecrets: choices<OptionalSecretKey>('optionalSecrets', context('optionalSecrets'), OPTIONAL_SECRET_KEYS),
    secretsRevision: context('secretsRevision'),
    schedulesEnabled: schedules === 'on',
    bookingRules: Object.fromEntries(BOOKING_RULES.filter(name => env[name]).map(name => [name, env[name]!])),
  };
}
