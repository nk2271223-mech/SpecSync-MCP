import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AiEvidenceWriter,
  CiEvidenceWriter,
  createInMemoryKvsBackend,
  CriterionRepository,
  VerificationQueryService,
} from '../src/storage/specSyncStore';
import { createHmacSignatureVerifier } from '../src/ci/hmacAuth';
import { createCiWebtriggerHandler } from '../src/ci/ciWebtrigger';
import { createIssueSummaryResolverHandler } from '../src/resolver/issueSummaryResolver';
import {
  buildIssuePanelViewModel,
  CI_DISCLAIMER_TEXT,
} from '../src/frontend/viewModel';
import { JiraIssueAccessError } from '../src/jira/jiraClient';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const dynamicImport = new Function('specifier', 'return import(specifier);') as (
  specifier: string
) => Promise<unknown>;

async function loadCiReportModule() {
  const scriptUrl = pathToFileURL(
    path.join(REPO_ROOT, '.github', 'scripts', 'specsync-ci-report.mjs')
  ).href;
  return (await dynamicImport(scriptUrl)) as {
    resolveIssueKey: (candidates: Array<string | undefined>) => string | undefined;
    summarizeWebtriggerErrorBody: (responseText: string) => string;
    deliverSignedCiReport: (options: {
      webhookUrl: string;
      webhookSecret: string;
      payload: Record<string, unknown>;
      fetchImpl: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
        ok: boolean;
        status: number;
        text: () => Promise<string>;
      }>;
    }) => Promise<{ status: number; body: string }>;
    runSpecSyncCi: (options?: Record<string, unknown>) => Promise<{
      issueKey: string;
      deliveryResults: Array<{ acId: string; conclusion: string; status: number }>;
    }>;
  };
}

test('IssueSummaryResolver enriches KVS summary with Jira issue summary and handles Jira errors gracefully', async () => {
  const kvsBackend = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(kvsBackend);
  const aiWriter = new AiEvidenceWriter(kvsBackend);
  const ciWriter = new CiEvidenceWriter(kvsBackend);

  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-700',
    criterionId: 'AC-1',
    description: 'Discount calculation rounds to two decimals',
  });
  await aiWriter.recordAiEvidence({
    issueKey: 'SPEC-700',
    criterionId: 'AC-1',
    summary: 'Implemented roundCurrency helper',
    changedFiles: ['demo-app/src/orderDiscount.mjs'],
    testReference: 'demo-app/test/orderDiscount.test.mjs#AC-1',
    commitSha: 'abc1234',
    timestamp: '2026-12-14T12:00:00.000Z',
  });
  await ciWriter.recordCiVerification({
    issueKey: 'SPEC-700',
    criterionId: 'AC-1',
    status: 'CI_VERIFIED',
    summary: 'SpecSync CI Verification: success (demo-app/test/orderDiscount.test.mjs#AC-1)',
    workflowName: 'SpecSync CI Verification',
    testReference: 'demo-app/test/orderDiscount.test.mjs#AC-1',
    commitSha: 'abc1234',
    ciRunUrl: 'https://github.com/specsync-org/specsync-mcp/actions/runs/777',
    timestamp: '2026-12-14T12:02:00.000Z',
  });

  const resolver = createIssueSummaryResolverHandler({
    kvsBackend,
    jiraClient: {
      async getIssue(issueKey: string) {
        return {
          issueKey,
          summary: 'Checkout promo discount and rounding',
          description: null,
        };
      },
    },
  });

  const result = await resolver({
    payload: {},
    context: { extension: { issue: { key: 'SPEC-700' } } },
  });

  assert.equal(result.issueKey, 'SPEC-700');
  assert.equal(result.issueSummary, 'Checkout promo discount and rounding');
  assert.equal(result.counts.CI_VERIFIED, 1);

  // If Jira API fails, resolver still returns KVS verification data cleanly.
  const degradedResolver = createIssueSummaryResolverHandler({
    kvsBackend,
    jiraClient: {
      async getIssue() {
        throw new JiraIssueAccessError('Forbidden', 403);
      },
    },
  });
  const degraded = await degradedResolver({
    payload: {},
    context: { extension: { issue: { key: 'SPEC-700' } } },
  });
  assert.equal(degraded.issueKey, 'SPEC-700');
  assert.equal(degraded.issueSummary, undefined);
  assert.equal(degraded.counts.CI_VERIFIED, 1);
});

test('buildIssuePanelViewModel separates AI vs CI evidence and handles missing evidence and empty states', async () => {
  const kvsBackend = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(kvsBackend);
  const aiWriter = new AiEvidenceWriter(kvsBackend);
  const ciWriter = new CiEvidenceWriter(kvsBackend);
  const queryService = new VerificationQueryService(kvsBackend);

  // Empty state
  const emptySummary = await queryService.getIssueVerificationSummary('SPEC-701');
  const emptyVm = buildIssuePanelViewModel(emptySummary);
  assert.equal(emptyVm.isEmpty, true);
  assert.equal(emptyVm.criteria.length, 0);
  assert.equal(emptyVm.disclaimer, CI_DISCLAIMER_TEXT);

  // Mixed evidence state (AC-1 has both AI and CI; AC-2 has neither)
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-702',
    criterionId: 'AC-1',
    description: 'Valid promo code applies discount',
  });
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-702',
    criterionId: 'AC-2',
    description: 'Expired promo code is rejected',
  });

  await aiWriter.recordAiEvidence({
    issueKey: 'SPEC-702',
    criterionId: 'AC-1',
    summary: 'AI added discount logic',
    changedFiles: ['demo-app/src/orderDiscount.mjs', 'demo-app/test/orderDiscount.test.mjs'],
    testReference: 'demo-app/test/orderDiscount.test.mjs#AC-1',
    commitSha: '1234567890abcdef',
    timestamp: '2026-12-14T12:10:00.000Z',
  });

  await ciWriter.recordCiVerification({
    issueKey: 'SPEC-702',
    criterionId: 'AC-1',
    status: 'CI_VERIFIED',
    summary: 'SpecSync CI Verification: success (demo-app/test/orderDiscount.test.mjs#AC-1)',
    workflowName: 'SpecSync CI Verification',
    testReference: 'demo-app/test/orderDiscount.test.mjs#AC-1',
    commitSha: '1234567890abcdef',
    ciRunUrl: 'https://github.com/specsync-org/specsync-mcp/actions/runs/888',
    timestamp: '2026-12-14T12:12:00.000Z',
  });

  const populatedSummary = {
    ...(await queryService.getIssueVerificationSummary('SPEC-702')),
    issueSummary: 'Promo discount calculation',
  };
  const vm = buildIssuePanelViewModel(populatedSummary);

  assert.equal(vm.isEmpty, false);
  assert.equal(vm.issueSummary, 'Promo discount calculation');
  assert.equal(vm.disclaimer, CI_DISCLAIMER_TEXT);

  const ac1 = vm.criteria.find((c) => c.criterionId === 'AC-1');
  assert.equal(ac1?.status, 'CI_VERIFIED');
  assert.equal(ac1?.ai.present, true);
  assert.equal(
    ac1?.ai.changedFilesText,
    'demo-app/src/orderDiscount.mjs, demo-app/test/orderDiscount.test.mjs'
  );
  assert.equal(ac1?.ai.testReferenceText, 'demo-app/test/orderDiscount.test.mjs#AC-1');
  assert.equal(ac1?.ci.present, true);
  assert.equal(ac1?.ci.workflowNameText, 'SpecSync CI Verification');
  assert.equal(
    ac1?.ci.runUrl,
    'https://github.com/specsync-org/specsync-mcp/actions/runs/888'
  );
  assert.equal(ac1?.ci.commitShaText, '1234567890');
  assert.equal(ac1?.ci.timestampText, '2026-12-14T12:12:00.000Z');

  const ac2 = vm.criteria.find((c) => c.criterionId === 'AC-2');
  assert.equal(ac2?.status, 'NOT_VERIFIED');
  assert.equal(ac2?.ai.present, false);
  assert.equal(ac2?.ci.present, false);
  assert.equal(ac2?.ci.runUrl, undefined);
});

test('CI workflow script runs demo-app tests, signs requests, and submits all 3 criteria to Webtrigger', async () => {
  const { resolveIssueKey, runSpecSyncCi } = await loadCiReportModule();

  assert.equal(resolveIssueKey(['', 'feat/SPEC-800-checkout']), 'SPEC-800');
  assert.equal(resolveIssueKey(['no issue key here']), undefined);

  const secret = 'ephemeral-ci-test-secret';
  const kvsBackend = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(kvsBackend);
  const queryService = new VerificationQueryService(kvsBackend);

  for (const acId of ['AC-1', 'AC-2', 'AC-3']) {
    await criterionRepo.upsertCriterion({
      issueKey: 'SPEC-800',
      criterionId: acId,
      description: `Demo requirement ${acId}`,
    });
  }

  const webtriggerHandler = createCiWebtriggerHandler({
    kvsBackend,
    signatureVerifier: createHmacSignatureVerifier({
      secretProvider: () => secret,
    }),
  });

  const mockFetch = async (_url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
    const headerArrays: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(init.headers)) {
      headerArrays[k] = [v];
    }
    const res = await webtriggerHandler({
      method: init.method as 'POST',
      body: init.body,
      path: '/ci-verification',
      headers: headerArrays,
      queryParameters: {},
    });
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      text: async () => res.body ?? '',
    };
  };

  const result = await runSpecSyncCi({
    cwd: REPO_ROOT,
    env: {
      SPECSYNC_CI_WEBHOOK_URL: 'https://example.invalid/webtrigger',
      SPECSYNC_CI_WEBHOOK_SECRET: secret,
      SPECSYNC_ISSUE_KEY: 'SPEC-800',
      GITHUB_REPOSITORY: 'specsync-org/specsync-demo',
      GITHUB_WORKFLOW: 'SpecSync CI Verification',
      GITHUB_RUN_ID: '424242',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_SHA: 'deadbeef1234',
      GITHUB_SERVER_URL: 'https://github.com',
      TESTS_STEP_OUTCOME: 'success',
    },
    fetchImpl: mockFetch,
  });

  assert.equal(result.issueKey, 'SPEC-800');
  assert.equal(result.deliveryResults.length, 3);
  assert.ok(result.deliveryResults.every((r) => r.conclusion === 'success' && r.status === 200));

  const summary = await queryService.getIssueVerificationSummary('SPEC-800');
  assert.equal(summary.counts.CI_VERIFIED, 3);
  assert.equal(summary.counts.CI_FAILED, 0);
});

test('CI workflow script reports CI_FAILED and exits with error when tests fail', async () => {
  const { runSpecSyncCi } = await loadCiReportModule();

  const secret = 'ephemeral-ci-test-secret';
  const kvsBackend = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(kvsBackend);
  const queryService = new VerificationQueryService(kvsBackend);

  for (const acId of ['AC-1', 'AC-2', 'AC-3']) {
    await criterionRepo.upsertCriterion({
      issueKey: 'SPEC-801',
      criterionId: acId,
      description: `Demo requirement ${acId}`,
    });
  }

  const webtriggerHandler = createCiWebtriggerHandler({
    kvsBackend,
    signatureVerifier: createHmacSignatureVerifier({
      secretProvider: () => secret,
    }),
  });

  const mockFetch = async (_url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
    const headerArrays: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(init.headers)) {
      headerArrays[k] = [v];
    }
    const res = await webtriggerHandler({
      method: init.method as 'POST',
      body: init.body,
      path: '/ci-verification',
      headers: headerArrays,
      queryParameters: {},
    });
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      text: async () => res.body ?? '',
    };
  };

  await assert.rejects(
    () =>
      runSpecSyncCi({
        cwd: REPO_ROOT,
        env: {
          SPECSYNC_CI_WEBHOOK_URL: 'https://example.invalid/webtrigger',
          SPECSYNC_CI_WEBHOOK_SECRET: secret,
          SPECSYNC_ISSUE_KEY: 'SPEC-801',
          GITHUB_REPOSITORY: 'specsync-org/specsync-demo',
          GITHUB_WORKFLOW: 'SpecSync CI Verification',
          GITHUB_RUN_ID: '424243',
          GITHUB_RUN_ATTEMPT: '1',
          GITHUB_SHA: 'cafebabe1234',
          GITHUB_SERVER_URL: 'https://github.com',
          TESTS_STEP_OUTCOME: 'failure',
        },
        testRunner: () => ({ passed: false, exitCode: 1, stdout: '', stderr: 'failed' }),
        fetchImpl: mockFetch,
      }),
    /CI_FAILED status was reported/
  );

  const summary = await queryService.getIssueVerificationSummary('SPEC-801');
  assert.equal(summary.counts.CI_FAILED, 3);
  assert.equal(summary.counts.CI_VERIFIED, 0);
});

test('CI workflow script sanitizes and truncates non-2xx Webtrigger error bodies', async () => {
  const { deliverSignedCiReport, summarizeWebtriggerErrorBody } = await loadCiReportModule();

  assert.equal(
    summarizeWebtriggerErrorBody(
      JSON.stringify({ error: 'INVALID_SIGNATURE', message: 'Invalid webhook signature.' })
    ),
    'INVALID_SIGNATURE: Invalid webhook signature.'
  );

  const hugeHtmlError = `<html><body><h1>502 Bad Gateway</h1><p>${'x'.repeat(500)}</p></body></html>`;
  const summarized = summarizeWebtriggerErrorBody(hugeHtmlError);
  assert.ok(summarized.length <= 163);
  assert.ok(!summarized.includes('<html>'));

  await assert.rejects(
    () =>
      deliverSignedCiReport({
        webhookUrl: 'https://example.invalid/webtrigger',
        webhookSecret: 'ephemeral-ci-test-secret',
        payload: { issueKey: 'SPEC-802', acId: 'AC-1' },
        fetchImpl: async () => ({
          ok: false,
          status: 502,
          text: async () => hugeHtmlError,
        }),
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /HTTP 502/);
      assert.ok(err.message.length < 300);
      assert.ok(!err.message.includes('<html>'));
      return true;
    }
  );
});
