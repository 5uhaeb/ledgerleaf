import { App, CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import { S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

class LedgerLeafFoundation extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
    const production = process.env.LEDGER_CDK_STAGE === 'production';
    const key = new kms.Key(this, 'DocumentsKey', { enableKeyRotation: true, removalPolicy: RemovalPolicy.RETAIN });
    const network = new ec2.Vpc(this, 'Network', { maxAzs: 2, natGateways: 0, subnetConfiguration: [
      { name: 'Public', subnetType: ec2.SubnetType.PUBLIC }, { name: 'Data', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
    ] });
    const appGroup = new ec2.SecurityGroup(this, 'ApplicationSecurityGroup', { vpc: network });
    const dbGroup = new ec2.SecurityGroup(this, 'DatabaseSecurityGroup', { vpc: network, allowAllOutbound: false });
    dbGroup.addIngressRule(appGroup, ec2.Port.tcp(5432), 'PostgreSQL from application tasks');
    const database = new rds.DatabaseInstance(this, 'Database', {
      vpc: network, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED }, securityGroups: [dbGroup],
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_17 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      credentials: rds.Credentials.fromGeneratedSecret('ledgerleaf_migration', { encryptionKey: key }),
      databaseName: 'ledgerleaf', allocatedStorage: 20, maxAllocatedStorage: 100, publiclyAccessible: false,
      storageEncrypted: true, storageEncryptionKey: key, multiAz: production, backupRetention: Duration.days(production ? 35 : 7),
      deletionProtection: true, removalPolicy: RemovalPolicy.SNAPSHOT,
    });
    const secureBucket = { blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, removalPolicy: RemovalPolicy.RETAIN };
    const documents = new s3.Bucket(this, 'StatementStorage', { ...secureBucket, encryption: s3.BucketEncryption.KMS,
      encryptionKey: key, bucketKeyEnabled: true, versioned: true,
      lifecycleRules: [{ prefix: 'quarantine/', expiration: Duration.days(7), abortIncompleteMultipartUploadAfter: Duration.days(1) }],
    });
    const frontend = new s3.Bucket(this, 'Frontend', { ...secureBucket, encryption: s3.BucketEncryption.S3_MANAGED });
    const distribution = new cloudfront.Distribution(this, 'FrontendDistribution', {
      defaultRootObject: 'index.html', minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      defaultBehavior: { origin: S3BucketOrigin.withOriginAccessControl(frontend), viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS },
    });
    const dead = new sqs.Queue(this, 'ImportDeadLetters', { encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true, retentionPeriod: Duration.days(14) });
    const jobs = new sqs.Queue(this, 'ImportJobs', { encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true,
      visibilityTimeout: Duration.minutes(3), deadLetterQueue: { queue: dead, maxReceiveCount: 4 },
    });
    const repository = new ecr.Repository(this, 'BackendImage', { imageScanOnPush: true, imageTagMutability: ecr.TagMutability.IMMUTABLE,
      encryption: ecr.RepositoryEncryption.KMS, encryptionKey: key, lifecycleRules: [{ maxImageCount: 15 }],
    });
    new logs.LogGroup(this, 'ApplicationLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.RETAIN });
    const taskExecution = new iam.Role(this, 'TaskExecution', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    repository.grantPull(taskExecution);
    for (const name of ['ApiTask', 'WorkerTask']) new iam.Role(this, name, { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
    const userPool = new cognito.UserPool(this, 'Identity', { selfSignUpEnabled: true, signInAliases: { email: true },
      autoVerify: { email: true }, accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      mfa: cognito.Mfa.OPTIONAL, mfaSecondFactor: { otp: true, sms: false }, deletionProtection: true,
      passwordPolicy: { minLength: 12, requireDigits: true, requireLowercase: true, requireUppercase: true, requireSymbols: true },
    });
    const endpoint = 'https://' + distribution.distributionDomainName;
    userPool.addClient('WebClient', { generateSecret: false, preventUserExistenceErrors: true,
      oAuth: { flows: { authorizationCodeGrant: true }, scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [endpoint + '/api/v1/auth/callback'], logoutUrls: [endpoint],
      },
    });
    for (const [name, value] of Object.entries({ FrontendUrl: endpoint, Repository: repository.repositoryUri, DocumentsBucket: documents.bucketName,
      DatabaseAddress: database.dbInstanceEndpointAddress, ImportQueue: jobs.queueUrl, UserPool: userPool.userPoolId })) {
      new CfnOutput(this, name, { value });
    }
  }
}

const app = new App({ outdir: 'cdk.out' });
const stack = new LedgerLeafFoundation(app, 'LedgerLeafFoundation');
const template = Template.fromStack(stack);
template.hasResourceProperties('AWS::RDS::DBInstance', { StorageEncrypted: true, PubliclyAccessible: false, BackupRetentionPeriod: Match.anyValue() });
template.hasResourceProperties('AWS::S3::Bucket', { PublicAccessBlockConfiguration: {
  BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true,
} });
template.hasResourceProperties('AWS::SQS::Queue', { SqsManagedSseEnabled: true, RedrivePolicy: { maxReceiveCount: 4, deadLetterTargetArn: Match.anyValue() } });
template.hasResourceProperties('AWS::Cognito::UserPoolClient', { AllowedOAuthFlows: ['code'], GenerateSecret: false });
app.synth();
console.info('Synthesized and checked the LedgerLeaf AWS foundation.');
