import * as cdk from 'aws-cdk-lib';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { type DeployEnv, HOSTED_ZONES, webDomain } from './hosted-zones';
import { loginBrandingSettings } from './login-branding';

export interface WebStackProps extends cdk.StackProps {
  deployEnv: DeployEnv;
  /** us-east-1 certificate for kittennote.{zoneName} (from WebCertStack). */
  certificate: acm.ICertificate;
}

/**
 * Viewer-request function for SPA client-side routing: any path whose final segment has no file
 * extension (`/`, `/loggedin`, `/notebooks/abc`, …) is served `/index.html`; real assets
 * (`/assets/index-abc.js`, `/favicon.png`) pass through untouched.
 *
 * Deliberately NOT `errorResponses` — those are distribution-wide and would rewrite every genuine
 * 403/404 into a 200 with index.html, including any behaviour added later.
 */
export const SPA_REWRITE_FUNCTION_CODE = `function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var lastSegment = uri.substring(uri.lastIndexOf('/') + 1);
  if (lastSegment.indexOf('.') === -1) {
    request.uri = '/index.html';
  }
  return request;
}`;

/** The OAuth callback the MCP server's local login listens on. */
export const MCP_CALLBACK_URL = 'http://localhost:53682/callback';

/**
 * The web app's hosting (S3 + CloudFront + DNS) and all three Cognito app clients on the shared
 * pool: web, Apple (iOS/macOS) and MCP. Every client is a public client (no secret) using the
 * authorisation-code grant with PKCE.
 */
export class WebStack extends cdk.Stack {
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;
  readonly webClient: cognito.UserPoolClient;
  readonly appleClient: cognito.UserPoolClient;
  readonly mcpClient: cognito.UserPoolClient;

  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props);

    const { deployEnv, certificate } = props;
    const isProd = deployEnv === 'prod';
    const removalPolicy = isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;
    const { hostedZoneId, zoneName } = HOSTED_ZONES[deployEnv];
    const appDomain = webDomain(deployEnv);

    // ── Cognito clients on the shared pool ───────────────────────────────────
    const userPoolId = ssm.StringParameter.valueForStringParameter(
      this,
      `/nakomis-infra/${deployEnv}/cognito/user-pool-id`,
    );
    const userPool = cognito.UserPool.fromUserPoolId(this, 'SharedPool', userPoolId);
    const loginDomain = ssm.StringParameter.valueForStringParameter(
      this,
      `/nakomis-infra/${deployEnv}/cognito/login-domain`,
    );

    const scopes = [
      cognito.OAuthScope.OPENID,
      cognito.OAuthScope.EMAIL,
      cognito.OAuthScope.PROFILE,
    ];
    const publicClient = (
      constructId: string,
      clientName: string,
      callbackUrls: string[],
      logoutUrls?: string[],
      adminUserPassword = false,
    ): cognito.UserPoolClient => {
      const client = new cognito.UserPoolClient(this, constructId, {
        userPoolClientName: clientName,
        userPool,
        authFlows: { userSrp: true, adminUserPassword },
        generateSecret: false,
        oAuth: {
          flows: { authorizationCodeGrant: true },
          callbackUrls,
          logoutUrls,
          scopes,
        },
      });
      // Managed Login v2 needs a branding resource per client, or the hosted page serves
      // "Login pages unavailable".
      const branding = new cognito.CfnManagedLoginBranding(this, `${constructId}Branding`, {
        userPoolId: userPool.userPoolId,
        clientId: client.userPoolClientId,
        useCognitoProvidedValues: false,
        settings: loginBrandingSettings,
      });
      branding.node.addDependency(client);
      return client;
    };

    const webCallbacks = [`https://${appDomain}/loggedin`];
    const webLogouts = [`https://${appDomain}/logout`];
    if (!isProd) {
      webCallbacks.push('http://localhost:3000/loggedin');
      webLogouts.push('http://localhost:3000/logout');
    }
    this.webClient = publicClient(
      'WebClient',
      `kittennote-web-${deployEnv}`,
      webCallbacks,
      webLogouts,
    );
    this.appleClient = publicClient(
      'AppleClient',
      `kittennote-apple-${deployEnv}`,
      ['kittennote://loggedin'],
      ['kittennote://logout'],
    );
    // Sandbox only: ADMIN_USER_PASSWORD_AUTH lets scripts/smoke-test.sh sign the test users in with
    // IAM credentials (it is an admin API, not a public login path), so the deployed API can be
    // exercised end to end. Never on prod.
    this.mcpClient = publicClient(
      'McpClient',
      `kittennote-mcp-${deployEnv}`,
      [MCP_CALLBACK_URL],
      undefined,
      !isProd,
    );

    // ── S3 + CloudFront ──────────────────────────────────────────────────────
    this.bucket = new s3.Bucket(this, 'SpaBucket', {
      bucketName: `kittennote-web-${this.account}-${deployEnv}`,
      removalPolicy,
      autoDeleteObjects: !isProd,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
    });

    const oac = new cloudfront.S3OriginAccessControl(this, 'OAC', {
      originAccessControlName: `kittennote-web-${deployEnv}`,
    });

    const spaRewrite = new cloudfront.Function(this, 'SpaRewriteFunction', {
      functionName: `kittennote-web-spa-rewrite-${deployEnv}`,
      comment: 'Rewrite extensionless paths to /index.html for SPA routing',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(SPA_REWRITE_FUNCTION_CODE),
    });

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `KittenNote web (${deployEnv})`,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket, {
          originAccessControl: oac,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        functionAssociations: [
          { function: spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
        ],
      },
      defaultRootObject: 'index.html',
      // No errorResponses — see SPA_REWRITE_FUNCTION_CODE.
      domainNames: [appDomain],
      certificate,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    });

    // ── DNS ──────────────────────────────────────────────────────────────────
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'HostedZone', {
      hostedZoneId,
      zoneName,
    });
    const target = route53.RecordTarget.fromAlias(
      new route53Targets.CloudFrontTarget(this.distribution),
    );
    new route53.ARecord(this, 'WebAliasA', { zone, recordName: appDomain, target });
    new route53.AaaaRecord(this, 'WebAliasAaaa', { zone, recordName: appDomain, target });

    // ── SSM: read by scripts/set-config.sh, CI deploys, the apps and ApiStack ─
    // Everything a client needs is republished under /kittennote/{env}/, the only namespace the
    // CI role may read.
    const param = (constructId: string, name: string, value: string, description: string) =>
      new ssm.StringParameter(this, constructId, {
        parameterName: `/kittennote/${deployEnv}/${name}`,
        stringValue: value,
        description: `${description} (${deployEnv})`,
      });
    param(
      'WebClientIdParam',
      'cognito/web-client-id',
      this.webClient.userPoolClientId,
      'KittenNote web Cognito client id',
    );
    param(
      'AppleClientIdParam',
      'cognito/apple-client-id',
      this.appleClient.userPoolClientId,
      'KittenNote Apple Cognito client id',
    );
    param(
      'McpClientIdParam',
      'cognito/mcp-client-id',
      this.mcpClient.userPoolClientId,
      'KittenNote MCP Cognito client id',
    );
    param('UserPoolIdParam', 'cognito/user-pool-id', userPoolId, 'Shared Cognito user pool id');
    param('LoginDomainParam', 'cognito/login-domain', loginDomain, 'Cognito managed login domain');
    param('WebBucketParam', 'web/bucket-name', this.bucket.bucketName, 'KittenNote web bucket');
    param(
      'WebDistributionIdParam',
      'web/distribution-id',
      this.distribution.distributionId,
      'KittenNote web CloudFront distribution id',
    );

    new cdk.CfnOutput(this, 'WebUrl', { value: `https://${appDomain}` });
    new cdk.CfnOutput(this, 'DistributionDomainName', { value: this.distribution.domainName });
  }
}
