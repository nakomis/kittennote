import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { apiDomain, type DeployEnv, HOSTED_ZONES, webOrigins } from './hosted-zones';

export interface ApiStackProps extends cdk.StackProps {
  deployEnv: DeployEnv;
  table: dynamodb.ITable;
  bucket: s3.IBucket;
}

/**
 * The HTTP API: one Lambda behind a JWT authoriser that accepts ID tokens from all three
 * KittenNote Cognito clients. The Lambda routes internally (lambda/api/router.ts), so the API
 * Gateway side is just a proxy route per method.
 */
export class ApiStack extends cdk.Stack {
  readonly api: apigwv2.HttpApi;
  readonly handler: nodejs.NodejsFunction;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);

    const { deployEnv, table, bucket } = props;
    const isProd = deployEnv === 'prod';
    const { hostedZoneId, zoneName } = HOSTED_ZONES[deployEnv];
    const domain = apiDomain(deployEnv);

    // ── Certificate + DNS zone (regional: API Gateway wants a same-region cert) ─
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId,
      zoneName,
    });
    const certificate = new acm.Certificate(this, 'Cert', {
      domainName: domain,
      validation: acm.CertificateValidation.fromDns(zone),
    });

    // ── Lambda ───────────────────────────────────────────────────────────────
    const functionName = `kittennote-api-${deployEnv}`;
    const logGroup = new logs.LogGroup(this, 'ApiFnLogs', {
      logGroupName: `/aws/lambda/${functionName}`,
      retention: logs.RetentionDays.SIX_MONTHS,
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    this.handler = new nodejs.NodejsFunction(this, 'ApiFn', {
      functionName,
      entry: path.join(__dirname, '../lambda/api/index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 1024,
      timeout: cdk.Duration.seconds(29),
      // The workspace lockfile lives at the repository root; bundling @kittennote/core from
      // packages/core needs the project root there too.
      depsLockFilePath: path.join(__dirname, '../../pnpm-lock.yaml'),
      projectRoot: path.join(__dirname, '../..'),
      bundling: {
        externalModules: [],
        format: nodejs.OutputFormat.CJS,
        target: 'node22',
        minify: true,
        sourceMap: true,
      },
      environment: {
        TABLE_NAME: table.tableName,
        BUCKET_NAME: bucket.bucketName,
        DEPLOY_ENV: deployEnv,
        NODE_OPTIONS: '--enable-source-maps',
      },
      logGroup,
    });
    table.grantReadWriteData(this.handler);
    bucket.grantReadWrite(this.handler);

    // ── JWT authoriser ───────────────────────────────────────────────────────
    // The client ids are read back from SSM by parameter *name* rather than passed as constructs,
    // so there is no cross-stack export pinning WebStack and ApiStack together; WebStack simply
    // deploys first (see bin/kittennote.ts).
    const userPoolId = ssm.StringParameter.valueForStringParameter(
      this,
      `/nakomis-infra/${deployEnv}/cognito/user-pool-id`,
    );
    const clientId = (name: string) =>
      ssm.StringParameter.valueForStringParameter(
        this,
        `/kittennote/${deployEnv}/cognito/${name}-client-id`,
      );
    const authorizer = new HttpJwtAuthorizer(
      'CognitoAuthorizer',
      `https://cognito-idp.${this.region}.amazonaws.com/${userPoolId}`,
      {
        authorizerName: `kittennote-cognito-${deployEnv}`,
        identitySource: ['$request.header.Authorization'],
        jwtAudience: [clientId('web'), clientId('apple'), clientId('mcp')],
      },
    );

    // ── HTTP API ─────────────────────────────────────────────────────────────
    const domainName = new apigwv2.DomainName(this, 'ApiDomain', {
      domainName: domain,
      certificate,
    });

    this.api = new apigwv2.HttpApi(this, 'Api', {
      apiName: `kittennote-api-${deployEnv}`,
      defaultDomainMapping: { domainName },
      corsPreflight: {
        allowOrigins: webOrigins(deployEnv),
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.PUT,
          apigwv2.CorsHttpMethod.PATCH,
          apigwv2.CorsHttpMethod.DELETE,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: ['Authorization', 'Content-Type'],
        maxAge: cdk.Duration.hours(1),
      },
    });

    // One authorised proxy route per method. Deliberately not ANY (or $default): OPTIONS must stay
    // unrouted so API Gateway answers CORS preflights itself, without the authoriser.
    const integration = new HttpLambdaIntegration('ApiIntegration', this.handler);
    this.api.addRoutes({
      path: '/{proxy+}',
      methods: [
        apigwv2.HttpMethod.GET,
        apigwv2.HttpMethod.POST,
        apigwv2.HttpMethod.PUT,
        apigwv2.HttpMethod.PATCH,
        apigwv2.HttpMethod.DELETE,
      ],
      integration,
      authorizer,
    });

    // ── Access logging ───────────────────────────────────────────────────────
    const accessLogGroup = new logs.LogGroup(this, 'ApiAccessLogs', {
      logGroupName: `/aws/apigateway/kittennote-api-${deployEnv}`,
      retention: logs.RetentionDays.SIX_MONTHS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const defaultStage = this.api.defaultStage?.node.defaultChild as apigwv2.CfnStage;
    defaultStage.accessLogSettings = {
      destinationArn: accessLogGroup.logGroupArn,
      format: JSON.stringify({
        requestId: '$context.requestId',
        time: '$context.requestTime',
        routeKey: '$context.routeKey',
        method: '$context.httpMethod',
        path: '$context.path',
        status: '$context.status',
        integrationStatus: '$context.integrationStatus',
        integrationError: '$context.integrationErrorMessage',
        authorizerError: '$context.authorizer.error',
        userId: '$context.authorizer.claims.sub',
        responseLatency: '$context.responseLatency',
      }),
    };

    // ── DNS alias → API Gateway custom domain ────────────────────────────────
    new route53.ARecord(this, 'ApiAliasA', {
      zone,
      recordName: domain,
      target: route53.RecordTarget.fromAlias(
        new route53Targets.ApiGatewayv2DomainProperties(
          domainName.regionalDomainName,
          domainName.regionalHostedZoneId,
        ),
      ),
    });

    new ssm.StringParameter(this, 'ApiUrlParam', {
      parameterName: `/kittennote/${deployEnv}/api/url`,
      stringValue: `https://${domain}`,
      description: `KittenNote API base URL (${deployEnv})`,
    });

    new cdk.CfnOutput(this, 'ApiUrl', { value: `https://${domain}` });
  }
}
