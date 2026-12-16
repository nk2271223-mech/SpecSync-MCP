import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_VERIFICATION_NOTE,
  deriveEffectiveStatus,
  isValidCommitSha,
  isValidCriterionId,
  isValidHttpsUrl,
  isValidIsoTimestamp,
  isValidIssueKey,
} from '../src/domain/verification';
import {
  AiEvidenceWriter,
  assertValidKvsKey,
  CiEvidenceWriter,
  createInMemoryKvsBackend,
  CriterionRepository,
  KeyBuilder,
  SpecSyncPolicyError,
  SpecSyncValidationError,
  VerificationQueryService,
} from '../src/storage/specSyncStore';

test('domain validators enforce Jira issue key, criterion ID, commit SHA, HTTPS URL, and ISO timestamp', () => {
  assert.equal(isValidIssueKey('PROJ-123'), true);
  assert.equal(isValidIssueKey('SPEC_1-42'), true);
  assert.equal(isValidIssueKey('proj-1'), false);
  assert.equal(isValidIssueKey('PROJ'), false);

  assert.equal(isValidCriterionId('AC-1'), true);
  assert.equal(isValidCriterionId('ac_2.login'), true);
  assert.equal(isValidCriterionId('AC/1'), false);
  assert.equal(isValidCriterionId(''), false);

  assert.equal(isValidCommitSha('abc1234'), true);
  assert.equal(isValidCommitSha('0123456789abcdef0123456789abcdef01234567'), true);
  assert.equal(isValidCommitSha('short'), false);
  assert.equal(isValidCommitSha('zzzzzzz'), false);

  assert.equal(isValidHttpsUrl('https://github.com/org/repo/actions/runs/123'), true);
  assert.equal(isValidHttpsUrl('http://github.com/org/repo/actions/runs/123'), false);
  assert.equal(isValidHttpsUrl('not-a-url'), false);

  assert.equal(isValidIsoTimestamp('2026-12-14T10:00:00.000Z'), true);
  assert.equal(isValidIsoTimestamp('not-a-date'), false);
});

test('deriveEffectiveStatus computes NOT_VERIFIED, AI_REPORTED, CI_VERIFIED, CI_FAILED, and supersedes stale CI on newer AI commit', () => {
  assert.equal(deriveEffectiveStatus(undefined, undefined), 'NOT_VERIFIED');

  const aiCommit1 = {
    eventId: 'e1',
    issueKey: 'SPEC-1',
    criterionId: 'AC-1',
    claimedStatus: 'AI_REPORTED' as const,
    summary: 'Implemented feature',
    commitSha: '1111111',
    timestamp: '2026-12-14T10:00:00.000Z',
    source: 'AI_MCP' as const,
  };
  assert.equal(deriveEffectiveStatus(aiCommit1, undefined), 'AI_REPORTED');

  const ciVerifiedCommit1 = {
    eventId: 'c1',
    issueKey: 'SPEC-1',
    criterionId: 'AC-1',
    status: 'CI_VERIFIED' as const,
    summary: 'All 12 tests passed',
    commitSha: '1111111',
    ciRunUrl: 'https://github.com/org/repo/actions/runs/1',
    timestamp: '2026-12-14T10:05:00.000Z',
    source: 'GITHUB_ACTIONS_CI' as const,
  };
  assert.equal(deriveEffectiveStatus(aiCommit1, ciVerifiedCommit1), 'CI_VERIFIED');

  const ciFailedCommit1 = {
    ...ciVerifiedCommit1,
    status: 'CI_FAILED' as const,
    summary: '2 tests failed',
  };
  assert.equal(deriveEffectiveStatus(aiCommit1, ciFailedCommit1), 'CI_FAILED');

  // Newer AI report for a different commit reverts effective status back to AI_REPORTED.
  const aiCommit2 = {
    ...aiCommit1,
    eventId: 'e2',
    commitSha: '2222222',
    timestamp: '2026-12-14T10:10:00.000Z',
  };
  assert.equal(deriveEffectiveStatus(aiCommit2, ciVerifiedCommit1), 'AI_REPORTED');
});

test('deriveEffectiveStatus handles newer AI evidence without commitSha and preserves matching or newer CI status', () => {
  const ciVerified = {
    eventId: 'c1',
    issueKey: 'SPEC-2',
    criterionId: 'AC-1',
    status: 'CI_VERIFIED' as const,
    summary: 'Passed in CI',
    commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
    ciRunUrl: 'https://github.com/org/repo/actions/runs/10',
    timestamp: '2026-12-14T12:00:00.000Z',
    source: 'GITHUB_ACTIONS_CI' as const,
  };

  const ciFailed = {
    ...ciVerified,
    eventId: 'c2',
    status: 'CI_FAILED' as const,
    summary: 'Failed in CI',
  };

  // Newer AI evidence with no commitSha must revert both CI_VERIFIED and CI_FAILED to AI_REPORTED.
  const newerAiNoSha = {
    eventId: 'a1',
    issueKey: 'SPEC-2',
    criterionId: 'AC-1',
    claimedStatus: 'AI_REPORTED' as const,
    summary: 'Local edits before committing',
    timestamp: '2026-12-14T12:05:00.000Z',
    source: 'AI_MCP' as const,
  };
  assert.equal(deriveEffectiveStatus(newerAiNoSha, ciVerified), 'AI_REPORTED');
  assert.equal(deriveEffectiveStatus(newerAiNoSha, ciFailed), 'AI_REPORTED');

  // Newer AI evidence with a different commitSha reverts to AI_REPORTED.
  const newerAiDifferentSha = {
    ...newerAiNoSha,
    eventId: 'a2',
    commitSha: '9999999999999999999999999999999999999999',
  };
  assert.equal(deriveEffectiveStatus(newerAiDifferentSha, ciVerified), 'AI_REPORTED');

  // Newer AI evidence referencing the exact same commit (case-insensitive) preserves CI status.
  const newerAiSameSha = {
    ...newerAiNoSha,
    eventId: 'a3',
    commitSha: 'ABCDEF1234567890ABCDEF1234567890ABCDEF12',
  };
  assert.equal(deriveEffectiveStatus(newerAiSameSha, ciVerified), 'CI_VERIFIED');
  assert.equal(deriveEffectiveStatus(newerAiSameSha, ciFailed), 'CI_FAILED');

  // Older AI evidence (different or missing SHA) is superseded by newer CI evidence.
  const olderAiDifferentSha = {
    ...newerAiDifferentSha,
    eventId: 'a4',
    timestamp: '2026-12-14T11:55:00.000Z',
  };
  const olderAiNoSha = {
    ...newerAiNoSha,
    eventId: 'a5',
    timestamp: '2026-12-14T11:55:00.000Z',
  };
  assert.equal(deriveEffectiveStatus(olderAiDifferentSha, ciVerified), 'CI_VERIFIED');
  assert.equal(deriveEffectiveStatus(olderAiNoSha, ciVerified), 'CI_VERIFIED');
  assert.equal(deriveEffectiveStatus(olderAiDifferentSha, ciFailed), 'CI_FAILED');
});

test('KVS key validation rejects slashes and overly long keys', () => {
  const validKey = KeyBuilder.aiEvent('SPEC-1', 'AC-1', '2026-12-14T10:00:00.000Z', 'evt-1');
  assert.equal(validKey, 'evt:ai:SPEC-1:AC-1:20261214T100000000Z:evt-1');

  assert.throws(() => assertValidKvsKey('bad/key'), SpecSyncValidationError);
  assert.throws(() => assertValidKvsKey('a'), SpecSyncValidationError);
  assert.throws(() => assertValidKvsKey('a'.repeat(501)), SpecSyncValidationError);
});

test('AI write path is strictly isolated from CI status and CI storage namespace', async () => {
  const backend = createInMemoryKvsBackend();
  const criteriaRepo = new CriterionRepository(backend);
  const aiWriter = new AiEvidenceWriter(backend);
  const queryService = new VerificationQueryService(backend);

  await criteriaRepo.upsertCriterion({
    issueKey: 'SPEC-10',
    criterionId: 'AC-1',
    description: 'User can view verification summary in Jira',
    timestamp: '2026-12-14T09:00:00.000Z',
  });

  // Attempting to smuggle CI_VERIFIED or CI_FAILED through an untyped payload must throw.
  await assert.rejects(
    () =>
      aiWriter.recordAiEvidence({
        issueKey: 'SPEC-10',
        criterionId: 'AC-1',
        summary: 'Trying to force CI_VERIFIED',
        status: 'CI_VERIFIED',
      } as unknown as Parameters<AiEvidenceWriter['recordAiEvidence']>[0]),
    SpecSyncPolicyError
  );

  await assert.rejects(
    () =>
      aiWriter.recordAiEvidence({
        issueKey: 'SPEC-10',
        criterionId: 'AC-1',
        summary: 'Trying to force CI_FAILED',
        claimedStatus: 'CI_FAILED',
      } as unknown as Parameters<AiEvidenceWriter['recordAiEvidence']>[0]),
    SpecSyncPolicyError
  );

  // Two sequential AI submissions produce two unique event keys (not a growing array).
  const firstEvent = await aiWriter.recordAiEvidence({
    issueKey: 'SPEC-10',
    criterionId: 'AC-1',
    summary: 'Initial implementation self-check passed',
    commitSha: 'aaaa111',
    timestamp: '2026-12-14T09:05:00.000Z',
  });
  const secondEvent = await aiWriter.recordAiEvidence({
    issueKey: 'SPEC-10',
    criterionId: 'AC-1',
    summary: 'Refined edge cases self-check passed',
    commitSha: 'bbbb222',
    timestamp: '2026-12-14T09:06:00.000Z',
  });

  assert.notEqual(firstEvent.eventId, secondEvent.eventId);

  const aiEvents = await queryService.listAiEvidenceEvents('SPEC-10', 'AC-1');
  const ciEvents = await queryService.listCiEvidenceEvents('SPEC-10', 'AC-1');

  assert.equal(aiEvents.length, 2);
  assert.equal(ciEvents.length, 0);

  const summary = await queryService.getIssueVerificationSummary('SPEC-10');
  assert.equal(summary.isPlaceholder, false);
  assert.equal(summary.counts.AI_REPORTED, 1);
  assert.equal(summary.counts.CI_VERIFIED, 0);
  assert.equal(summary.criteria[0]?.latestAiEvidence?.summary, 'Refined edge cases self-check passed');
  assert.equal(summary.criteria[0]?.latestCiEvidence, undefined);
});

test('CI write path records CI_VERIFIED / CI_FAILED separately from AI evidence and updates issue summary', async () => {
  const backend = createInMemoryKvsBackend();
  const criteriaRepo = new CriterionRepository(backend);
  const aiWriter = new AiEvidenceWriter(backend);
  const ciWriter = new CiEvidenceWriter(backend);
  const queryService = new VerificationQueryService(backend);

  await criteriaRepo.upsertCriterion({
    issueKey: 'SPEC-20',
    criterionId: 'AC-1',
    description: 'HMAC verification rejects invalid signatures',
    timestamp: '2026-12-14T10:00:00.000Z',
  });
  await criteriaRepo.upsertCriterion({
    issueKey: 'SPEC-20',
    criterionId: 'AC-2',
    description: 'CI pipeline reports failed suite accurately',
    timestamp: '2026-12-14T10:00:00.000Z',
  });
  await criteriaRepo.upsertCriterion({
    issueKey: 'SPEC-20',
    criterionId: 'AC-3',
    description: 'Pending criterion not started yet',
    timestamp: '2026-12-14T10:00:00.000Z',
  });

  await aiWriter.recordAiEvidence({
    issueKey: 'SPEC-20',
    criterionId: 'AC-1',
    summary: 'AI self-reported unit tests pass',
    commitSha: '1234abc',
    timestamp: '2026-12-14T10:01:00.000Z',
  });

  await ciWriter.recordCiVerification({
    issueKey: 'SPEC-20',
    criterionId: 'AC-1',
    status: 'CI_VERIFIED',
    summary: 'GitHub Actions: 8/8 tests passed',
    testSuite: 'unit',
    passedTests: 8,
    failedTests: 0,
    commitSha: '1234abc',
    ciRunUrl: 'https://github.com/org/specsync/actions/runs/999',
    timestamp: '2026-12-14T10:02:00.000Z',
  });

  await ciWriter.recordCiVerification({
    issueKey: 'SPEC-20',
    criterionId: 'AC-2',
    status: 'CI_FAILED',
    summary: 'GitHub Actions: 1/4 tests failed',
    testSuite: 'integration',
    passedTests: 3,
    failedTests: 1,
    commitSha: '1234abc',
    ciRunUrl: 'https://github.com/org/specsync/actions/runs/999',
    timestamp: '2026-12-14T10:02:00.000Z',
  });

  const summary = await queryService.getIssueVerificationSummary('SPEC-20');
  assert.equal(summary.counts.total, 3);
  assert.equal(summary.counts.CI_VERIFIED, 1);
  assert.equal(summary.counts.CI_FAILED, 1);
  assert.equal(summary.counts.NOT_VERIFIED, 1);
  assert.equal(summary.counts.AI_REPORTED, 0);

  // Separate AI and CI evidence are both preserved on AC-1.
  const ac1 = summary.criteria.find((c) => c.criterion.criterionId === 'AC-1');
  assert.equal(ac1?.latestAiEvidence?.summary, 'AI self-reported unit tests pass');
  assert.equal(ac1?.latestCiEvidence?.summary, 'GitHub Actions: 8/8 tests passed');
});

test('VerificationQueryService returns placeholder summary when issue has no criteria', async () => {
  const backend = createInMemoryKvsBackend();
  const queryService = new VerificationQueryService(backend);

  const summary = await queryService.getIssueVerificationSummary('SPEC-999');
  assert.equal(summary.issueKey, 'SPEC-999');
  assert.equal(summary.isPlaceholder, true);
  assert.equal(summary.criteria.length, 0);
  assert.deepEqual(summary.counts, {
    NOT_VERIFIED: 0,
    AI_REPORTED: 0,
    CI_VERIFIED: 0,
    CI_FAILED: 0,
    total: 0,
  });
  assert.equal(summary.verificationNote, DEFAULT_VERIFICATION_NOTE);
  assert.match(summary.verificationNote, /does not guarantee that a requirement is completely satisfied/i);
});
