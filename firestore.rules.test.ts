/**
 * Fresnel Firestore Security Rules — Phase 0 "Dirty Dozen" Verification Suite
 *
 * Verifies that `firestore.rules` encodes all security invariants, helper functions,
 * Master Gate relational checks, PII isolation, and Dirty Dozen defenses.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
const BLUEPRINT_PATH = path.resolve(process.cwd(), 'firebase-blueprint.json');

const rulesText = fs.readFileSync(RULES_PATH, 'utf8');
const blueprint = JSON.parse(fs.readFileSync(BLUEPRINT_PATH, 'utf8'));

test('DD-00: rules_version = 2 and global default-deny catch-all present', () => {
  assert.match(rulesText, /rules_version\s*=\s*'2'\s*;/);
  assert.match(rulesText, /match \/\{document=\*\*\}\s*\{\s*allow read, write:\s*if false;\s*\}/);
});

test('DD-01 & DD-02: /users/{userId} enforces isOwner(userId) and blocks blanket reads', () => {
  assert.doesNotMatch(rulesText, /allow read:\s*if\s*isSignedIn\(\)\s*;/);
  assert.match(rulesText, /match \/users\/\{userId\}[\s\S]*allow get:\s*if\s*isVerifiedUser\(\)\s*&&\s*isValidId\(userId\)\s*&&\s*isOwner\(userId\)\s*;/);
});

test('DD-03: /users directory list is explicitly denied to block PII scraping', () => {
  assert.match(rulesText, /match \/users\/\{userId\}[\s\S]*allow list:\s*if\s*false\s*;/);
});

test('DD-04: verified email check (email_verified == true) required on writes', () => {
  assert.match(
    rulesText,
    /function isVerifiedUser\(\)\s*\{\s*return isSignedIn\(\)\s*&&\s*request\.auth\.token\.email_verified\s*==\s*true;\s*\}/
  );
});

test('DD-05: shadow/ghost field protection uses keys().hasAll() + keys().hasOnly() and affectedKeys().hasOnly()', () => {
  assert.ok(rulesText.includes('data.keys().hasAll('));
  assert.ok(rulesText.includes('data.keys().hasOnly('));
  assert.ok(rulesText.includes('incoming().diff(existing()).affectedKeys().hasOnly('));
});

test('DD-06: immutable identity and createdAt fields are locked on update', () => {
  assert.ok(rulesText.includes('incoming().uid == existing().uid'));
  assert.ok(rulesText.includes('incoming().email == existing().email'));
  assert.ok(rulesText.includes('incoming().ownerUid == existing().ownerUid'));
  assert.ok(rulesText.includes('incoming().createdAt == existing().createdAt'));
});

test('DD-07: server timestamp integrity (request.time) enforced on create and update', () => {
  assert.ok(rulesText.includes('incoming().createdAt == request.time'));
  assert.ok(rulesText.includes('incoming().updatedAt == request.time'));
});

test('DD-08: identity spoofing blocked via uid/ownerUid == request.auth.uid', () => {
  assert.ok(rulesText.includes('data.uid == userId'));
  assert.ok(rulesText.includes('data.ownerUid == userId'));
  assert.ok(rulesText.includes('isOwner(userId)'));
});

test('DD-09: path ID poisoning guard isValidId() matches ^[a-zA-Z0-9_\\\\-]+$ and <= 128', () => {
  assert.match(
    rulesText,
    /function isValidId\(id\)\s*\{\s*return id is string && id\.size\(\) >= 1 && id\.size\(\) <= 128 && id\.matches\('\^\[a-zA-Z0-9_\\\\-\]\+\$'\);\s*\}/
  );
});

test('DD-10: array bounds, first-element validation, and selectedCount consistency enforced', () => {
  assert.ok(rulesText.includes('data.selectedCommitIds is list'));
  assert.ok(rulesText.includes('data.selectedCommitIds.size() <= 50'));
  assert.ok(rulesText.includes('data.selectedCommitIds.size() == data.selectedCount'));
  assert.ok(rulesText.includes('data.selectedCount <= data.totalCommits'));
  assert.ok(rulesText.includes('(data.selectedCommitIds.size() == 0 || isValidId(data.selectedCommitIds[0]))'));
  assert.ok(rulesText.includes('data.files is list'));
  assert.ok(rulesText.includes('data.files.size() <= 25'));
});

test('DD-11: Master Gate existsAfter/getAfter & exists/get enforce parent AuditRecord ownership on commits', () => {
  assert.ok(rulesText.includes('existsAfter(/databases/$(database)/documents/users/$(userId)/audits/$(auditId))'));
  assert.ok(rulesText.includes('getAfter(/databases/$(database)/documents/users/$(userId)/audits/$(auditId)).data.ownerUid == request.auth.uid'));
  assert.ok(rulesText.includes('exists(/databases/$(database)/documents/users/$(userId)/audits/$(auditId))'));
  assert.ok(rulesText.includes('get(/databases/$(database)/documents/users/$(userId)/audits/$(auditId)).data.ownerUid == request.auth.uid'));
});

test('DD-12: allow list evaluates resource.data.ownerUid (and auditId on commits) without get()/exists()', () => {
  assert.match(
    rulesText,
    /allow list:\s*if\s*isVerifiedUser\(\)\s*&&\s*isOwner\(userId\)\s*&&\s*resource\.data\.ownerUid\s*==\s*request\.auth\.uid\s*;/
  );
  assert.match(
    rulesText,
    /allow list:\s*if\s*isVerifiedUser\(\)\s*&&\s*isValidId\(userId\)\s*&&\s*isValidId\(auditId\)\s*&&\s*isOwner\(userId\)\s*&&\s*resource\.data\.ownerUid\s*==\s*request\.auth\.uid\s*&&\s*resource\.data\.auditId\s*==\s*auditId\s*;/
  );
  assert.ok(blueprint.firestore['/users/{userId}']);
  assert.ok(blueprint.firestore['/users/{userId}/audits/{auditId}']);
  assert.ok(blueprint.firestore['/users/{userId}/audits/{auditId}/commits/{commitId}']);
  assert.ok(blueprint.firestore['/users/{userId}/webhooks/{webhookId}']);
});

test('DD-13: /users/{userId}/webhooks enforces owner-only access, HTTPS URLs, no embedded credentials, and valid events', () => {
  assert.ok(rulesText.includes('function isValidWebhookConfig('));
  assert.ok(rulesText.includes("data.url.matches('^https://[^\\\\s]+$')"));
  assert.ok(rulesText.includes("!data.url.matches('^https://[^/]*@.*$')"));
  assert.ok(rulesText.includes("data.events.hasOnly(['audit.completed', 'lhr.completed', 'pr.created'])"));
  assert.match(
    rulesText,
    /match \/webhooks\/\{webhookId\}[\s\S]*allow list:\s*if\s*isVerifiedUser\(\)\s*&&\s*isOwner\(userId\)\s*&&\s*resource\.data\.ownerUid\s*==\s*request\.auth\.uid\s*;/
  );
  assert.ok(blueprint.entities.WebhookConfig);
});

test('DD-14: immutable clientTimestamp, private/loopback webhook host blocking, and monotonic deliveryCount increments', () => {
  assert.ok(rulesText.includes('incoming().clientTimestamp == existing().clientTimestamp'));
  assert.ok(
    rulesText.includes(
      "!data.url.lower().matches('^https://(localhost|127\\\\.0\\\\.0\\\\.1|0\\\\.0\\\\.0\\\\.0|\\\\[::1\\\\]|169\\\\.254\\\\.169\\\\.254|[^/:]+\\\\.(local|internal|localhost))([:/].*)?$')"
    )
  );
  assert.ok(rulesText.includes('incoming().deliveryCount == existing().deliveryCount + 1'));
  const auditsUpdateMatch = rulesText.match(/match \/audits\/\{auditId\}[\s\S]*?allow update:[\s\S]*?\);/);
  assert.ok(auditsUpdateMatch, 'expected audits allow update block');
  assert.doesNotMatch(auditsUpdateMatch[0], /affectedKeys\(\)\.hasOnly\(\[[\s\S]*'clientTimestamp'/);
});
