import * as cdk from 'aws-cdk-lib';
import type * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import type { DeployEnv } from './hosted-zones';

/** Account hosting the shared deployment tracker (the nakomis prod account). */
const DEPLOYMENT_TRACKER_ACCOUNT = '637423226886';

export interface GithubCiStackProps extends cdk.StackProps {
  deployEnv: DeployEnv;
  /** ARN of the GitHub OIDC provider, which already exists in both accounts. */
  githubOidcProviderArn: string;
  /** The web bucket CI syncs the SPA into. */
  webBucket: s3.IBucket;
  /** The distribution CI invalidates after a web deploy. */
  webDistribution: cloudfront.IDistribution;
}

/**
 * The role GitHub Actions assumes to deploy KittenNote. Deliberately narrow: it may assume the CDK
 * bootstrap roles (everything an infra deploy does goes through those), record deployments in the
 * shared tracker, read this project's SSM parameters, and upload the web app.
 */
export class GithubCiStack extends cdk.Stack {
  readonly role: iam.Role;

  constructor(scope: Construct, id: string, props: GithubCiStackProps) {
    super(scope, id, props);

    const { deployEnv, githubOidcProviderArn, webBucket, webDistribution } = props;
    // Prod trusts only jobs in the `production` GitHub environment, which needs Martin's approval.
    const context = deployEnv === 'prod' ? 'environment:production' : '*';

    const githubOidc = iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(
      this,
      'GithubOidc',
      githubOidcProviderArn,
    );

    this.role = new iam.Role(this, 'CiRole', {
      roleName: `nakomis-kittennote-github-ci-${deployEnv}`,
      assumedBy: new iam.WebIdentityPrincipal(githubOidc.openIdConnectProviderArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        },
        // GitHub issues subjects carrying immutable numeric ids (repo:OWNER@ID/REPO@ID:CONTEXT);
        // the legacy name-only form is still emitted in some contexts. A list is an OR.
        StringLike: {
          'token.actions.githubusercontent.com:sub': [
            `repo:nakomis@1488244/kittennote@1479479846:${context}`,
            `repo:nakomis/kittennote:${context}`,
          ],
        },
      }),
      description: `Assumed by kittennote GitHub Actions CI (${deployEnv})`,
      inlinePolicies: {
        CdkDeploy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['sts:AssumeRole'],
              resources: [`arn:aws:iam::${this.account}:role/cdk-hnb659fds-*`],
            }),
          ],
        }),
        // The shared deployment tracker is an IAM-auth REST API in the prod account; the sandbox
        // role calls it cross-account, so it needs this identity grant as well as the tracker's
        // resource-policy allow-list.
        DeploymentTracker: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['execute-api:Invoke'],
              resources: [
                `arn:aws:execute-api:eu-west-2:${DEPLOYMENT_TRACKER_ACCOUNT}:*/*/*/deployments/*`,
              ],
            }),
          ],
        }),
        WebDeploy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['s3:PutObject', 's3:DeleteObject', 's3:ListBucket'],
              resources: [webBucket.bucketArn, `${webBucket.bucketArn}/*`],
            }),
            new iam.PolicyStatement({
              actions: ['cloudfront:CreateInvalidation'],
              resources: [
                `arn:aws:cloudfront::${this.account}:distribution/${webDistribution.distributionId}`,
              ],
            }),
            new iam.PolicyStatement({
              actions: ['ssm:GetParameter'],
              resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter/kittennote/*`],
            }),
          ],
        }),
      },
    });

    new cdk.CfnOutput(this, 'CiRoleArn', {
      value: this.role.roleArn,
      description: `IAM role for kittennote GitHub Actions CI (${deployEnv})`,
    });
  }
}
