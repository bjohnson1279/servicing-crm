# Servicing CRM on AWS serverless

This CDK stack runs the CRM without servers: the Express API on Lambda, the customer
and admin portals on CloudFront, and the scheduled jobs on EventBridge. It uses the same
code as Docker Compose, which is unchanged.

| Part | Runs on |
| --- | --- |
| Customer portal, admin portal | S3 and CloudFront, with the API under `/api` on the same address |
| Express API | Lambda behind an API Gateway HTTP API |
| Emails, reminders, recurring jobs, charges | One worker Lambda, started by 7 EventBridge schedules |
| Uploads | S3 |
| Database, email server | Yours: the stack only needs their addresses |

## Deploy to staging

You need Node 24, Docker running, and the AWS CLI signed in to your account. Commands run
in this folder (`infra/aws-serverless`). Use one region for everything; the examples use
`us-west-2`. First get the code and tools:

```bash
git submodule update --init ../../backends/express-api ../../apps/customer-portal ../../apps/admin-portal
npm ci
```

### 1. Create the database

Create an empty PostgreSQL 16 or newer database that Lambda can reach over the internet,
because the stack has no VPC. [Neon](https://neon.com) fits: it runs in AWS regions and
pauses when idle. Copy two addresses from it: the **direct** one for migrations and the
**pooled** one for the app.

Set `MIGRATION_DATABASE_URL` to the direct address, then apply every migration:

```bash
node scripts/staging-db.mjs migrate
```

It also loads the demo company. It records what it applied, so you can run it again later
to apply only new migrations. It refuses a database that already has CRM tables of its own.

### 2. Make the demo accounts usable

The demo accounts have no working password, and their email addresses could belong to
strangers. Set these variables, then run the command:

| Variable | Value |
| --- | --- |
| `STAFF_EMAIL` | Your address, for the admin portal |
| `STAFF_PASSWORD` | At least 12 characters |
| `CUSTOMER_EMAIL` | A different address you can read, such as `you+customer@...` |
| `TIMEZONE` | The company's time zone, such as `America/Denver` |

```bash
node scripts/staging-db.mjs accounts
```

All other demo addresses change to `@example.test`, which cannot receive mail.

### 3. Set up email

In Amazon SES, verify a sender address and your `CUSTOMER_EMAIL`, then create SMTP
credentials. Leave SES in its sandbox: it then delivers only to verified addresses, so
staging cannot email a real customer by mistake.

### 4. Store the secrets

Copy `staging-secret.example.json` to `staging-secret.json`, which git ignores, and fill it in.
All three database addresses can be the pooled one. For each random value, run:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Then store it and delete the file:

```bash
aws secretsmanager create-secret --region us-west-2 --name servicing-crm/staging --secret-string file://staging-secret.json
```

The values never appear in the CloudFormation template. They do become environment
variables of the functions, so anyone who can view those functions in AWS can read them.

### 5. Deploy

```bash
npm run build:portals
npx cdk bootstrap
npx cdk diff
npx cdk deploy
```

`bootstrap` is needed once per account and region. CDK uses the region of your AWS CLI
profile. The deploy prints `CustomerPortalUrl`, `AdminPortalUrl` and `WorkerFunctionName`.

### 6. Check it

1. Open `CustomerPortalUrl`, enter `CUSTOMER_EMAIL`, and sign in with the emailed link.
2. Book a visit. Its email arrives within about a minute.
3. Move the visit, then cancel it. Each sends an email.
4. Open `AdminPortalUrl`, sign in as `STAFF_EMAIL`, and find the visit on the dispatch board.

If something fails, read the function's log group in CloudWatch. Logs are kept for two weeks.

## Options

Pass these to `cdk` as `-c name=value`. Use the same ones on every deploy.

| Option | Default | Meaning |
| --- | --- | --- |
| `stageName` | `staging` | Names the stack. `prod` keeps uploads when the stack is deleted |
| `schedules` | `on` | `off` stops all scheduled jobs |
| `secretsRevision` | `1` | Change it after editing the secret, or the functions keep the old values |
| `optionalSecrets` | none | Extra keys the secret holds, separated by commas: `REDIS_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` |
| `secretName` | `servicing-crm/<stageName>` | Name of the secret |
| `backends` | `express-api` | Can add `graphql-api` and `fastapi-api`. Neither has been tried on Lambda |

Online booking rules come from the environment variables `BOOKING_OPEN_DAYS`,
`BOOKING_MIN_NOTICE_HOURS` and `BOOKING_BLACKOUT_DATES` when you deploy. They are described
in `docs/docker-runtime.md`.

## Database cost

The email job runs every minute, so the database never goes idle. On Neon's smallest size
that is about 183 compute hours a month, and the free plan includes 100. Deploy with
`-c schedules=off` while you are not testing. You can still send waiting emails by hand:

```bash
aws lambda invoke --function-name WORKER_FUNCTION_NAME --payload fileb://events/notifications.json out.json
```

## Release a new version

Run the migrations **before** deploying the code, because the new code reads the new columns:

```bash
git submodule update --init ../../backends/express-api ../../apps/customer-portal ../../apps/admin-portal
node scripts/staging-db.mjs migrate
npm run build:portals
npx cdk deploy
```

## Remove it

`npx cdk destroy` deletes everything in the stack, including uploads unless the stage is
`prod`. The database, the secret and the SES addresses stay until you delete them.

## What does not work here yet

- **Live updates.** The portals listen on `/api/events`, which needs a server that stays
  on. On Lambda it answers 204 and pages update when reloaded. The stack has a WebSocket
  API for this, but the portals do not connect to it.
- **Technician portal.** It has no sign-in page yet, so it is not deployed.
- **Laravel.** Lambda has no built-in PHP. It can run PHP through [Bref](https://bref.sh)
  or a container image, but customer sign-in and online booking exist only in Express.
- **Database roles.** All three database addresses share one login, as in Docker Compose.
