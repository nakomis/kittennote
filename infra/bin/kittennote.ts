#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { ApiStack } from '../lib/api-stack';
import { DataStack } from '../lib/data-stack';
import { GithubCiStack } from '../lib/github-ci-stack';
import { WebCertStack } from '../lib/web-cert-stack';
import { WebStack } from '../lib/web-stack';

const npmEnvironment = process.env.NPM_ENVIRONMENT;
if (!npmEnvironment) {
  throw new Error(
    'NPM_ENVIRONMENT is not set. Use `pnpm run deploy-sandbox` or `pnpm run deploy-prod`.',
  );
}
if (npmEnvironment !== 'sandbox' && npmEnvironment !== 'prod') {
  throw new Error(`Unknown NPM_ENVIRONMENT "${npmEnvironment}". Must be "sandbox" or "prod".`);
}

const deployEnv = npmEnvironment as 'sandbox' | 'prod';
const isProd = deployEnv === 'prod';
const zoneName = isProd ? 'nakomis.com' : 'sandbox.nakomis.com';

const sandboxAccountId = '975050268859';
const prodAccountId = '637423226886';
const accountId = isProd ? prodAccountId : sandboxAccountId;

const londonEnv = { env: { account: accountId, region: 'eu-west-2' } };
const githubOidcProviderArn = `arn:aws:iam::${accountId}:oidc-provider/token.actions.githubusercontent.com`;

const app = new cdk.App();

const dataStack = new DataStack(app, 'KittenNoteDataStack', {
  ...londonEnv,
  deployEnv,
  description: `KittenNote DynamoDB table and attachments bucket (${deployEnv})`,
});

// CloudFront only accepts certificates from us-east-1.
const webCertStack = new WebCertStack(app, 'KittenNoteWebCertStack', {
  env: { account: accountId, region: 'us-east-1' },
  deployEnv,
  crossRegionReferences: true,
  description: `ACM certificate for kittennote.${zoneName} (us-east-1, for CloudFront) (${deployEnv})`,
});

const webStack = new WebStack(app, 'KittenNoteWebStack', {
  ...londonEnv,
  deployEnv,
  certificate: webCertStack.certificate,
  crossRegionReferences: true,
  description: `KittenNote web hosting and Cognito app clients (${deployEnv})`,
});

const apiStack = new ApiStack(app, 'KittenNoteApiStack', {
  ...londonEnv,
  deployEnv,
  table: dataStack.table,
  bucket: dataStack.bucket,
  description: `KittenNote HTTP API and Lambda (${deployEnv})`,
});
// The JWT authoriser reads the three client ids WebStack publishes to SSM, by name.
apiStack.addStackDependency(webStack);

new GithubCiStack(app, 'KittenNoteGithubCiStack', {
  ...londonEnv,
  deployEnv,
  githubOidcProviderArn,
  webBucket: webStack.bucket,
  webDistribution: webStack.distribution,
  description: `GitHub Actions OIDC role for kittennote CI (${deployEnv})`,
});

const { version } = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../version.json'), 'utf-8'),
) as { version: string };
cdk.Tags.of(app).add('MH-Project', 'kittennote');
cdk.Tags.of(app).add('MH-Version', version);
