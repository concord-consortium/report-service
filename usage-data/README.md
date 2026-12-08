# Usage data snapshot

A monthly AWS Batch job that publishes the last 24 months of logs and an anonymized portal and LARA copy to `s3://cc-alldata/usage-data/` as five files under constant names (`logs-24mo.duckdb`, `portal-lara.duckdb`, `manifest.json`, `DATA-GUIDE.md`, `README.md`), replacing the previous month's. Both database files hold a `snapshot_info` table naming the snapshot date and window, so a script reading them in place can tell which month it has. The spec is in `specs/REPORT-220-publish-a-monthly-archive-of-the-last-24-months-of/`.

## Build and push

```bash
aws ecr-public get-login-password --region us-east-1 | docker login --username AWS --password-stdin public.ecr.aws/w4h7v9o3
docker build --build-arg IMAGE_TAG=TAG -t concord-consortium/report-service-usage-data .
docker tag concord-consortium/report-service-usage-data:latest public.ecr.aws/w4h7v9o3/concord-consortium/report-service-usage-data:TAG
docker push public.ecr.aws/w4h7v9o3/concord-consortium/report-service-usage-data:TAG
```

`TAG` is the version, like `0.1.0`. It is baked into the image as `IMAGE_TAG` and recorded in each run's output.

## Stack

Create or update the `report-service-usage-data` stack from `template.yml` with `CAPABILITY_NAMED_IAM`. Production values:

| Parameter | Value |
|---|---|
| `ContainerImageUri` | `public.ecr.aws/w4h7v9o3/concord-consortium/report-service-usage-data:TAG` |
| `VpcId` | `vpc-9c9714f9` |
| `SubnetIds` | `subnet-0b6a86fb40289fe47,subnet-0f6cf711b2389abab` (the partitioner's) |
| `PortalDbSecurityGroupId` | `sg-2dfba849` (`nextgen.db`) |
| `LaraDbSecurityGroupId` | `sg-1ffba87b` (`lara.db`) |
| `PortalDbHost` | `learn-production-aurora2-cluster.cluster-cheea3ib6y8u.us-east-1.rds.amazonaws.com` |
| `SecretsManagerEndpointSecurityGroupId` | `sg-0287848df20238e7e` (`AccessSecretsManager`, the VPC's Secrets Manager endpoint) |
| `LaraDbHost` | `lara-vpc.cheea3ib6y8u.us-east-1.rds.amazonaws.com` |
| `PortalDbPasswordSecretArn` | the `report-service-usage-data/portal-db-password` secret's ARN |
| `LaraDbPasswordSecretArn` | the `report-service-usage-data/lara-db-password` secret's ARN |
| `FailureEmail`, `AccessContact` | the address for failure emails, and who the README names for access |

The stack adds one inbound rule to each database security group (TCP 3306 from the job's own group) and one to the Secrets Manager endpoint's group (TCP 443), each a separate `AWS::EC2::SecurityGroupIngress` resource; it never changes the groups' other rules, and deleting the stack removes only those three rules. The endpoint rule is needed because the endpoint has private DNS, so the task's secret fetches go to it even though the task has a public IP. The HMAC key secret is generated on create and retained if the stack is deleted, so learner hashes stay stable.

After creating the stack, confirm the SNS subscription email sent to `FailureEmail`.

## Run by hand

The schedule runs `MODE=full` at 06:00 UTC on the 1st, for the previous month. To run it by hand, for a chosen last month and without uploading:

```bash
aws batch submit-job --job-name usage-data-dry-run \
  --job-queue report-service-usage-data-queue \
  --job-definition report-service-usage-data-job \
  --container-overrides '{
    "environment": [
      {"name": "LAST_MONTH", "value": "2026-11"},
      {"name": "DRY_RUN", "value": "1"}
    ]}'
```

`DRY_RUN=1` runs every step through verification and stops before the upload. Leave it out to publish, which replaces the five files in `usage-data/`.

`MODE=smoke` proves the job's access without building the files: the injected secrets, verified TLS and a read-only snapshot count on each database, one log file read, and a put and delete under `usage-data/` plus a small JSON result.

```bash
aws batch submit-job --job-name usage-data-smoke \
  --job-queue report-service-usage-data-queue \
  --job-definition report-service-usage-data-job \
  --container-overrides '{
    "resourceRequirements": [{"type": "VCPU", "value": "1"}, {"type": "MEMORY", "value": "2048"}],
    "environment": [
      {"name": "MODE", "value": "smoke"},
      {"name": "SMOKE_RESULT_NAME", "value": "RESULT_NAME"},
      {"name": "SMOKE_PROBE_NAME", "value": "PROBE_NAME"}
    ]}'
```

Add `{"name": "FORCE_FAIL", "value": "1"}` to the environment to fail the run on purpose and check that the failure email arrives. Logs are in the `/aws/batch/job/report-service-usage-data` log group.

## When a run fails

A run that fails before `publish` uploads nothing, so last month's files stay in place. The failure email gives the job id and Batch's status reason. The log's last line is `[failed] <step>: <error>`, naming the step: `setup` (the environment and DuckDB settings), `smoke` (any check of a `MODE=smoke` run), `portal-lara` (a database export), `logs` (a month's copy or load), `sessions` (building the sessions table), `check:<name>` (one of the checks `log-counts`, `sessions`, `table-counts`, `columns`, `hash-shape` and `leaks`), `package` (building or verifying the files) or `publish` (the upload).

The files upload in the order `logs-24mo.duckdb`, `portal-lara.duckdb`, `manifest.json`, `DATA-GUIDE.md`, `README.md`, each tried twice. A failure partway leaves the earlier files from the new snapshot and the later ones from the old. A failure on `portal-lara.duckdb` leaves the two databases' `snapshot_info` rows different, and the guide's opening block stops on that; a later failure leaves last month's `manifest.json`, `DATA-GUIDE.md` or `README.md`, whose checksums then name the old databases. Rerun the job; versions replaced in the last 7 days can also be restored from the bucket's version history.

## Access

People read the files through the `usage-data` IAM group, whose policy `AllowReadCcAlldataUsageData` allows listing `cc-alldata/usage-data/` and reading the objects under it, as `AllowReadCcAlldataHbsUsageData` does for the HBS data. Create the `report-service-usage-data-access` stack from `access.yml` once (it has no parameters, and needs `CAPABILITY_NAMED_IAM`), then add people to the group in IAM. A user already in IAM's limit of 10 groups gets the policy attached directly.

Reading the files in place over S3 (DuckDB's `ATTACH 's3://cc-alldata/usage-data/logs-24mo.duckdb'`) needs the policy's prefix-limited `s3:ListBucket` statement as well as `s3:GetObject`. DuckDB first looks for the database's `.wal` file, and without `ListBucket` S3 answers that missing key with 403 instead of 404, so the `ATTACH` fails. Keep the statement in any policy written for these files, and don't grant `s3:GetObject` alone.

## Retention

Each run replaces last month's files. `cc-alldata` is versioned, so this lifecycle rule removes the replaced versions, and any incomplete multipart upload, after 7 days:

```json
{
  "ID": "usage-data noncurrent versions after 7 days",
  "Filter": {"Prefix": "usage-data/"},
  "Status": "Enabled",
  "NoncurrentVersionExpiration": {"NoncurrentDays": 7},
  "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 7}
}
```

`put-bucket-lifecycle-configuration` replaces the bucket's whole configuration, so read it with `aws s3api get-bucket-lifecycle-configuration --bucket cc-alldata`, add this rule beside the existing ones, write the result back, and read it again to confirm every rule is there.

## Tests

The tests drive the real code against fixtures: a MySQL 8 container with TLS for the exports, and small Parquet months for the logs. They need the DuckDB CLI (the version the Dockerfile pins), the `mysql` client, Docker and Python 3.

```bash
cd test
eval "$(./start-mysql.sh)"
python3 -m unittest discover -s . -t .
./stop-mysql.sh
```

Without `MYSQL_TEST_HOST` set, the database tests are skipped locally; in CI they fail instead.
