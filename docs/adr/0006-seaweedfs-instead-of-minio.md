# ADR-0006: SeaweedFS for local S3 (MinIO images unavailable)

**Status:** accepted

**Context.** The plan named MinIO. On 2026-11-28 the `minio/minio` image was no longer
available from Docker Hub ("repository does not exist") or Quay (401).

**Decision.** Use SeaweedFS (`chrislusf/seaweedfs:3.97`) with its S3 gateway and access-key
identities. The code uses the standard AWS S3 SDK (`@aws-sdk/client-s3`), so production points at
AWS S3 with a configuration change only.

**Consequences.** The bucket is private: anonymous GET returns 403 (verified). No code depends on
SeaweedFS specifics.
