# Fresnel Security Specification (Phase 0 TDD)

## 1. Data Invariants

1. **Identity & Email Verification**: All writes (`create`, `update`, `delete`) require an authenticated Firebase user with `request.auth.token.email_verified == true`. Unauthenticated and unverified clients are strictly denied on all collections.
2. **Strict PII Isolation (`/users/{userId}`)**: User documents contain `email`, `displayName`, and `photoURL`. `get` is restricted exclusively to `request.auth.uid == userId`; `list` on `/users` is permanently disabled (`if false`) so user directories or emails can never be scraped.
3. **Immutable Ownership & Timestamps**:
   - `UserProfile.uid`, `UserProfile.email`, `UserProfile.createdAt` are immutable after creation.
   - `AuditRecord.id`, `AuditRecord.ownerUid`, `AuditRecord.createdAt` are immutable after creation.
   - All `createdAt` / `updatedAt` fields must equal `request.time` (server timestamp).
4. **Master Gate & Atomic Subcollections (`/users/{userId}/audits/{auditId}/commits/{commitId}`)**:
   - Commit documents cannot be orphaned: `create` requires `existsAfter(/users/{userId}/audits/{auditId})` and `getAfter(...).data.ownerUid == request.auth.uid`.
   - Single-doc `get`, `update`, `delete` require `exists(...)` and `get(...).data.ownerUid == request.auth.uid`.
   - `list` queries enforce `resource.data.ownerUid == request.auth.uid` (and `resource.data.auditId == auditId` on commits) directly without calling `get()`/`exists()` inside `allow list`.
5. **Bounded Sizes & Strict Key Allowlists**: Every document enforces exact `keys().hasAll(...) && keys().hasOnly(...)` on `create` and action-scoped `affectedKeys().hasOnly(...)` on `update`. Every string, integer, and list is strictly bounded.
6. **Path ID Hardening**: All path IDs (`userId`, `auditId`, `commitId`) must pass `isValidId()` (`^[a-zA-Z0-9_-]+$`, `<= 128` chars) on single-document operations.

---

## 2. The "Dirty Dozen" Attack Payloads (Expected: `PERMISSION_DENIED`)

1. **DD-01 (Unauthenticated Profile Read)**: Anonymous user requests `get /users/userA` -> `PERMISSION_DENIED`.
2. **DD-02 (Cross-User PII Read)**: Signed-in `userB` requests `get /users/userA` -> `PERMISSION_DENIED`.
3. **DD-03 (User Directory Scraping)**: Signed-in `userA` requests `list /users` -> `PERMISSION_DENIED`.
4. **DD-04 (Email Spoofing / Unverified Email Write)**: User with `email_verified: false` attempts `create /users/userA` -> `PERMISSION_DENIED`.
5. **DD-05 (Shadow / Ghost Field Injection on Profile)**: Verified `userA` creates `/users/userA` with extra `"isAdmin": true` -> `PERMISSION_DENIED`.
6. **DD-06 (Immutable Field Tampering on Profile Update)**: Verified `userA` updates `/users/userA` attempting to alter `uid`, `email`, or `createdAt` -> `PERMISSION_DENIED`.
7. **DD-07 (Client-Forged Timestamp on Audit Create)**: Verified `userA` creates `/users/userA/audits/audit1` with a hardcoded ISO/Date timestamp instead of `request.time` -> `PERMISSION_DENIED`.
8. **DD-08 (Identity Spoofing on Audit Create)**: Verified `userA` creates `/users/userA/audits/audit1` with `"ownerUid": "userB"` -> `PERMISSION_DENIED`.
9. **DD-09 (ID Poisoning / Path Traversal Char)**: Verified `userA` creates `/users/userA/audits/audit$bad` (invalid chars or >128 bytes) -> `PERMISSION_DENIED`.
10. **DD-10 (Value Poisoning / Type Mismatch on Audit Update)**: Verified `userA` updates `/users/userA/audits/audit1` with `selectedCount: "all"` or `selectedCommitIds` exceeding max size 50 -> `PERMISSION_DENIED`.
11. **DD-11 (Orphaned Subcollection Commit Write)**: Verified `userA` creates `/users/userA/audits/missingAudit/commits/c1` where parent `missingAudit` does not exist -> `PERMISSION_DENIED`.
12. **DD-12 (Blanket Cross-User Audit List)**: Signed-in `userB` queries `list /users/userA/audits` (or omits `ownerUid == userB` filter) -> `PERMISSION_DENIED`.
