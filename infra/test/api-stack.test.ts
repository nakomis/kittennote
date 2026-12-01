import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ApiStack } from '../lib/api-stack';
import { DataStack } from '../lib/data-stack';

const env = { account: '123456789012', region: 'eu-west-2' };

function makeStack(deployEnv: 'sandbox' | 'prod', bundle = false, outdir?: string) {
  // Skip esbuild bundling unless a test asks for it: it is slow and the template doesn't need it.
  const app = new cdk.App({
    outdir,
    context: bundle ? {} : { 'aws:cdk:bundling-stacks': [] },
  });
  const data = new DataStack(app, 'TestData', { env, deployEnv });
  const stack = new ApiStack(app, 'TestApi', {
    env,
    deployEnv,
    table: data.table,
    bucket: data.bucket,
  });
  return { app, stack };
}

describe('ApiStack — sandbox', () => {
  const template = Template.fromStack(makeStack('sandbox').stack);

  test('one Node 22 arm64 Lambda, 1024 MB, 29 s', () => {
    template.resourceCountIs('AWS::Lambda::Function', 1);
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'kittennote-api-sandbox',
      Runtime: 'nodejs22.x',
      Architectures: ['arm64'],
      MemorySize: 1024,
      Timeout: 29,
      Environment: {
        Variables: Match.objectLike({
          TABLE_NAME: Match.anyValue(),
          BUCKET_NAME: Match.anyValue(),
        }),
      },
    });
  });

  test('JWT authoriser on the shared pool accepting all three client ids', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'JWT',
      IdentitySource: ['$request.header.Authorization'],
      JwtConfiguration: {
        Audience: [
          { Ref: Match.stringLikeRegexp('kittennotesandboxcognitowebclientid') },
          { Ref: Match.stringLikeRegexp('kittennotesandboxcognitoappleclientid') },
          { Ref: Match.stringLikeRegexp('kittennotesandboxcognitomcpclientid') },
        ],
        Issuer: Match.anyValue(),
      },
    });
    const params = template.toJSON().Parameters as Record<string, { Default?: string }>;
    const names = Object.values(params).map((p) => p.Default);
    expect(names).toEqual(
      expect.arrayContaining([
        '/nakomis-infra/sandbox/cognito/user-pool-id',
        '/kittennote/sandbox/cognito/web-client-id',
        '/kittennote/sandbox/cognito/apple-client-id',
        '/kittennote/sandbox/cognito/mcp-client-id',
      ]),
    );
  });

  test('authorised proxy routes per method, and no OPTIONS/ANY route (CORS preflight)', () => {
    const routes = Object.values(template.findResources('AWS::ApiGatewayV2::Route')).map(
      (r) => (r as { Properties: { RouteKey: string; AuthorizationType: string } }).Properties,
    );
    expect(routes.map((r) => r.RouteKey).sort()).toEqual([
      'DELETE /{proxy+}',
      'GET /{proxy+}',
      'PATCH /{proxy+}',
      'POST /{proxy+}',
      'PUT /{proxy+}',
    ]);
    for (const r of routes) expect(r.AuthorizationType).toBe('JWT');
  });

  test('CORS allows the web origin and localhost:3000 on sandbox', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: Match.objectLike({
        AllowOrigins: ['https://kittennote.sandbox.nakomis.com', 'http://localhost:3000'],
        AllowHeaders: ['Authorization', 'Content-Type'],
      }),
    });
  });

  test('custom domain with a regional DNS-validated certificate and an alias record', () => {
    template.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'api.kittennote.sandbox.nakomis.com',
      ValidationMethod: 'DNS',
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::DomainName', {
      DomainName: 'api.kittennote.sandbox.nakomis.com',
    });
    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'api.kittennote.sandbox.nakomis.com.',
      Type: 'A',
      HostedZoneId: 'Z03586633NXU18LFL0JTL',
    });
  });

  test('Lambda can read/write the table and the bucket', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const actions = JSON.stringify(policies);
    for (const action of [
      'dynamodb:PutItem',
      'dynamodb:Query',
      'dynamodb:BatchWriteItem',
      's3:PutObject',
      's3:GetObject*',
    ]) {
      expect(actions).toContain(action);
    }
  });

  test('publishes the API URL', () => {
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/kittennote/sandbox/api/url',
      Value: 'https://api.kittennote.sandbox.nakomis.com',
    });
  });
});

describe('ApiStack — prod', () => {
  const template = Template.fromStack(makeStack('prod').stack);

  test('prod CORS has no localhost', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: Match.objectLike({ AllowOrigins: ['https://kittennote.nakomis.com'] }),
    });
  });

  test('prod log group is retained', () => {
    template.hasResource('AWS::Logs::LogGroup', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({ LogGroupName: '/aws/lambda/kittennote-api-prod' }),
    });
  });
});

describe('ApiStack bundling', () => {
  test('esbuild bundles the handler together with @kittennote/core', () => {
    const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'kittennote-cdk-'));
    try {
      const { app } = makeStack('sandbox', true, outdir);
      app.synth();
      const bundles = fs
        .readdirSync(outdir)
        .filter((d) => d.startsWith('asset.'))
        .map((d) => path.join(outdir, d, 'index.js'))
        .filter((f) => fs.existsSync(f))
        .map((f) => fs.readFileSync(f, 'utf8'))
        // The other asset is the bucket auto-delete custom resource.
        .filter((code) => code.includes('NBACCESS#'));
      expect(bundles).toHaveLength(1);
      expect(bundles[0]).toContain('kn-attachment:'); // from @kittennote/core
    } finally {
      fs.rmSync(outdir, { recursive: true, force: true });
    }
  }, 120_000);
});
