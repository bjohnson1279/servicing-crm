import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';

export type ServerlessBackendName = 'express-api' | 'graphql-api' | 'fastapi-api';

interface BackendRuntimeSpec {
  idPrefix: string;
  dirName: ServerlessBackendName;
  httpCmd: string[];
  workerCmd: string[];
  wsCmd: string[];
}

const BACKEND_SPECS: Record<ServerlessBackendName, BackendRuntimeSpec> = {
  'express-api': {
    idPrefix: 'Express',
    dirName: 'express-api',
    httpCmd: ['dist/lambda.handler'],
    workerCmd: ['dist/workerLambda.handler'],
    wsCmd: ['dist/wsLambda.handler'],
  },
  'graphql-api': {
    idPrefix: 'Graphql',
    dirName: 'graphql-api',
    httpCmd: ['dist/lambda.handler'],
    workerCmd: ['dist/workerLambda.handler'],
    wsCmd: ['dist/wsLambda.handler'],
  },
  'fastapi-api': {
    idPrefix: 'Fastapi',
    dirName: 'fastapi-api',
    httpCmd: ['app.lambda_handler.handler'],
    workerCmd: ['app.worker_lambda.handler'],
    wsCmd: ['app.ws_lambda.handler'],
  },
};

export interface ServicingCrmServerlessStackProps extends cdk.StackProps {
  stageName: string;
  /** Which backend(s) to deploy as HTTP API Lambdas (defaults to all 3). */
  backends?: ServerlessBackendName[];
  /** Which single backend owns the shared EventBridge cron worker & WS handlers (defaults to express-api). */
  primaryBackend?: ServerlessBackendName;
  /** RDS Proxy / PgBouncer URL for servicing_crm_runtime */
  databaseUrl: string;
  /** RDS Proxy / PgBouncer URL for servicing_crm_auth */
  authDatabaseUrl: string;
  /** RDS Proxy / PgBouncer URL for servicing_crm_worker (worker Lambda only) */
  workerDatabaseUrl: string;
  /** ElastiCache Serverless / Upstash Redis URL for rate limiting */
  redisUrl: string;
  /** JWT signing secret (recommend injecting via Secrets Manager in production) */
  jwtSecret: string;
}

export class ServicingCrmServerlessStack extends cdk.Stack {
  public readonly httpApiUrls: Record<string, cdk.CfnOutput> = {};
  public readonly wsApiUrl: cdk.CfnOutput;
  public readonly uploadsBucketName: cdk.CfnOutput;

  constructor(scope: Construct, id: string, props: ServicingCrmServerlessStackProps) {
    super(scope, id, props);

    const activeBackends = props.backends?.length
      ? props.backends
      : (['express-api', 'graphql-api', 'fastapi-api'] as ServerlessBackendName[]);
    const primary = BACKEND_SPECS[props.primaryBackend || activeBackends[0]];
    const backendsRoot = path.resolve(__dirname, '../../../backends');

    // 1. Shared S3 bucket for property photos, HR onboarding docs, and service agreement PDFs
    const uploadsBucket = new s3.Bucket(this, 'UploadsBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.PUT, s3.HttpMethods.POST],
          allowedOrigins: ['*'],
          allowedHeaders: ['*'],
          maxAge: 3600,
        },
      ],
    });

    // 2. Shared DynamoDB table storing active multi-tenant WebSocket connections
    const wsConnectionsTable = new dynamodb.Table(this, 'WsConnectionsTable', {
      partitionKey: { name: 'tenantId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'connectionId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // 3. Shared API Gateway WebSocket API ($connect / $disconnect) backed by the primary backend
    const wsLambda = new lambda.DockerImageFunction(this, `${primary.idPrefix}WsLambda`, {
      code: lambda.DockerImageCode.fromImageAsset(path.join(backendsRoot, primary.dirName), {
        target: 'lambda',
        cmd: primary.wsCmd,
      }),
      memorySize: 512,
      timeout: cdk.Duration.seconds(15),
      environment: {
        RUNTIME_MODE: 'lambda',
        ENABLE_BACKGROUND_JOBS: 'false',
        DB_POOL_MAX: '2',
        DATABASE_URL: props.databaseUrl,
        AUTH_DATABASE_URL: props.authDatabaseUrl,
        JWT_SECRET: props.jwtSecret,
        EVENT_BUS_DRIVER: 'apigw-ws',
        WS_CONNECTIONS_TABLE: wsConnectionsTable.tableName,
      },
    });
    wsConnectionsTable.grantReadWriteData(wsLambda);

    const wsApi = new apigwv2.WebSocketApi(this, 'RealtimeWsApi', {
      apiName: `servicing-crm-ws-${props.stageName}`,
      connectRouteOptions: {
        integration: new integrations.WebSocketLambdaIntegration('WsConnectIntegration', wsLambda),
      },
      disconnectRouteOptions: {
        integration: new integrations.WebSocketLambdaIntegration('WsDisconnectIntegration', wsLambda),
      },
    });

    const wsStage = new apigwv2.WebSocketStage(this, 'RealtimeWsStage', {
      webSocketApi: wsApi,
      stageName: props.stageName,
      autoDeploy: true,
    });

    const wsManagementEndpoint = `https://${wsApi.apiId}.execute-api.${this.region}.amazonaws.com/${props.stageName}`;
    const wsManageConnectionsPolicy = new iam.PolicyStatement({
      actions: ['execute-api:ManageConnections'],
      resources: [
        `arn:aws:execute-api:${this.region}:${this.account}:${wsApi.apiId}/${props.stageName}/POST/@connections/*`,
      ],
    });

    // 4. HTTP API Lambdas for each enabled backend (express-api, graphql-api, fastapi-api)
    for (const backendName of activeBackends) {
      const spec = BACKEND_SPECS[backendName];
      const httpLambda = new lambda.DockerImageFunction(this, `${spec.idPrefix}HttpLambda`, {
        code: lambda.DockerImageCode.fromImageAsset(path.join(backendsRoot, spec.dirName), {
          target: 'lambda',
          cmd: spec.httpCmd,
        }),
        memorySize: 1024,
        timeout: cdk.Duration.seconds(29),
        environment: {
          RUNTIME_MODE: 'lambda',
          ENABLE_BACKGROUND_JOBS: 'false',
          DB_POOL_MAX: '2',
          DATABASE_URL: props.databaseUrl,
          AUTH_DATABASE_URL: props.authDatabaseUrl,
          REDIS_URL: props.redisUrl,
          JWT_SECRET: props.jwtSecret,
          STORAGE_DRIVER: 's3',
          STORAGE_S3_BUCKET: uploadsBucket.bucketName,
          EVENT_BUS_DRIVER: 'apigw-ws',
          WS_CONNECTIONS_TABLE: wsConnectionsTable.tableName,
          WS_API_ENDPOINT: wsManagementEndpoint,
        },
      });
      uploadsBucket.grantReadWrite(httpLambda);
      wsConnectionsTable.grantReadWriteData(httpLambda);
      httpLambda.addToRolePolicy(wsManageConnectionsPolicy);

      const httpApi = new apigwv2.HttpApi(this, `${spec.idPrefix}HttpApi`, {
        apiName: `servicing-crm-${spec.dirName}-${props.stageName}`,
        defaultIntegration: new integrations.HttpLambdaIntegration(`${spec.idPrefix}HttpIntegration`, httpLambda),
      });

      this.httpApiUrls[backendName] = new cdk.CfnOutput(this, `${spec.idPrefix}HttpApiUrl`, {
        value: httpApi.url || '',
      });
    }

    // 5. Shared Worker Lambda + 7 EventBridge schedules (runs once per schedule via primary backend)
    const workerLambda = new lambda.DockerImageFunction(this, `${primary.idPrefix}WorkerLambda`, {
      code: lambda.DockerImageCode.fromImageAsset(path.join(backendsRoot, primary.dirName), {
        target: 'lambda',
        cmd: primary.workerCmd,
      }),
      memorySize: 1024,
      timeout: cdk.Duration.minutes(5),
      environment: {
        RUNTIME_MODE: 'lambda',
        ENABLE_BACKGROUND_JOBS: 'true',
        DB_POOL_MAX: '2',
        DATABASE_URL: props.databaseUrl,
        AUTH_DATABASE_URL: props.authDatabaseUrl,
        WORKER_DATABASE_URL: props.workerDatabaseUrl,
        JWT_SECRET: props.jwtSecret,
        STORAGE_DRIVER: 's3',
        STORAGE_S3_BUCKET: uploadsBucket.bucketName,
        EVENT_BUS_DRIVER: 'apigw-ws',
        WS_CONNECTIONS_TABLE: wsConnectionsTable.tableName,
        WS_API_ENDPOINT: wsManagementEndpoint,
      },
    });
    uploadsBucket.grantReadWrite(workerLambda);
    wsConnectionsTable.grantReadWriteData(workerLambda);
    workerLambda.addToRolePolicy(wsManageConnectionsPolicy);

    const schedules: Array<{ id: string; job: string; schedule: events.Schedule }> = [
      { id: 'NotificationsSchedule', job: 'notifications', schedule: events.Schedule.rate(cdk.Duration.minutes(1)) },
      { id: 'PreVisitNotificationsSchedule', job: 'pre_visit_notifications', schedule: events.Schedule.rate(cdk.Duration.minutes(15)) },
      { id: 'HealthScoresSchedule', job: 'health_scores', schedule: events.Schedule.cron({ minute: '0', hour: '2' }) },
      { id: 'JobGenerationSchedule', job: 'job_generation', schedule: events.Schedule.cron({ minute: '0', hour: '0' }) },
      { id: 'AutoChargeSchedule', job: 'auto_charge', schedule: events.Schedule.cron({ minute: '0', hour: '1' }) },
      { id: 'InventoryLowStockSchedule', job: 'inventory_low_stock', schedule: events.Schedule.cron({ minute: '0', hour: '6' }) },
      { id: 'AutomatedFollowupsSchedule', job: 'automated_followups', schedule: events.Schedule.cron({ minute: '0', hour: '9' }) },
    ];

    for (const s of schedules) {
      new events.Rule(this, s.id, {
        schedule: s.schedule,
        targets: [
          new targets.LambdaFunction(workerLambda, {
            event: events.RuleTargetInput.fromObject({ job: s.job }),
          }),
        ],
      });
    }

    this.wsApiUrl = new cdk.CfnOutput(this, 'WsApiUrl', { value: wsStage.url });
    this.uploadsBucketName = new cdk.CfnOutput(this, 'UploadsBucketName', { value: uploadsBucket.bucketName });
  }
}
