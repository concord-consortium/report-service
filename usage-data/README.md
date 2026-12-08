# Usage data archive

A monthly AWS Batch job that publishes one dated archive of the last 24 months of logs and an anonymized portal and LARA copy to `s3://cc-alldata/usage-data/`. The spec is in `specs/REPORT-220-publish-a-monthly-archive-of-the-last-24-months-of/`.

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

`MODE=smoke` proves the job's access without building an archive: the injected secrets, verified TLS and a read-only snapshot count on each database, one log file read, and a put and delete under `usage-data/` plus a small JSON result.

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
