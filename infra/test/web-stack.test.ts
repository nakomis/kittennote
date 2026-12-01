import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import { WebCertStack } from '../lib/web-cert-stack';
import { SPA_REWRITE_FUNCTION_CODE, WebStack } from '../lib/web-stack';

const MOCK_CERT_ARN =
  'arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000';

function makeTemplate(deployEnv: 'sandbox' | 'prod') {
  const app = new cdk.App();
  const certStack = new cdk.Stack(app, 'CertStack', {
    env: { account: '123456789012', region: 'us-east-1' },
  });
  const certificate = acm.Certificate.fromCertificateArn(certStack, 'MockCert', MOCK_CERT_ARN);
  const stack = new WebStack(app, 'TestWebStack', {
    env: { account: '123456789012', region: 'eu-west-2' },
    deployEnv,
    certificate,
    crossRegionReferences: true,
  });
  return Template.fromStack(stack);
}

type CfRequest = { uri: string };
// Evaluate the inline CloudFront Function source exactly as it is deployed.
const rewrite = new Function(`${SPA_REWRITE_FUNCTION_CODE}; return handler;`)() as (event: {
  request: CfRequest;
}) => CfRequest;

describe('SPA rewrite function', () => {
  test.each([
    ['/', '/index.html'],
    ['/loggedin', '/index.html'],
    ['/notebooks/01ABC/notes/01DEF', '/index.html'],
    ['/index.html', '/index.html'],
    ['/assets/index-abc123.js', '/assets/index-abc123.js'],
    ['/favicon.png', '/favicon.png'],
  ])('%s → %s', (uri, expected) => {
    expect(rewrite({ request: { uri } }).uri).toBe(expected);
  });
});

describe('WebCertStack', () => {
  test('DNS-validated certificate for the web domain', () => {
    const app = new cdk.App();
    const stack = new WebCertStack(app, 'TestWebCert', {
      env: { account: '123456789012', region: 'us-east-1' },
      deployEnv: 'prod',
    });
    Template.fromStack(stack).hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'kittennote.nakomis.com',
      ValidationMethod: 'DNS',
    });
  });
});

describe('WebStack — sandbox', () => {
  const template = makeTemplate('sandbox');

  test('private SPA bucket behind an origin access control', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'kittennote-web-123456789012-sandbox',
      PublicAccessBlockConfiguration: Match.objectLike({ BlockPublicPolicy: true }),
    });
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    template.resourceCountIs('AWS::CloudFront::CloudFrontOriginAccessIdentity', 0);
  });

  test('distribution serves kittennote.sandbox.nakomis.com with the us-east-1 certificate', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: ['kittennote.sandbox.nakomis.com'],
        DefaultRootObject: 'index.html',
        ViewerCertificate: Match.objectLike({ AcmCertificateArn: MOCK_CERT_ARN }),
      }),
    });
  });

  test('has NO distribution-wide CustomErrorResponses (SPA routing uses a CloudFront Function)', () => {
    const dists = template.findResources('AWS::CloudFront::Distribution');
    const [dist] = Object.values(dists) as {
      Properties: { DistributionConfig: Record<string, unknown> };
    }[];
    expect(dist.Properties.DistributionConfig.CustomErrorResponses).toBeUndefined();
  });

  test('default behaviour attaches the rewrite function on viewer-request', () => {
    template.hasResourceProperties('AWS::CloudFront::Function', {
      Name: 'kittennote-web-spa-rewrite-sandbox',
      FunctionCode: SPA_REWRITE_FUNCTION_CODE,
    });
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultCacheBehavior: Match.objectLike({
          ViewerProtocolPolicy: 'redirect-to-https',
          FunctionAssociations: [{ EventType: 'viewer-request', FunctionARN: Match.anyValue() }],
        }),
      }),
    });
  });

  test('A and AAAA aliases in the sandbox zone', () => {
    for (const Type of ['A', 'AAAA']) {
      template.hasResourceProperties('AWS::Route53::RecordSet', {
        Name: 'kittennote.sandbox.nakomis.com.',
        Type,
        HostedZoneId: 'Z03586633NXU18LFL0JTL',
      });
    }
  });

  test('three public PKCE clients with the right callbacks', () => {
    template.resourceCountIs('AWS::Cognito::UserPoolClient', 3);
    const common = {
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthScopes: Match.arrayWith(['openid', 'email', 'profile']),
    };
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ...common,
      ClientName: 'kittennote-web-sandbox',
      CallbackURLs: [
        'https://kittennote.sandbox.nakomis.com/loggedin',
        'http://localhost:3000/loggedin',
      ],
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ...common,
      ClientName: 'kittennote-apple-sandbox',
      CallbackURLs: ['kittennote://loggedin'],
      LogoutURLs: ['kittennote://logout'],
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ...common,
      ClientName: 'kittennote-mcp-sandbox',
      CallbackURLs: ['http://localhost:53682/callback'],
    });
  });

  test('every client gets One Dark managed login branding', () => {
    template.resourceCountIs('AWS::Cognito::ManagedLoginBranding', 3);
    template.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
      UseCognitoProvidedValues: false,
      Settings: Match.objectLike({
        categories: { global: Match.objectLike({ colorSchemeMode: 'DARK' }) },
      }),
    });
  });

  test.each([
    '/kittennote/sandbox/cognito/web-client-id',
    '/kittennote/sandbox/cognito/apple-client-id',
    '/kittennote/sandbox/cognito/mcp-client-id',
    '/kittennote/sandbox/cognito/user-pool-id',
    '/kittennote/sandbox/cognito/login-domain',
    '/kittennote/sandbox/web/bucket-name',
    '/kittennote/sandbox/web/distribution-id',
  ])('publishes SSM parameter %s', (Name) => {
    template.hasResourceProperties('AWS::SSM::Parameter', { Name, Type: 'String' });
  });
});

describe('WebStack — sandbox smoke-test auth', () => {
  test('only the sandbox MCP client allows admin password auth', () => {
    const clients = makeTemplate('sandbox').findResources('AWS::Cognito::UserPoolClient');
    const withAdmin = Object.values(clients)
      .filter((c) => c.Properties.ExplicitAuthFlows?.includes('ALLOW_ADMIN_USER_PASSWORD_AUTH'))
      .map((c) => c.Properties.ClientName);
    expect(withAdmin).toEqual(['kittennote-mcp-sandbox']);
  });
});

describe('WebStack — prod', () => {
  const template = makeTemplate('prod');

  test('no localhost callbacks on prod', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'kittennote-web-prod',
      CallbackURLs: ['https://kittennote.nakomis.com/loggedin'],
      LogoutURLs: ['https://kittennote.nakomis.com/logout'],
    });
  });

  test('no client allows admin password auth on prod', () => {
    const clients = template.findResources('AWS::Cognito::UserPoolClient');
    for (const client of Object.values(clients)) {
      expect(client.Properties.ExplicitAuthFlows).not.toContain('ALLOW_ADMIN_USER_PASSWORD_AUTH');
    }
  });

  test('prod bucket is retained', () => {
    template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
  });
});
