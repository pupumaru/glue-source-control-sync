# Glue Job → GitHub 自動同期 CDK

SMUS（SageMaker Unified Studio）上で Glue ジョブを変更した際に、EventBridge 経由で `UpdateSourceControlFromJob` API を自動的に呼び出し、GitHub リポジトリへジョブ定義（JSON）とスクリプトを自動コミットする構成のサンプル。

## 背景・課題

データエンジニアに SMUS 上で作業を完結させてもらいたい場合に、バージョン管理に課題が生じる。スクリプト等は SMUS 側でもバージョン管理可能であるが、ジョブ自体のバージョン管理は 2026/04/28 時点では機能として提供されていない。

本 CDK スタックは、SMUS でジョブを Save するだけで自動的に GitHub へ同期される仕組みを提供し、上記の課題を解決する。

## 制約事項

[AWS Glue Git 連携の公式ドキュメント](https://docs.aws.amazon.com/glue/latest/dg/edit-job-add-source-control-integration.html) より:

- **Notebook ジョブは非対応** — Glue Studio の Version Control は Script / Visual ETL ジョブのみサポート
- **GitLab-Groups からの Push/Pull は非対応**
- **Push は上書き動作** — リポジトリ側が別ユーザーにより変更されていても、Glue Studio からの Push で上書きされる（マージではない）
- **リポジトリへの接続はセッションごと** — Glue Studio にログインするたびに Version Control タブの情報（PAT 等）を再入力する必要がある
- **対応プロバイダ**: GitHub, GitLab, Bitbucket, AWS CodeCommit

## アーキテクチャ

```mermaid
sequenceDiagram
    participant User as ユーザー (SMUS)
    participant Glue as AWS Glue
    participant CT as CloudTrail
    participant EB as EventBridge
    participant Lambda as Lambda
    participant GH as GitHub

    User->>Glue: ジョブ Save (UpdateJob API)
    Glue->>CT: API コール記録
    CT->>EB: イベント転送
    EB->>EB: フィルタ判定<br/>(Lambda自身のロールを除外)
    EB->>Lambda: イベント配信
    Lambda->>Glue: GetJob (SourceControlDetails 取得)
    Glue-->>Lambda: Provider, Owner, Repo, PAT 等
    Lambda->>Glue: UpdateSourceControlFromJob
    Glue->>GH: コミット作成<br/>(ジョブ定義JSON + スクリプト)
    GH-->>Glue: 成功
    Glue-->>Lambda: JobName
```

## 前提条件

1. 対象の Glue ジョブに `SourceControlDetails` が API 経由で設定済みであること
2. GitHub PAT に `repo` スコープ（Classic）または `Contents: Read and write`（Fine-grained）の権限があること

## SourceControlDetails の設定

Glue Studio UI の Version Control タブからの設定は **ジョブ定義に永続化されない**。
`UpdateJob` API で明示的に設定する必要がある。

```bash
aws glue update-job \
  --job-name 'your-job-name' \
  --job-update '{
    "Role": "arn:aws:iam::ACCOUNT_ID:role/YOUR_GLUE_ROLE",
    "Command": {
      "Name": "glueetl",
      "ScriptLocation": "s3://your-bucket/scripts/your-script.py",
      "PythonVersion": "3"
    },
    "SourceControlDetails": {
      "Provider": "GITHUB",
      "Repository": "your-repo",
      "Branch": "main",
      "Owner": "your-github-org-or-user",
      "AuthStrategy": "PERSONAL_ACCESS_TOKEN",
      "AuthToken": "github_pat_xxxxx"
    }
  }'
```

> **注意**: SMUS で Save する際に Version Control タブの設定が入力済みであれば `SourceControlDetails` は保持される。セッション切れ後に設定なしで Save すると消える。

## デプロイ

```bash
cd cdk
npm install
npx cdk synth
npx cdk deploy --profile YOUR_PROFILE
```

## CDK スタック構成

```
cdk/
├── bin/app.ts                              # エントリポイント
├── lib/glue-source-control-sync-stack.ts   # スタック定義
├── lambda/index.py                         # Lambda ハンドラ
├── cdk.json
├── package.json
└── tsconfig.json
```

## リソース

| リソース | 種類 | 説明 |
|---------|------|------|
| GlueSyncToGitHubFn | Lambda (Python 3.13) | UpdateSourceControlFromJob 呼び出し |
| GlueJobChangeRule | EventBridge Rule | CloudTrail 経由の UpdateJob/CreateJob 検知 |
| LogGroup | CloudWatch Logs | Lambda ログ（14日保持） |
| IAM Role | IAM | Lambda 実行ロール |

## Lambda に必要な IAM 権限

| 権限 | 用途 |
|------|------|
| `glue:UpdateSourceControlFromJob` | GitHub へ同期する本命の API |
| `glue:GetJob` | ジョブの `SourceControlDetails`（PAT 等）を取得 |
| `glue:UpdateJob` | `UpdateSourceControlFromJob` が内部的に `UpdateJob` を呼び出して `LastCommitId` / `LastSyncTimestamp` を更新するため必要 |
| `s3:GetObject` | Push 時にジョブのスクリプトを S3 から読み取るため（[公式ドキュメント](https://docs.aws.amazon.com/glue/latest/dg/edit-job-add-source-control-integration.html) 記載） |
| `iam:PassRole` | `UpdateSourceControlFromJob` 内部の `UpdateJob` がジョブに紐づく IAM ロールを引き回すため必要（Glue サービスへの PassRole に限定） |

## EventBridge ルール

```json
{
  "source": ["aws.glue"],
  "detail-type": ["AWS API Call via CloudTrail"],
  "detail": {
    "eventSource": ["glue.amazonaws.com"],
    "eventName": ["UpdateJob", "CreateJob"],
    "errorCode": [{ "exists": false }],
    "userIdentity": {
      "arn": [{ "anything-but": { "prefix": "arn:aws:sts::ACCOUNT:assumed-role/LAMBDA_ROLE_NAME" } }]
    }
  }
}
```

無限ループ防止: `UpdateSourceControlFromJob` が内部的に `UpdateJob` を発行するため、Lambda 自身のロールからのイベントを除外。

## ライセンス

本プロジェクトは [MIT No Attribution (MIT-0)](./LICENSE) ライセンスで公開されています。
