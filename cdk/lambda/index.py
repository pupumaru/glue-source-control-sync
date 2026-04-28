"""
Glue ジョブ変更イベントを受けて UpdateSourceControlFromJob API を呼び出す Lambda。

EventBridge から CloudTrail 経由の UpdateJob / CreateJob イベントを受信し、
対象ジョブにソースコントロール設定がある場合に GitHub へ自動同期する。

【前提条件】
SourceControlDetails は Glue Studio UI からの設定ではジョブ定義に永続化されない。
UpdateJob API で明示的に SourceControlDetails を設定する必要がある。
例:
  aws glue update-job --job-name 'my-job' --job-update '{
    "Role": "...",
    "Command": {...},
    "SourceControlDetails": {
      "Provider": "GITHUB",
      "Repository": "my-repo",
      "Branch": "main",
      "Owner": "my-org",
      "AuthStrategy": "PERSONAL_ACCESS_TOKEN",
      "AuthToken": "github_pat_xxxxx"
    }
  }'
"""

import json
import logging
import os

import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO"))

glue = boto3.client("glue")


def handler(event: dict, context) -> dict:
    """EventBridge イベントハンドラ."""
    logger.info("Received event: %s", json.dumps(event, default=str))

    detail = event.get("detail", {})
    event_name = detail.get("eventName", "")
    request_params = detail.get("requestParameters", {})

    # ジョブ名を取得
    job_name = _extract_job_name(event_name, request_params)
    if not job_name:
        logger.warning("Could not extract job name from event")
        return {"status": "skipped", "reason": "no_job_name"}

    logger.info("Processing %s for job: %s", event_name, job_name)

    # ジョブのソースコントロール設定を確認
    source_control = _get_source_control_details(job_name)
    if not source_control:
        logger.info(
            "Job '%s' has no source control configuration. Skipping.", job_name
        )
        return {"status": "skipped", "reason": "no_source_control_config"}

    # GitHub へ同期
    result = _sync_to_source_control(job_name, source_control)
    return result


def _extract_job_name(event_name: str, request_params: dict) -> str | None:
    """イベントからジョブ名を抽出する."""
    if event_name == "UpdateJob":
        job_update = request_params.get("jobUpdate", {})
        return request_params.get("jobName") or job_update.get("jobName")
    elif event_name == "CreateJob":
        return request_params.get("name")
    return None


def _get_source_control_details(job_name: str) -> dict | None:
    """ジョブのソースコントロール設定を取得する.

    SourceControlDetails は UpdateJob API で明示的に設定されている必要がある。
    Glue Studio UI の Version Control タブからの設定はジョブ定義に永続化されない。
    """
    try:
        response = glue.get_job(JobName=job_name)
        job = response.get("Job", {})
        source_control = job.get("SourceControlDetails")

        if not source_control:
            return None

        provider = source_control.get("Provider") or ""
        repository = source_control.get("Repository") or ""
        owner = source_control.get("Owner") or ""
        auth_token = source_control.get("AuthToken") or ""

        if not provider or not repository or not owner or not auth_token:
            logger.warning(
                "SourceControlDetails incomplete: Provider='%s', Owner='%s', "
                "Repository='%s', AuthToken=%s",
                provider, owner, repository,
                "set" if auth_token else "missing",
            )
            return None

        logger.info(
            "Source control config found: provider=%s, repo=%s/%s, branch=%s",
            provider, owner, repository,
            source_control.get("Branch"),
        )
        return source_control
    except ClientError as e:
        logger.error("Failed to get job '%s': %s", job_name, e)
        return None


def _sync_to_source_control(job_name: str, source_control: dict) -> dict:
    """UpdateSourceControlFromJob API を呼び出して GitHub へ同期する."""
    try:
        params: dict = {
            "JobName": job_name,
            "Provider": source_control["Provider"],
            "RepositoryName": source_control["Repository"],
            "RepositoryOwner": source_control["Owner"],
            "BranchName": source_control.get("Branch", "main"),
            "AuthStrategy": source_control.get("AuthStrategy", "PERSONAL_ACCESS_TOKEN"),
            "AuthToken": source_control["AuthToken"],
        }
        if source_control.get("Folder"):
            params["Folder"] = source_control["Folder"]

        logger.info(
            "Calling UpdateSourceControlFromJob: job=%s, provider=%s, repo=%s/%s, branch=%s",
            job_name, params["Provider"], params["RepositoryOwner"],
            params["RepositoryName"], params["BranchName"],
        )

        response = glue.update_source_control_from_job(**params)
        logger.info("Successfully synced job '%s' to source control.", job_name)
        return {
            "status": "synced",
            "jobName": response.get("JobName", job_name),
        }
    except ClientError as e:
        error_code = e.response["Error"]["Code"]
        error_message = e.response["Error"]["Message"]
        logger.error(
            "Failed to sync job '%s': [%s] %s", job_name, error_code, error_message
        )

        if error_code == "AlreadyExistsException":
            logger.info(
                "Sync already in progress for job '%s'. Skipping.", job_name)
            return {"status": "skipped", "reason": "already_in_progress"}

        return {
            "status": "error",
            "errorCode": error_code,
            "errorMessage": error_message,
        }
