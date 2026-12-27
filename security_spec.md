# Cadence Firestore Security Specification

## 1. Data Invariants
1. **Strict Private Ownership (Zero Cross-User Access)**: Every document under `/users/{userId}` and all of its subcollections (`resumes`, `jobs`, `ignoredJobs`, `digests`) is strictly private to the authenticated, email-verified user whose `request.auth.uid == userId` and `data.ownerId == request.auth.uid`.
2. **Parent Existence Gate**: Every subcollection document (`resumes`, `jobs`, `ignoredJobs`, `digests`) requires the parent `/users/{userId}` document to exist and belong to `request.auth.uid`.
3. **Immutability**: `ownerId`, `id`, and `createdAt` can never be modified after document creation.
4. **Server Timestamp Integrity**: `createdAt` must equal `request.time` on create; `updatedAt` must equal `request.time` on create and update.
5. **Strict Key & Size Enforcement**: Every document rejects unknown/shadow fields via `keys().hasAll(...) && keys().hasOnly(...)` on create and `affectedKeys().hasOnly(...)` on update; every string and array enforces explicit max length bounds matching `firebase-blueprint.json`.
6. **Path ID Hardening**: Every single-document path variable (`userId`, `resumeId`, `jobId`, `ignoredId`, `digestId`) must match `^[a-zA-Z0-9_\-]+$` and length `<= 128`.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Cross-User Read (PII Leak)**: User B reads `/users/userA` or `/users/userA/jobs/job1` -> `PERMISSION_DENIED`.
2. **Unverified Email Write (Email Spoofing)**: Authenticated user with `email_verified: false` writes `/users/userA` -> `PERMISSION_DENIED`.
3. **Identity Spoofing on Create**: User A creates `/users/userA/jobs/job1` with `ownerId: "userB"` -> `PERMISSION_DENIED`.
4. **Shadow Field Injection (Workspace)**: User A writes `/users/userA` with extra field `isAdmin: true` -> `PERMISSION_DENIED`.
5. **Shadow Field Injection (Job Update)**: User A updates `/users/userA/jobs/job1` adding `ghostField: "hack"` -> `PERMISSION_DENIED`.
6. **Immutable Owner Tampering**: User A updates `/users/userA/resumes/res1` changing `ownerId` or `createdAt` -> `PERMISSION_DENIED`.
7. **Client Timestamp Forgery**: User A creates `/users/userA/jobs/job1` with a forged `createdAt` not equal to `request.time` -> `PERMISSION_DENIED`.
8. **Invalid Path ID Poisoning**: User A creates `/users/userA/jobs/bad$id..123` -> `PERMISSION_DENIED`.
9. **Oversized String DoW Attack**: User A creates a job with `title` exceeding 240 chars -> `PERMISSION_DENIED`.
10. **Invalid Enum Value**: User A updates `/users/userA/jobs/job1` setting `status: "hacked_status"` -> `PERMISSION_DENIED`.
11. **Out-of-Range Match Score**: User A creates a job with `matchScore: 999` -> `PERMISSION_DENIED`.
12. **Orphaned Subcollection Write**: User A creates `/users/userA/jobs/job1` before parent `/users/userA` exists -> `PERMISSION_DENIED`.
