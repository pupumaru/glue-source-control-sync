#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { GlueSourceControlSyncStack } from "../lib/glue-source-control-sync-stack";

const app = new cdk.App();

new GlueSourceControlSyncStack(app, "GlueSourceControlSyncStack", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  description:
    "SMUS Glue Job 変更時に UpdateSourceControlFromJob API で GitHub へ自動同期する構成",
});
