import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CiEvidenceWriter,
  createInMemoryKvsBackend,
  CriterionRepository,
  SpecSyncPolicyError,
  SpecSyncValidationError,
  VerificationQueryService,
} from '../src/storage/specSyncStore';
import { extractAcceptanceCriteria } from '../src/jira/acceptanceCriteria';
import { JiraIssueAccessError, JiraIssueClient } from '../src/jira/jiraClient';
import { createMcpHandlers } from '../src/mcp/tools';

function createMockJiraClient(
  issues: Record<string, { summary: string; description: unknown } | { errorStatus: number }>
): JiraIssueClient {
  return {
    async getIssue(issueKey: string) {
      const entry = issues[issueKey];
      if (!entry) {
        throw new JiraIssueAccessError(
          `Jira issue ${issueKey} was not found or is not visible to the current user.`,
          404
        );
      }
      if ('errorStatus' in entry) {
        throw new JiraIssueAccessError(
          `Current user does not have permission to read Jira issue ${issueKey}.`,
          entry.errorStatus
        );
      }
      return {
        issueKey,
        summary: entry.summary,
        description: entry.description,
      };
    },
  };
}

const SAMPLE_ADF_DESCRIPTION = {
  type: 'doc',
  version: 1,
  content: [
    {
      type: 'paragraph',
      content: [{ type: 'text', text: 'Implement secure webhook signature validation.' }],
    },
    {
      type: 'heading',
      attrs: { level: 2 },
      content: [{ type: 'text', text: 'Acceptance Criteria' }],
    },
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: '[AC-1] Reject requests with missing or invalid HMAC signature.' }],
            },
          ],
        },
        {
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'AC-2: Record CI_VERIFIED only after signature check passes.' }],
            },
          ],
        },
        {
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'Return HTTP 401 without exposing shared secrets.' }],
            },
          ],
        },
      ],
    },
    {
      type: 'heading',
      attrs: { level: 2 },
      content: [{ type: 'text', text: 'Implementation Notes' }],
    },
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'Use crypto.timingSafeEqual — not an AC.' }],
            },
          ],
        },
      ],
    },
  ],
};

test('extractAcceptanceCriteria parses ADF Acceptance Criteria section without capturing unrelated lists', () => {
  const extracted = extractAcceptanceCriteria(SAMPLE_ADF_DESCRIPTION);
  assert.deepEqual(extracted, [
    {
      criterionId: 'AC-1',
      description: 'Reject requests with missing or invalid HMAC signature.',
    },
    {
      criterionId: 'AC-2',
      description: 'Record CI_VERIFIED only after signature check passes.',
    },
    {
      criterionId: 'AC-3',
      description: 'Return HTTP 401 without exposing shared secrets.',
    },
  ]);
});

test('get_issue_spec_contract retrieves valid Jira specification, syncs criteria, and returns status/evidence', async () => {
  const kvsBackend = createInMemoryKvsBackend();
  const jiraClient = createMockJiraClient({
    'SPEC-101': {
      summary: 'Verify CI webhook HMAC signatures',
      description: SAMPLE_ADF_DESCRIPTION,
    },
  });

  const { getIssueSpecContract } = createMcpHandlers({ kvsBackend, jiraClient });
  const contract = await getIssueSpecContract({ issueKey: 'spec-101' });

  assert.equal(contract.issueKey, 'SPEC-101');
  assert.equal(contract.issueSummary, 'Verify CI webhook HMAC signatures');
  assert.equal(contract.hasAcceptanceCriteria, true);
  assert.deepEqual(contract.criterionIds, ['AC-1', 'AC-2', 'AC-3']);
  assert.equal(contract.counts.total, 3);
  assert.equal(contract.counts.NOT_VERIFIED, 3);
  assert.equal(contract.acceptanceCriteria[0]?.verificationStatus, 'NOT_VERIFIED');
  assert.match(contract.verificationNote, /does not guarantee that a requirement is completely satisfied/i);
});

test('get_issue_spec_contract rejects invalid Jira issue keys and reports inaccessible issues clearly', async () => {
  const kvsBackend = createInMemoryKvsBackend();
  const jiraClient = createMockJiraClient({
    'SPEC-403': { errorStatus: 403 },
  });
  const { getIssueSpecContract } = createMcpHandlers({ kvsBackend, jiraClient });

  await assert.rejects(
    () => getIssueSpecContract({ issueKey: 'not-a-key' }),
    SpecSyncValidationError
  );

  await assert.rejects(
    () => getIssueSpecContract({ issueKey: 'SPEC-404' }),
    JiraIssueAccessError
  );

  await assert.rejects(
    () => getIssueSpecContract({ issueKey: 'SPEC-403' }),
    JiraIssueAccessError
  );
});

test('get_issue_spec_contract handles missing description and issues with no acceptance criteria without fabrication', async () => {
  const kvsBackend = createInMemoryKvsBackend();
  const jiraClient = createMockJiraClient({
    'SPEC-11': {
      summary: 'Issue without description',
      description: null,
    },
    'SPEC-12': {
      summary: 'Issue with prose description only',
      description: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'General background notes only.' }],
          },
        ],
      },
    },
  });

  const { getIssueSpecContract } = createMcpHandlers({ kvsBackend, jiraClient });

  const res1 = await getIssueSpecContract({ issueKey: 'SPEC-11' });
  assert.equal(res1.hasAcceptanceCriteria, false);
  assert.deepEqual(res1.criterionIds, []);
  assert.deepEqual(res1.acceptanceCriteria, []);
  assert.equal(res1.counts.total, 0);

  const res2 = await getIssueSpecContract({ issueKey: 'SPEC-12' });
  assert.equal(res2.hasAcceptanceCriteria, false);
  assert.deepEqual(res2.criterionIds, []);
  assert.deepEqual(res2.acceptanceCriteria, []);
});

test('submit_ac_verification records AI_REPORTED evidence and preserves history across submissions', async () => {
  const kvsBackend = createInMemoryKvsBackend();
  const jiraClient = createMockJiraClient({
    'SPEC-200': {
      summary: 'MCP submission flow',
      description: SAMPLE_ADF_DESCRIPTION,
    },
  });
  const queryService = new VerificationQueryService(kvsBackend);
  const { getIssueSpecContract, submitAcVerification } = createMcpHandlers({
    kvsBackend,
    jiraClient,
  });

  await getIssueSpecContract({ issueKey: 'SPEC-200' });

  const first = await submitAcVerification({
    payload: {
      inputs: {
        issueKey: 'SPEC-200',
        acId: 'ac-1',
        summary: 'Implemented HMAC verification check and ran local unit test.',
        changedFiles: 'src/webhook/verify.ts, tests/verify.test.ts',
        testReference: 'tests/verify.test.ts',
        commitSha: '111aaaa',
      },
    },
  });

  assert.equal(first.accepted, true);
  assert.equal(first.acId, 'AC-1');
  assert.equal(first.recordedStatus, 'AI_REPORTED');
  assert.equal(first.effectiveStatus, 'AI_REPORTED');
  assert.deepEqual(first.aiEvidence.changedFiles, [
    'src/webhook/verify.ts',
    'tests/verify.test.ts',
  ]);
  assert.equal(first.aiEvidence.testReference, 'tests/verify.test.ts');
  assert.equal(first.aiEvidence.commitSha, '111aaaa');

  const second = await submitAcVerification({
    issueKey: 'SPEC-200',
    acId: 'AC-1',
    summary: 'Added edge-case test for empty header.',
    changedFiles: '["tests/verify.test.ts"]',
    commitSha: '222bbbb',
  });

  assert.equal(second.recordedStatus, 'AI_REPORTED');
  assert.notEqual(second.aiEvidence.eventId, first.aiEvidence.eventId);

  const aiEvents = await queryService.listAiEvidenceEvents('SPEC-200', 'AC-1');
  assert.equal(aiEvents.length, 2);
});

test('submit_ac_verification rejects invalid criterion IDs, nonexistent criteria, and missing required fields', async () => {
  const kvsBackend = createInMemoryKvsBackend();
  const jiraClient = createMockJiraClient({
    'SPEC-201': {
      summary: 'Validation test issue',
      description: SAMPLE_ADF_DESCRIPTION,
    },
  });
  const { getIssueSpecContract, submitAcVerification } = createMcpHandlers({
    kvsBackend,
    jiraClient,
  });

  await getIssueSpecContract({ issueKey: 'SPEC-201' });

  // Invalid criterion ID syntax
  await assert.rejects(
    () =>
      submitAcVerification({
        issueKey: 'SPEC-201',
        acId: 'AC/1',
        summary: 'Test',
        changedFiles: 'src/a.ts',
      }),
    SpecSyncValidationError
  );

  // Non-existent criterion ID on issue
  await assert.rejects(
    () =>
      submitAcVerification({
        issueKey: 'SPEC-201',
        acId: 'AC-99',
        summary: 'Test',
        changedFiles: 'src/a.ts',
      }),
    SpecSyncValidationError
  );

  // Missing required fields (summary, changedFiles, issueKey, acId)
  await assert.rejects(
    () =>
      submitAcVerification({
        issueKey: 'SPEC-201',
        acId: 'AC-1',
        changedFiles: 'src/a.ts',
      }),
    SpecSyncValidationError
  );

  await assert.rejects(
    () =>
      submitAcVerification({
        issueKey: 'SPEC-201',
        acId: 'AC-1',
        summary: 'Implemented check',
        changedFiles: '   ',
      }),
    SpecSyncValidationError
  );

  await assert.rejects(
    () =>
      submitAcVerification({
        acId: 'AC-1',
        summary: 'Implemented check',
        changedFiles: 'src/a.ts',
      }),
    SpecSyncValidationError
  );
});

test('submit_ac_verification strictly rejects attempts to submit CI_VERIFIED or CI_FAILED', async () => {
  const kvsBackend = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(kvsBackend);
  const queryService = new VerificationQueryService(kvsBackend);
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-300',
    criterionId: 'AC-1',
    description: 'Only CI may verify criteria',
  });

  const { submitAcVerification } = createMcpHandlers({ kvsBackend });

  await assert.rejects(
    () =>
      submitAcVerification({
        issueKey: 'SPEC-300',
        acId: 'AC-1',
        summary: 'Spoof attempt',
        changedFiles: 'src/a.ts',
        status: 'CI_VERIFIED',
      }),
    SpecSyncPolicyError
  );

  await assert.rejects(
    () =>
      submitAcVerification({
        issueKey: 'SPEC-300',
        acId: 'AC-1',
        summary: 'Spoof attempt',
        changedFiles: 'src/a.ts',
        status: 'CI_FAILED',
      }),
    SpecSyncPolicyError
  );

  await assert.rejects(
    () =>
      submitAcVerification({
        payload: {
          inputs: {
            issueKey: 'SPEC-300',
            acId: 'AC-1',
            summary: 'Nested spoof attempt',
            changedFiles: 'src/a.ts',
            claimedStatus: 'CI_VERIFIED',
          },
        },
      }),
    SpecSyncPolicyError
  );

  const summary = await queryService.getIssueVerificationSummary('SPEC-300');
  assert.equal(summary.counts.NOT_VERIFIED, 1);
  assert.equal(summary.counts.CI_VERIFIED, 0);
  assert.equal(summary.counts.CI_FAILED, 0);
});

test('AI submission via MCP never overwrites existing CI evidence or CI event history', async () => {
  const kvsBackend = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(kvsBackend);
  const ciWriter = new CiEvidenceWriter(kvsBackend);
  const queryService = new VerificationQueryService(kvsBackend);

  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-400',
    criterionId: 'AC-1',
    description: 'Existing CI evidence stays intact across AI reports',
  });

  const ciRecord = await ciWriter.recordCiVerification({
    issueKey: 'SPEC-400',
    criterionId: 'AC-1',
    status: 'CI_VERIFIED',
    summary: 'GitHub Actions: 15/15 passed',
    testSuite: 'unit',
    passedTests: 15,
    failedTests: 0,
    commitSha: 'aaaa111',
    ciRunUrl: 'https://github.com/org/specsync/actions/runs/500',
    timestamp: '2026-12-14T11:00:00.000Z',
  });

  const { submitAcVerification } = createMcpHandlers({ kvsBackend });

  const aiResponse = await submitAcVerification({
    issueKey: 'SPEC-400',
    acId: 'AC-1',
    summary: 'Follow-up refactor self-checked locally',
    changedFiles: 'src/refactor.ts',
    commitSha: 'bbbb222',
  });

  assert.equal(aiResponse.recordedStatus, 'AI_REPORTED');
  assert.equal(aiResponse.ciEvidencePreserved, true);
  // Newer AI commit SHA causes effective status to drop from stale CI_VERIFIED to AI_REPORTED,
  // while preserving the historical CI evidence on commit aaaa111 untouched.
  assert.equal(aiResponse.effectiveStatus, 'AI_REPORTED');

  const ciEvents = await queryService.listCiEvidenceEvents('SPEC-400', 'AC-1');
  assert.equal(ciEvents.length, 1);
  assert.equal(ciEvents[0]?.eventId, ciRecord.eventId);
  assert.equal(ciEvents[0]?.status, 'CI_VERIFIED');
  assert.equal(ciEvents[0]?.commitSha, 'aaaa111');

  const summary = await queryService.getIssueVerificationSummary('SPEC-400');
  const ac1 = summary.criteria[0];
  assert.equal(ac1?.latestCiEvidence?.eventId, ciRecord.eventId);
  assert.equal(ac1?.latestAiEvidence?.summary, 'Follow-up refactor self-checked locally');
});
