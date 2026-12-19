---
category: Added
---

`@terreno/api` exports a storage adapter contract with memory, local disk, Google Cloud Storage and S3-compatible adapters, plus `LocalStorageApp` for local signed URLs. `storageAdapterContractCases` in `@terreno/api/testing` checks any adapter. The vendor SDKs are optional peer dependencies. Every adapter rejects the same unsafe keys (traversal, empty or `.` segments, control characters), and the local disk adapter never follows a symlink.
