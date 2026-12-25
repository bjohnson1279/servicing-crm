# Servicing CRM — Dual-Mode Serverless (AWS Lambda + CDK) & Docker Deployment

This CDK stack deploys `backends/express-api` as AWS Lambda container images (HTTP API, WebSocket API, and EventBridge-scheduled Worker) from the **exact same codebase and Dockerfile** used for single-server and Docker Compose deployments.

## Mode 1: Single Server / Docker Container (Default)

No AWS services or changes required — the default `Dockerfile` stage (`server`) runs Fastify with in-process crons, local `uploads/` storage, and in-memory `/api/events` SSE:

```bash
docker compose up --build express-api
# or standalone:
docker build -t servicing-crm-express ./backends/express-api
docker run -p 8000:8000 --env-file .env servicing-crm-express
```

## Mode 2: AWS Lambda (Container Images + CDK)

Build the Lambda target locally (e.g. to test with AWS Lambda RIE):

```bash
docker build --target lambda -t servicing-crm-express-lambda ./backends/express-api
```

Synthesize and deploy with AWS CDK:

```bash
cd infra/aws-serverless
npm install
npx cdk synth \
  -c stageName=staging \
  -c databaseUrl="$DATABASE_URL" \
  -c authDatabaseUrl="$AUTH_DATABASE_URL" \
  -c workerDatabaseUrl="$WORKER_DATABASE_URL" \
  -c redisUrl="$REDIS_URL" \
  -c jwtSecret="$JWT_SECRET"
npx cdk deploy
```

> **Production note:** Point `DATABASE_URL` / `AUTH_DATABASE_URL` / `WORKER_DATABASE_URL` at an **RDS Proxy** (or PgBouncer in transaction pooling mode) and store `JWT_SECRET` in AWS Secrets Manager.
