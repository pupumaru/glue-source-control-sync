import * as cdk from "aws-cdk-lib";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";
import * as path from "path";

export interface GlueSourceControlSyncStackProps extends cdk.StackProps {
  /**
   * 同期対象の Glue ジョブ名のプレフィックス（省略時は全ジョブ対象）
   */
  readonly jobNamePrefix?: string;
}

export class GlueSourceControlSyncStack extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props?: GlueSourceControlSyncStackProps
  ) {
    super(scope, id, props);

    // ── Lambda: UpdateSourceControlFromJob を呼び出す ──────────────
    const logGroup = new logs.LogGroup(this, "GlueSyncToGitHubFnLogs", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const syncFn = new lambda.Function(this, "GlueSyncToGitHubFn", {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: "index.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "..", "lambda")),
      timeout: cdk.Duration.seconds(60),
      memorySize: 128,
      environment: {
        LOG_LEVEL: "INFO",
      },
      logGroup,
      description:
        "Glue ジョブ変更イベントを受けて UpdateSourceControlFromJob API を呼び出す",
    });

    // Lambda に Glue ソースコントロール同期の権限を付与
    syncFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "glue:UpdateSourceControlFromJob",
          "glue:GetJob",
          "glue:UpdateJob",
        ],
        resources: ["*"],
      })
    );

    // S3 スクリプト読み取り権限（Push 時に必要）
    syncFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: ["*"],
      })
    );

    // iam:PassRole（UpdateSourceControlFromJob が内部的にジョブのロールを渡すため必要）
    syncFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["iam:PassRole"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "iam:PassedToService": "glue.amazonaws.com",
          },
        },
      })
    );

    // ── EventBridge Rule: Glue UpdateJob API コールを検知 ─────────
    //
    // CloudTrail 経由で以下の Glue API コールを捕捉:
    //   - UpdateJob: ジョブ定義の変更
    //   - CreateJob: 新規ジョブ作成
    //
    // 注意: UpdateSourceControlFromJob 自体は対象外（無限ループ防止）
    //
    // Lambda 自身のロール ARN プレフィックスでフィルタするため、
    // Lambda 関数作成後に確定するロール名を CloudFormation の組み込み関数で解決する
    const lambdaRoleCfn = syncFn.role!.node.defaultChild as iam.CfnRole;
    const lambdaRoleArnPrefix = `arn:${this.partition}:sts::${this.account}:assumed-role/${lambdaRoleCfn.ref}`;

    const rule = new events.Rule(this, "GlueJobChangeRule", {
      ruleName: "glue-job-change-to-github-sync",
      description:
        "Glue ジョブの作成・更新を検知して GitHub へ自動同期する",
      eventPattern: {
        source: ["aws.glue"],
        detailType: ["AWS API Call via CloudTrail"],
        detail: {
          eventSource: ["glue.amazonaws.com"],
          eventName: ["UpdateJob", "CreateJob"],
          // エラーレスポンスは除外
          errorCode: [{ exists: false }],
          // Lambda 自身からの UpdateJob（UpdateSourceControlFromJob 内部）は除外
          userIdentity: {
            arn: [
              {
                "anything-but": {
                  prefix: lambdaRoleArnPrefix,
                },
              },
            ],
          },
        },
      },
    });

    rule.addTarget(
      new targets.LambdaFunction(syncFn, {
        retryAttempts: 2,
      })
    );

    // ── Outputs ──────────────────────────────────────────────────
    new cdk.CfnOutput(this, "SyncFunctionArn", {
      value: syncFn.functionArn,
      description: "GitHub 同期 Lambda 関数の ARN",
    });

    new cdk.CfnOutput(this, "EventRuleName", {
      value: rule.ruleName!,
      description: "EventBridge ルール名",
    });
  }
}
