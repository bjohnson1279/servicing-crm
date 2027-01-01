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
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';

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
  /**
   * Name of the Secrets Manager secret holding SECRET_KEYS as one JSON object.
   * Values are resolved by CloudFormation at deploy time, never written to the template.
   */
  secretName: string;
  /** Keys from OPTIONAL_SECRET_KEYS that the secret also holds. */
  optionalSecrets?: OptionalSecretKey[];
  /** Change this after editing the secret: CloudFormation only re-reads it when a function changes. */
  secretsRevision?: string;
  /** Folders with the built portals (their `dist`). Both are served with /api on the same address. */
  portals: Record<PortalName, string>;
  /** Run the scheduled jobs (emails, reminders, charges). Off still deploys the worker. Default on. */
  schedulesEnabled?: boolean;
  /** Online booking rules, such as BOOKING_OPEN_DAYS. Unset rules keep the API's defaults. */
  bookingRules?: Record<string, string>;
}

export type PortalName = 'customer' | 'admin';

export const SECRET_KEYS = [
  'DATABASE_URL', 'AUTH_DATABASE_URL', 'WORKER_DATABASE_URL', 'JWT_SECRET', 'UNSUBSCRIBE_SECRET',
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM',
] as const;

export const OPTIONAL_SECRET_KEYS = [
  'REDIS_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET',
  'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER',
] as const;
export type OptionalSecretKey = (typeof OPTIONAL_SECRET_KEYS)[number];

// The portals are single-page apps: a path without a file extension is a page, so
// it gets index.html. Done here rather than with CloudFront error pages, which would
// also replace the API's own 403 and 404 answers.
const SPA_REWRITE = `function handler(event) {
  var request = event.request;
  if (!/\\.[^/]+$/.test(request.uri)) request.uri = '/index.html';
  return request;
}`;

export class ServicingCrmServerlessStack extends cdk.Stack {
  public readonly httpApiUrls: Record<string, cdk.CfnOutput> = {};
  public readonly wsApiUrl: cdk.CfnOutput;
  public readonly uploadsBucketName: cdk.CfnOutput;
  public readonly portalUrls: Record<string, cdk.CfnOutput> = {};

  constructor(scope: Construct, id: string, props: ServicingCrmServerlessStackProps) {
    super(scope, id, props);

    const activeBackends = props.backends?.length
      ? props.backends
      : (['express-api', 'graphql-api', 'fastapi-api'] as ServerlessBackendName[]);
    const primary = BACKEND_SPECS[props.primaryBackend || activeBackends[0]];
    const backendsRoot = path.resolve(__dirname, '../../../backends');
    const keepData = props.stageName === 'prod';

    const image = (spec: BackendRuntimeSpec, cmd: string[]) =>
      lambda.DockerImageCode.fromImageAsset(path.join(backendsRoot, spec.dirName), {
        target: 'lambda',
        cmd,
        platform: ecrAssets.Platform.LINUX_AMD64,
      });
    const logGroup = (name: string) =>
      new logs.LogGroup(this, `${name}Logs`, {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
    const secrets = Object.fromEntries(
      [...SECRET_KEYS, ...(props.optionalSecrets ?? [])].map(key => [
        key,
        cdk.SecretValue.secretsManager(props.secretName, { jsonField: key }).unsafeUnwrap(),
      ])
    );

    // The APIs and portals come first: the functions need the portals' addresses for
    // the links in emails, and each portal needs the API's address.
    const httpApis = Object.fromEntries(
      activeBackends.map(name => [
        name,
        new apigwv2.HttpApi(this, `${BACKEND_SPECS[name].idPrefix}HttpApi`, {
          apiName: `servicing-crm-${name}-${props.stageName}`,
        }),
      ])
    );
    const spaRewrite = new cloudfront.Function(this, 'SpaRewrite', {
      code: cloudfront.FunctionCode.fromInline(SPA_REWRITE),
      runtime: cloudfront.FunctionRuntime.JS_2_0,
    });
    const portalUrl = (name: PortalName) => this.addPortal(name, props.portals[name], httpApis[primary.dirName], spaRewrite);
    const customerPortalUrl = portalUrl('customer');
    portalUrl('admin');

    const commonEnvironment = {
      CUSTOMER_PORTAL_URL: customerPortalUrl,
      // For unsubscribe links. Not the portal's address: its service worker answers
      // every page visit there with the portal itself.
      PUBLIC_API_URL: httpApis[primary.dirName].apiEndpoint,
      ...props.bookingRules,
      RUNTIME_MODE: 'lambda',
      DB_POOL_MAX: '2',
      SECRETS_REVISION: props.secretsRevision ?? '1',
      ...secrets,
    };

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
      removalPolicy: keepData ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: !keepData,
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
      code: image(primary, primary.wsCmd),
      architecture: lambda.Architecture.X86_64,
      logGroup: logGroup('Ws'),
      memorySize: 512,
      timeout: cdk.Duration.seconds(15),
      environment: {
        ...commonEnvironment,
        ENABLE_BACKGROUND_JOBS: 'false',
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
        code: image(spec, spec.httpCmd),
        architecture: lambda.Architecture.X86_64,
        logGroup: logGroup(`${spec.idPrefix}Http`),
        memorySize: 1024,
        timeout: cdk.Duration.seconds(29),
        environment: {
          ...commonEnvironment,
          ENABLE_BACKGROUND_JOBS: 'false',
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

      const httpApi = httpApis[backendName];
      new apigwv2.HttpRoute(this, `${spec.idPrefix}HttpRoute`, {
        httpApi,
        routeKey: apigwv2.HttpRouteKey.DEFAULT,
        integration: new integrations.HttpLambdaIntegration(`${spec.idPrefix}HttpIntegration`, httpLambda),
      });

      this.httpApiUrls[backendName] = new cdk.CfnOutput(this, `${spec.idPrefix}HttpApiUrl`, {
        value: httpApi.apiEndpoint,
      });
    }

    // 5. Shared Worker Lambda + 7 EventBridge schedules (runs once per schedule via primary backend)
    const workerLambda = new lambda.DockerImageFunction(this, `${primary.idPrefix}WorkerLambda`, {
      code: image(primary, primary.workerCmd),
      architecture: lambda.Architecture.X86_64,
      logGroup: logGroup('Worker'),
      memorySize: 1024,
      timeout: cdk.Duration.minutes(5),
      environment: {
        ...commonEnvironment,
        ENABLE_BACKGROUND_JOBS: 'true',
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
        enabled: props.schedulesEnabled ?? true,
        targets: [
          new targets.LambdaFunction(workerLambda, {
            event: events.RuleTargetInput.fromObject({ job: s.job }),
          }),
        ],
      });
    }

    this.wsApiUrl = new cdk.CfnOutput(this, 'WsApiUrl', { value: wsStage.url });
    this.uploadsBucketName = new cdk.CfnOutput(this, 'UploadsBucketName', { value: uploadsBucket.bucketName });
    new cdk.CfnOutput(this, 'WorkerFunctionName', { value: workerLambda.functionName });
  }

  /** Static portal with the API under /api on the same address, as the dev servers' proxies do. */
  private addPortal(name: PortalName, dist: string, api: apigwv2.HttpApi, spaRewrite: cloudfront.Function): string {
    const id = name === 'customer' ? 'CustomerPortal' : 'AdminPortal';
    const bucket = new s3.Bucket(this, `${id}Bucket`, {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // Only built files, which the next deploy puts back.
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const distribution = new cloudfront.Distribution(this, `${id}Distribution`, {
      comment: `${this.stackName} ${name} portal`,
      defaultRootObject: 'index.html',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        functionAssociations: [{ function: spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors: {
        '/api/*': {
          origin: new origins.HttpOrigin(`${api.apiId}.execute-api.${this.region}.${this.urlSuffix}`),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          // API Gateway routes on its own Host header; everything else, sign-in included, passes through.
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
      },
    });
    new s3deploy.BucketDeployment(this, `${id}Files`, {
      sources: [s3deploy.Source.asset(dist)],
      destinationBucket: bucket,
      cacheControl: [s3deploy.CacheControl.fromString('public, max-age=0, must-revalidate')],
      distribution,
      distributionPaths: ['/*'],
      memoryLimit: 512,
    });
    const url = `https://${distribution.distributionDomainName}`;
    this.portalUrls[name] = new cdk.CfnOutput(this, `${id}Url`, { value: url });
    return url;
  }
}
