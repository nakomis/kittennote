import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { GithubCiStack } from '../lib/github-ci-stack';

function makeTemplate(deployEnv: 'sandbox' | 'prod') {
  const app = new cdk.App();
  const stack = new GithubCiStack(app, 'TestCi', {
    env: { account: '123456789012', region: 'eu-west-2' },
    deployEnv,
    githubOidcProviderArn:
      'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com',
    webBucket: s3.Bucket.fromBucketName(
      new cdk.Stack(app, 'Ext', { env: { account: '123456789012', region: 'eu-west-2' } }),
      'Web',
      `kittennote-web-123456789012-${deployEnv}`,
    ),
    webDistribution: cloudfront.Distribution.fromDistributionAttributes(
      new cdk.Stack(app, 'Ext2', { env: { account: '123456789012', region: 'eu-west-2' } }),
      'Dist',
      { distributionId: 'E123TEST', domainName: 'd123.cloudfront.net' },
    ),
  });
  return Template.fromStack(stack);
}

describe('GithubCiStack — sandbox', () => {
  const template = makeTemplate('sandbox');

  test('role trusts both OIDC subject forms for any context', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'nakomis-kittennote-github-ci-sandbox',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: { 'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com' },
              StringLike: {
                'token.actions.githubusercontent.com:sub': [
                  'repo:nakomis@1488244/kittennote@1479479846:*',
                  'repo:nakomis/kittennote:*',
                ],
              },
            },
          }),
        ],
      },
    });
  });

  test('inline policies: CDK bootstrap, tracker, web deploy', () => {
    const [role] = Object.values(template.findResources('AWS::IAM::Role')) as {
      Properties: { Policies: { PolicyName: string; PolicyDocument: unknown }[] };
    }[];
    const byName = Object.fromEntries(
      role.Properties.Policies.map((p) => [p.PolicyName, JSON.stringify(p.PolicyDocument)]),
    );
    expect(Object.keys(byName).sort()).toEqual(['CdkDeploy', 'DeploymentTracker', 'WebDeploy']);
    expect(byName.CdkDeploy).toContain('arn:aws:iam::123456789012:role/cdk-hnb659fds-*');
    expect(byName.DeploymentTracker).toContain(
      'arn:aws:execute-api:eu-west-2:637423226886:*/*/*/deployments/*',
    );
    expect(byName.WebDeploy).toContain('cloudfront:CreateInvalidation');
    expect(byName.WebDeploy).toContain('distribution/E123TEST');
    expect(byName.WebDeploy).toContain('kittennote-web-123456789012-sandbox');
    expect(byName.WebDeploy).toContain('parameter/kittennote/*');
  });
});

describe('GithubCiStack — prod', () => {
  test('prod trusts only the production environment', () => {
    makeTemplate('prod').hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'nakomis-kittennote-github-ci-prod',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Condition: Match.objectLike({
              StringLike: {
                'token.actions.githubusercontent.com:sub': [
                  'repo:nakomis@1488244/kittennote@1479479846:environment:production',
                  'repo:nakomis/kittennote:environment:production',
                ],
              },
            }),
          }),
        ],
      },
    });
  });
});
