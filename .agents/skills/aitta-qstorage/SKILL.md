---
name: aitta-qstorage
description: Access, inspect, and troubleshoot Quilibrium QStorage buckets used by Aitta Sync. Use for QConsole setup, scoped credentials, AWS CLI operations, sync prefixes, and live storage tests in this repository.
---

# QStorage for Aitta Sync

Use `https://qstorage.quilibrium.com` with region `q-world-1` and path-style addressing. For plugin changes, reuse `createQStorageClient` in `src/qstorage-client.ts` and the transfer methods in `src/file-transfer.ts`. The plugin uses Obsidian's HTTP handler so requests work on mobile.

## Set up access

- Create or select a bucket in QConsole. Use a scoped access key for the bucket, with read-only permissions for inspection or the permissions needed for the requested writes. Aitta sync needs to list, read, upload, and delete objects. Manage identities, policies attached to identities, and access keys in QConsole. The QStorage endpoint serves S3 operations and returns 404 for AWS IAM calls.
- Use credentials already supplied through the user's local credential provider. For the CLI example, use a QStorage-specific AWS CLI profile and configure path-style addressing with `aws configure set s3.addressing_style path --profile qstorage`. If the credentials are injected into the process, omit `--profile qstorage` and configure path-style addressing in the active profile. Keep credentials out of the repository, chat, command arguments, and logs. Never inspect local secret files or print credential values.
- Identify the exact bucket and prefix before acting. For example, Aitta normalizes `vault` to `vault/`. Object keys are byte-exact, including Unicode spelling. Use the key returned by the listing when inspecting or downloading a specific object.

## Inspect and troubleshoot

Start with a scoped listing. Replace the example bucket and prefix with the authorized target.

```text
aws --profile qstorage --endpoint-url https://qstorage.quilibrium.com --region q-world-1 s3api list-objects-v2 --bucket example-bucket --prefix vault/ --max-keys 10 --no-paginate
```

Use `s3api head-object --bucket example-bucket --key vault/example.md` with the same CLI options to inspect one object's metadata. Aitta records the source file's mtime in the object's `mtime` user metadata when uploading.

If listing works but AWS CLI v2 uploads fail with `AccessDenied`, check the CLI's automatic checksum behavior as well as the key's write permissions. QStorage has rejected the CLI's default CRC64-NVME upload checksum. Set `AWS_REQUEST_CHECKSUM_CALCULATION=when_required` and `AWS_RESPONSE_CHECKSUM_VALIDATION=when_required` in the CLI process environment before retrying.

For a scoped upload or download, use `aws s3 cp` with the same endpoint, region, and credential setup. Verify the source and destination first. Use a dedicated test prefix for write probes. Direct overwrites and deletes inside a synced prefix bypass Aitta's rechecks and trash handling.

## Test Aitta

Use `npm run build` and `npm test` for offline sync checks. For authorized live testing, use `npm run test:live` with a test bucket. It accepts `QSTORAGE_ACCESS_KEY_ID`, `QSTORAGE_SECRET_ACCESS_KEY`, and `QSTORAGE_TEST_BUCKET` from the environment. When supplying all settings through the process environment, point `QSTORAGE_ENV_FILE` at a nonexistent path to skip the default local env file. An existing `QSTORAGE_BUCKET` overrides the test bucket, so verify the target before running. The suite writes and cleans up under a throwaway prefix.

*Last updated: 2026-11-29*
