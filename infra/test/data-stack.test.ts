import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DataStack } from '../lib/data-stack';

function makeTemplate(deployEnv: 'sandbox' | 'prod') {
  const app = new cdk.App();
  const stack = new DataStack(app, 'TestDataStack', {
    env: { account: '123456789012', region: 'eu-west-2' },
    deployEnv,
  });
  return Template.fromStack(stack);
}

describe('DataStack — sandbox', () => {
  const template = makeTemplate('sandbox');

  test('table: pk/sk, on-demand, PITR, both GSIs projecting everything', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'kittennote-sandbox',
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [
            { AttributeName: 'gsi1pk', KeyType: 'HASH' },
            { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
        {
          IndexName: 'gsi2',
          KeySchema: [
            { AttributeName: 'gsi2pk', KeyType: 'HASH' },
            { AttributeName: 'gsi2sk', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    });
  });

  test('sandbox table and bucket are destroyed with the stack', () => {
    template.hasResource('AWS::DynamoDB::Table', { DeletionPolicy: 'Delete' });
    template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Delete' });
  });

  test('attachments bucket: private, SSE-S3, unversioned, CORS incl. localhost on sandbox', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'kittennote-attachments-123456789012-sandbox',
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        ],
      },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      VersioningConfiguration: Match.absent(),
      CorsConfiguration: {
        CorsRules: [
          Match.objectLike({
            AllowedOrigins: ['https://kittennote.sandbox.nakomis.com', 'http://localhost:3000'],
            AllowedMethods: ['GET', 'PUT', 'HEAD'],
            ExposedHeaders: ['ETag'],
          }),
        ],
      },
    });
  });

  test('bucket policy enforces TLS', () => {
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      }),
    });
  });
});

describe('DataStack — prod', () => {
  const template = makeTemplate('prod');

  test('prod data is retained', () => {
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({ TableName: 'kittennote-prod' }),
    });
    template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
  });

  test('prod CORS allows only the real web origin', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      CorsConfiguration: {
        CorsRules: [Match.objectLike({ AllowedOrigins: ['https://kittennote.nakomis.com'] })],
      },
    });
  });
});
