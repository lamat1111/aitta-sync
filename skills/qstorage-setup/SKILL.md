---
name: qstorage-setup
description: Set up and verify QStorage access for Aitta Sync in Obsidian. Use when creating a dedicated bucket and IAM user in QConsole, configuring bucket-scoped credentials, or troubleshooting Aitta Sync connection errors.
---

# Set up QStorage for Aitta Sync

1. For a first sync, start with a disposable Obsidian vault and an empty private QStorage bucket. For an existing Aitta setup, confirm which bucket and prefix the user's devices already share before changing either.
2. In QConsole, create a dedicated IAM user for Aitta. Attach the [sample IAM policy](assets/aitta-bucket-policy.json) to the user after replacing both occurrences of `YOUR_BUCKET_NAME` with the exact bucket name. The policy grants bucket listing and object read, write, delete, and multipart abort permissions for that bucket.
3. Generate an access key for the IAM user in QConsole. Have the user enter the Access Key ID, Secret Access Key, and bucket name directly in **Obsidian > Settings > Aitta Sync**. Keep the key out of chat, logs, and Git. Devices that sync the same vault should use the same bucket and prefix.
4. Run **Test Connection** in Aitta Sync. It lists the bucket, writes a small temporary object, and deletes it. If it fails, check the bucket spelling, the key's IAM user, and both resource entries in the policy. A successful connection test verifies basic access. To verify sync, preview and apply the upload of a sample note, then confirm the second device downloads it before enabling auto-sync.

For live development tests, use a separate test bucket and credentials scoped to it. See the root env template for the values read by `npm run test:live`.

[QStorage user manual](https://docs.quilibrium.com/docs/api/q-storage/user-manual/getting-started/) · [Quilibrium credential guide](https://docs.quilibrium.com/docs/api/credentials/)

*Last updated: 2026-11-29*
