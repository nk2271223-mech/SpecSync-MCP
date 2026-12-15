import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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
    runCriterionTest: (options: {
      testFile: unknown;
      testNamePattern: unknown;
      cwd?: string;
    }) => {
      passed: boolean;
      exitCode: number;
      matchedTests: number;
      stdout: string;
      stderr: string;
    };
    validateCriteriaMappings: (criteria: unknown, cwd?: string) => unknown[];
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

async function createCiTestHarness(issueKey: string) {
  const secret = 'ephemeral-ci-test-secret';
  const kvsBackend = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(kvsBackend);
  const queryService = new VerificationQueryService(kvsBackend);

  for (const acId of ['AC-1', 'AC-2', 'AC-3']) {
    await criterionRepo.upsertCriterion({
      issueKey,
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

  const mockFetch = async (
    _url: string,
    init: { method: string; headers: Record<string, string>; body: string }
  ) => {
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

  return {
    secret,
    queryService,
    mockFetch,
    baseEnv: {
      SPECSYNC_CI_WEBHOOK_URL: 'https://example.invalid/webtrigger',
      SPECSYNC_CI_WEBHOOK_SECRET: secret,
      SPECSYNC_ISSUE_KEY: issueKey,
      GITHUB_REPOSITORY: 'specsync-org/specsync-demo',
      GITHUB_WORKFLOW: 'SpecSync CI Verification',
      GITHUB_RUN_ID: '424244',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567',
      GITHUB_SERVER_URL: 'https://github.com',
    },
  };
}

test('CI workflow script isolates per-criterion results when one criterion fails and others pass', async () => {
  const { runSpecSyncCi } = await loadCiReportModule();
  const harness = await createCiTestHarness('SPEC-803');

  await assert.rejects(
    () =>
      runSpecSyncCi({
        cwd: REPO_ROOT,
        env: {
          ...harness.baseEnv,
          TESTS_STEP_OUTCOME: 'failure',
        },
        testRunner: ({ testNamePattern }: { testNamePattern?: string }) => {
          const isAc3 = testNamePattern?.includes('AC-3') ?? false;
          return {
            passed: !isAc3,
            exitCode: isAc3 ? 1 : 0,
            stdout: '',
            stderr: isAc3 ? 'AC-3 failed' : '',
          };
        },
        fetchImpl: harness.mockFetch,
      }),
    /CI_FAILED status was reported/
  );

  const summary = await harness.queryService.getIssueVerificationSummary('SPEC-803');
  assert.equal(summary.counts.CI_VERIFIED, 2);
  assert.equal(summary.counts.CI_FAILED, 1);

  const byId = new Map(summary.criteria.map((c) => [c.criterion.criterionId, c.status]));
  assert.equal(byId.get('AC-1'), 'CI_VERIFIED');
  assert.equal(byId.get('AC-2'), 'CI_VERIFIED');
  assert.equal(byId.get('AC-3'), 'CI_FAILED');
});

test('CI workflow script isolates per-criterion results when multiple criteria fail', async () => {
  const { runSpecSyncCi } = await loadCiReportModule();
  const harness = await createCiTestHarness('SPEC-804');

  await assert.rejects(
    () =>
      runSpecSyncCi({
        cwd: REPO_ROOT,
        env: {
          ...harness.baseEnv,
          GITHUB_RUN_ID: '424245',
          TESTS_STEP_OUTCOME: 'failure',
        },
        testRunner: ({ testNamePattern }: { testNamePattern?: string }) => {
          const isAc1 = testNamePattern?.includes('AC-1') ?? false;
          return {
            passed: isAc1,
            exitCode: isAc1 ? 0 : 1,
            stdout: '',
            stderr: isAc1 ? '' : 'failed',
          };
        },
        fetchImpl: harness.mockFetch,
      }),
    /CI_FAILED status was reported/
  );

  const summary = await harness.queryService.getIssueVerificationSummary('SPEC-804');
  assert.equal(summary.counts.CI_VERIFIED, 1);
  assert.equal(summary.counts.CI_FAILED, 2);

  const byId = new Map(summary.criteria.map((c) => [c.criterion.criterionId, c.status]));
  assert.equal(byId.get('AC-1'), 'CI_VERIFIED');
  assert.equal(byId.get('AC-2'), 'CI_FAILED');
  assert.equal(byId.get('AC-3'), 'CI_FAILED');
});

test('CI workflow script marks all criteria CI_FAILED on cancelled or skipped infrastructure runs', async () => {
  const { runSpecSyncCi } = await loadCiReportModule();

  for (const [index, outcome] of (['cancelled', 'skipped'] as const).entries()) {
    const issueKey = `SPEC-80${5 + index}`;
    const harness = await createCiTestHarness(issueKey);
    let runnerCalled = false;

    await assert.rejects(
      () =>
        runSpecSyncCi({
          cwd: REPO_ROOT,
          env: {
            ...harness.baseEnv,
            GITHUB_RUN_ID: String(424246 + index),
            TESTS_STEP_OUTCOME: outcome,
          },
          testRunner: () => {
            runnerCalled = true;
            return { passed: true, exitCode: 0, stdout: '', stderr: '' };
          },
          fetchImpl: harness.mockFetch,
        }),
      /CI_FAILED status was reported/
    );

    assert.equal(runnerCalled, false);
    const summary = await harness.queryService.getIssueVerificationSummary(issueKey);
    assert.equal(summary.counts.CI_VERIFIED, 0);
    assert.equal(summary.counts.CI_FAILED, 3);
    if (outcome === 'cancelled') {
      assert.ok(summary.criteria.every((c) => c.latestCiEvidence?.summary.includes('cancelled')));
    }
  }
});

test('runCriterionTest passes only when actual matching tests pass and fails on zero-match, skipped, or failing subprocess tests', async () => {
  const { runCriterionTest } = await loadCiReportModule();

  // 1. Valid pattern matching actual passing tests in demo-app
  const passResult = runCriterionTest({
    testFile: 'demo-app/test/orderDiscount.test.mjs',
    testNamePattern: '\\[AC-1\\]',
    cwd: REPO_ROOT,
  });
  assert.equal(passResult.passed, true);
  assert.equal(passResult.exitCode, 0);
  assert.equal(passResult.matchedTests, 2);

  // 2. Pattern matching zero tests must fail even though Node exits 0
  const zeroMatchResult = runCriterionTest({
    testFile: 'demo-app/test/orderDiscount.test.mjs',
    testNamePattern: '\\[AC-999\\]',
    cwd: REPO_ROOT,
  });
  assert.equal(zeroMatchResult.passed, false);
  assert.equal(zeroMatchResult.matchedTests, 0);

  // 3. Pattern matching the test filename wrapper itself with zero matching inner tests must fail
  const wrapperMatchResult = runCriterionTest({
    testFile: 'demo-app/test/orderDiscount.test.mjs',
    testNamePattern: 'orderDiscount\\.test\\.mjs',
    cwd: REPO_ROOT,
  });
  assert.equal(wrapperMatchResult.passed, false);
  assert.equal(wrapperMatchResult.matchedTests, 0);

  // 4. Missing, empty, invalid regex, or missing file must fail closed
  assert.equal(
    runCriterionTest({ testFile: 'demo-app/test/orderDiscount.test.mjs', testNamePattern: undefined, cwd: REPO_ROOT }).passed,
    false
  );
  assert.equal(
    runCriterionTest({ testFile: 'demo-app/test/orderDiscount.test.mjs', testNamePattern: '   ', cwd: REPO_ROOT }).passed,
    false
  );
  assert.equal(
    runCriterionTest({ testFile: 'demo-app/test/orderDiscount.test.mjs', testNamePattern: '[unclosed', cwd: REPO_ROOT }).passed,
    false
  );
  assert.equal(
    runCriterionTest({ testFile: 'demo-app/test/nonexistent.test.mjs', testNamePattern: '\\[AC-1\\]', cwd: REPO_ROOT }).passed,
    false
  );

  // 5. Real subprocess failure, skipped-only, and empty-file cases
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'specsync-subproc-'));
  try {
    const mixedFile = path.join(tmpDir, 'mixed.test.mjs');
    const emptyFile = path.join(tmpDir, 'empty.test.mjs');
    const skipFile = path.join(tmpDir, 'skip.test.mjs');

    fs.writeFileSync(
      mixedFile,
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('[AC-1] passes', () => { assert.equal(1, 1); });",
        "test('[AC-2] fails', () => { assert.equal(1, 2); });",
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(emptyFile, 'export const noop = true;\n', 'utf8');
    fs.writeFileSync(
      skipFile,
      "import test from 'node:test';\ntest('[AC-1] skipped only', { skip: true }, () => {});\n",
      'utf8'
    );

    const mixedPass = runCriterionTest({ testFile: mixedFile, testNamePattern: '\\[AC-1\\]', cwd: tmpDir });
    assert.equal(mixedPass.passed, true);
    assert.equal(mixedPass.matchedTests, 1);

    const mixedFail = runCriterionTest({ testFile: mixedFile, testNamePattern: '\\[AC-2\\]', cwd: tmpDir });
    assert.equal(mixedFail.passed, false);

    const emptyRes = runCriterionTest({ testFile: emptyFile, testNamePattern: '\\[AC-1\\]', cwd: tmpDir });
    assert.equal(emptyRes.passed, false);

    const skipRes = runCriterionTest({ testFile: skipFile, testNamePattern: '\\[AC-1\\]', cwd: tmpDir });
    assert.equal(skipRes.passed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runSpecSyncCi rejects invalid criterion mappings before running tests or calling Webtrigger', async () => {
  const { runSpecSyncCi } = await loadCiReportModule();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'specsync-cfg-'));

  try {
    const validTestFile = path.join(tmpDir, 'valid.test.mjs');
    fs.writeFileSync(validTestFile, "import test from 'node:test'; test('[AC-1] ok', () => {});\n", 'utf8');

    const invalidCases = [
      {
        label: 'missing testNamePattern',
        criteria: [{ acId: 'AC-1', testFile: validTestFile, testReference: 'ref#AC-1' }],
        expectedError: /missing non-empty "testNamePattern"/,
      },
      {
        label: 'empty testNamePattern',
        criteria: [{ acId: 'AC-1', testFile: validTestFile, testNamePattern: '   ', testReference: 'ref#AC-1' }],
        expectedError: /missing non-empty "testNamePattern"/,
      },
      {
        label: 'invalid regex',
        criteria: [{ acId: 'AC-1', testFile: validTestFile, testNamePattern: '[bad-regex', testReference: 'ref#AC-1' }],
        expectedError: /not a valid regular expression/,
      },
      {
        label: 'missing testFile',
        criteria: [{ acId: 'AC-1', testFile: path.join(tmpDir, 'missing.test.mjs'), testNamePattern: '\\[AC-1\\]', testReference: 'ref#AC-1' }],
        expectedError: /does not exist/,
      },
      {
        label: 'directory instead of file',
        criteria: [{ acId: 'AC-1', testFile: tmpDir, testNamePattern: '\\[AC-1\\]', testReference: 'ref#AC-1' }],
        expectedError: /is not a file/,
      },
      {
        label: 'missing acId',
        criteria: [{ acId: ' ', testFile: validTestFile, testNamePattern: '\\[AC-1\\]', testReference: 'ref#AC-1' }],
        expectedError: /missing non-empty "acId"/,
      },
      {
        label: 'missing testReference',
        criteria: [{ acId: 'AC-1', testFile: validTestFile, testNamePattern: '\\[AC-1\\]', testReference: '' }],
        expectedError: /missing non-empty "testReference"/,
      },
    ];

    for (const [idx, testCase] of invalidCases.entries()) {
      const cfgPath = path.join(tmpDir, `criteria-${idx}.json`);
      fs.writeFileSync(cfgPath, JSON.stringify({ criteria: testCase.criteria }), 'utf8');

      let fetchCalls = 0;
      let runnerCalls = 0;

      await assert.rejects(
        () =>
          runSpecSyncCi({
            cwd: tmpDir,
            criteriaConfigPath: cfgPath,
            env: {
              SPECSYNC_CI_WEBHOOK_URL: 'https://example.invalid/webtrigger',
              SPECSYNC_CI_WEBHOOK_SECRET: 'ephemeral-ci-test-secret',
              SPECSYNC_ISSUE_KEY: 'SPEC-810',
              GITHUB_REPOSITORY: 'specsync-org/specsync-demo',
              GITHUB_WORKFLOW: 'SpecSync CI Verification',
              GITHUB_RUN_ID: String(424300 + idx),
              GITHUB_RUN_ATTEMPT: '1',
              GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567',
            },
            testRunner: () => {
              runnerCalls += 1;
              return { passed: true, exitCode: 0, stdout: '', stderr: '' };
            },
            fetchImpl: async () => {
              fetchCalls += 1;
              return { ok: true, status: 200, text: async () => '{}' };
            },
          }),
        testCase.expectedError,
        `Failed case: ${testCase.label}`
      );

      assert.equal(runnerCalls, 0, `testRunner should not run for ${testCase.label}`);
      assert.equal(fetchCalls, 0, `Webtrigger should not be called for ${testCase.label}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runSpecSyncCi using real runCriterionTest subprocess isolates AC-3 failure and rejects zero-match pattern as CI_FAILED', async () => {
  const { runSpecSyncCi } = await loadCiReportModule();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'specsync-real-'));

  try {
    const testFile = path.join(tmpDir, 'isolated.test.mjs');
    fs.writeFileSync(
      testFile,
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('[AC-1] passes', () => { assert.equal(2 + 2, 4); });",
        "test('[AC-2] passes', () => { assert.equal('ok', 'ok'); });",
        "test('[AC-3] fails', () => { assert.equal(35.85, 35.86); });",
      ].join('\n'),
      'utf8'
    );

    // Part A: Real subprocess runner with AC-1 & AC-2 passing and AC-3 failing
    const harnessPartial = await createCiTestHarness('SPEC-807');
    const cfgPartial = path.join(tmpDir, 'criteria-partial.json');
    fs.writeFileSync(
      cfgPartial,
      JSON.stringify({
        criteria: [
          { acId: 'AC-1', testFile, testNamePattern: '\\[AC-1\\]', testReference: 'isolated.test.mjs#AC-1' },
          { acId: 'AC-2', testFile, testNamePattern: '\\[AC-2\\]', testReference: 'isolated.test.mjs#AC-2' },
          { acId: 'AC-3', testFile, testNamePattern: '\\[AC-3\\]', testReference: 'isolated.test.mjs#AC-3' },
        ],
      }),
      'utf8'
    );

    await assert.rejects(
      () =>
        runSpecSyncCi({
          cwd: tmpDir,
          criteriaConfigPath: cfgPartial,
          env: {
            ...harnessPartial.baseEnv,
            GITHUB_RUN_ID: '424248',
            TESTS_STEP_OUTCOME: 'failure',
          },
          fetchImpl: harnessPartial.mockFetch,
        }),
      /CI_FAILED status was reported/
    );

    const summaryPartial = await harnessPartial.queryService.getIssueVerificationSummary('SPEC-807');
    assert.equal(summaryPartial.counts.CI_VERIFIED, 2);
    assert.equal(summaryPartial.counts.CI_FAILED, 1);
    const partialMap = new Map(summaryPartial.criteria.map((c) => [c.criterion.criterionId, c.status]));
    assert.equal(partialMap.get('AC-1'), 'CI_VERIFIED');
    assert.equal(partialMap.get('AC-2'), 'CI_VERIFIED');
    assert.equal(partialMap.get('AC-3'), 'CI_FAILED');

    // Part B: Real subprocess runner where AC-3 pattern matches zero tests -> must report CI_FAILED
    const harnessZero = await createCiTestHarness('SPEC-808');
    const cfgZero = path.join(tmpDir, 'criteria-zero.json');
    fs.writeFileSync(
      cfgZero,
      JSON.stringify({
        criteria: [
          { acId: 'AC-1', testFile, testNamePattern: '\\[AC-1\\]', testReference: 'isolated.test.mjs#AC-1' },
          { acId: 'AC-2', testFile, testNamePattern: '\\[AC-2\\]', testReference: 'isolated.test.mjs#AC-2' },
          { acId: 'AC-3', testFile, testNamePattern: '\\[AC-999\\]', testReference: 'isolated.test.mjs#AC-999' },
        ],
      }),
      'utf8'
    );

    await assert.rejects(
      () =>
        runSpecSyncCi({
          cwd: tmpDir,
          criteriaConfigPath: cfgZero,
          env: {
            ...harnessZero.baseEnv,
            GITHUB_RUN_ID: '424249',
            TESTS_STEP_OUTCOME: 'success',
          },
          fetchImpl: harnessZero.mockFetch,
        }),
      /CI_FAILED status was reported/
    );

    const summaryZero = await harnessZero.queryService.getIssueVerificationSummary('SPEC-808');
    assert.equal(summaryZero.counts.CI_VERIFIED, 2);
    assert.equal(summaryZero.counts.CI_FAILED, 1);
    const zeroMap = new Map(summaryZero.criteria.map((c) => [c.criterion.criterionId, c.status]));
    assert.equal(zeroMap.get('AC-1'), 'CI_VERIFIED');
    assert.equal(zeroMap.get('AC-2'), 'CI_VERIFIED');
    assert.equal(zeroMap.get('AC-3'), 'CI_FAILED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
