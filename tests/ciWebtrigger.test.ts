import test from 'node:test';
import assert from 'node:assert/strict';
import type { WebTriggerRequest } from '@forge/api';
import {
  AiEvidenceWriter,
  assertValidKvsKey,
  CiEvidenceWriter,
  createInMemoryKvsBackend,
  CriterionRepository,
  KeyBuilder,
  KvsBackend,
  SpecSyncValidationError,
  VerificationQueryService,
} from '../src/storage/specSyncStore';
import {
  computeSpecSyncHmacSignature,
  createHmacSignatureVerifier,
  SIGNATURE_HEADER_NAME,
  TIMESTAMP_HEADER_NAME,
} from '../src/ci/hmacAuth';
import { createCiWebtriggerHandler } from '../src/ci/ciWebtrigger';

const TEST_SECRET = 'test-only-ephemeral-hmac-secret-value';
const FIXED_NOW_MS = Date.UTC(2026, 11, 14, 12, 0, 0);
const FIXED_TS_SECONDS = String(Math.floor(FIXED_NOW_MS / 1000));

function makeValidPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    issueKey: 'SPEC-500',
    acId: 'AC-1',
    commitSha: 'a1b2c3d4e5f6',
    repository: 'specsync-org/specsync-mcp',
    workflowName: 'SpecSync Verification CI',
    runId: '987654321',
    runAttempt: '1',
    runUrl: 'https://github.com/specsync-org/specsync-mcp/actions/runs/987654321',
    conclusion: 'success',
    testReference: 'tests/ciWebtrigger.test.ts',
    timestamp: '2026-12-14T12:00:00.000Z',
    ...overrides,
  };
}

function makeSignedRequest(
  rawBody: string,
  options: {
    secret?: string;
    timestamp?: string;
    signature?: string;
    method?: WebTriggerRequest['method'];
    omitSignature?: boolean;
    omitTimestamp?: boolean;
  } = {}
): WebTriggerRequest {
  const ts = options.timestamp ?? FIXED_TS_SECONDS;
  const sig =
    options.signature ??
    computeSpecSyncHmacSignature(options.secret ?? TEST_SECRET, ts, rawBody);

  const headers: Record<string, string[]> = {
    'content-type': ['application/json'],
  };
  if (!options.omitSignature) {
    headers[SIGNATURE_HEADER_NAME] = [sig];
  }
  if (!options.omitTimestamp) {
    headers[TIMESTAMP_HEADER_NAME] = [ts];
  }

  return {
    method: options.method ?? 'POST',
    body: rawBody,
    path: '/ci-verification',
    headers,
    queryParameters: {},
  };
}

function setupHarness(options: { secret?: string } = {}) {
  const secret = 'secret' in options ? options.secret : TEST_SECRET;
  const kvsBackend = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(kvsBackend);
  const aiWriter = new AiEvidenceWriter(kvsBackend);
  const ciWriter = new CiEvidenceWriter(kvsBackend);
  const queryService = new VerificationQueryService(kvsBackend);
  const signatureVerifier = createHmacSignatureVerifier({
    secretProvider: () => secret,
    now: () => FIXED_NOW_MS,
  });
  const handler = createCiWebtriggerHandler({
    kvsBackend,
    signatureVerifier,
  });

  return {
    kvsBackend,
    criterionRepo,
    aiWriter,
    ciWriter,
    queryService,
    signatureVerifier,
    handler,
  };
}

test('validates HMAC-SHA256 signature and rejects invalid or tampered signatures', async () => {
  const { criterionRepo, handler, queryService } = setupHarness();
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-500',
    criterionId: 'AC-1',
    description: 'HMAC verifies raw body',
  });

  const rawBody = JSON.stringify(makeValidPayload());

  // Wrong secret
  const badSecretReq = makeSignedRequest(rawBody, { secret: 'wrong-secret' });
  const badSecretRes = await handler(badSecretReq);
  assert.equal(badSecretRes.statusCode, 401);

  // Tampered body after signing
  const validSig = computeSpecSyncHmacSignature(TEST_SECRET, FIXED_TS_SECONDS, rawBody);
  const tamperedBody = JSON.stringify(makeValidPayload({ conclusion: 'failure' }));
  const tamperedReq = makeSignedRequest(tamperedBody, { signature: validSig });
  const tamperedRes = await handler(tamperedReq);
  assert.equal(tamperedRes.statusCode, 401);

  // Malformed signature format
  const malformedSigReq = makeSignedRequest(rawBody, { signature: 'sha256=nothex' });
  const malformedSigRes = await handler(malformedSigReq);
  assert.equal(malformedSigRes.statusCode, 401);

  // Unauthenticated requests never reach CiEvidenceWriter
  const ciEvents = await queryService.listCiEvidenceEvents('SPEC-500', 'AC-1');
  assert.equal(ciEvents.length, 0);
});

test('rejects missing signature, missing timestamp, and expired timestamps (> 300s drift)', async () => {
  const { criterionRepo, handler, queryService } = setupHarness();
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-500',
    criterionId: 'AC-1',
    description: 'Timestamp window enforced',
  });

  const rawBody = JSON.stringify(makeValidPayload());

  // Missing signature
  const noSigRes = await handler(makeSignedRequest(rawBody, { omitSignature: true }));
  assert.equal(noSigRes.statusCode, 401);

  // Missing timestamp
  const noTsRes = await handler(makeSignedRequest(rawBody, { omitTimestamp: true }));
  assert.equal(noTsRes.statusCode, 401);

  // Expired past timestamp (301s old)
  const pastTs = String(Math.floor(FIXED_NOW_MS / 1000) - 301);
  const expiredPastRes = await handler(makeSignedRequest(rawBody, { timestamp: pastTs }));
  assert.equal(expiredPastRes.statusCode, 401);

  // Future timestamp (> 300s ahead)
  const futureTs = String(Math.floor(FIXED_NOW_MS / 1000) + 301);
  const expiredFutureRes = await handler(makeSignedRequest(rawBody, { timestamp: futureTs }));
  assert.equal(expiredFutureRes.statusCode, 401);

  // Non-POST request rejected
  const getRes = await handler(makeSignedRequest(rawBody, { method: 'GET' }));
  assert.equal(getRes.statusCode, 405);

  // Unauthenticated requests never reach CiEvidenceWriter
  assert.equal((await queryService.listCiEvidenceEvents('SPEC-500', 'AC-1')).length, 0);
});

test('fails closed with 500 if webhook secret is not configured without leaking secrets', async () => {
  const { criterionRepo, handler, queryService } = setupHarness({ secret: undefined });
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-500',
    criterionId: 'AC-1',
    description: 'Fail closed on missing secret',
  });

  const rawBody = JSON.stringify(makeValidPayload());
  const res = await handler(makeSignedRequest(rawBody));
  assert.equal(res.statusCode, 500);
  assert.doesNotMatch(res.body ?? '', /SPECSYNC_CI_WEBHOOK_SECRET/);
  assert.equal((await queryService.listCiEvidenceEvents('SPEC-500', 'AC-1')).length, 0);
});

test('rejects malformed JSON, invalid issue keys, invalid AC IDs, invalid commit SHAs, unsupported conclusions, and untrusted status fields', async () => {
  const { criterionRepo, handler, queryService } = setupHarness();
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-500',
    criterionId: 'AC-1',
    description: 'Payload validation',
  });

  const cases: Array<{ label: string; body: string }> = [
    { label: 'malformed JSON', body: '{"issueKey": "SPEC-500", ' },
    { label: 'invalid issueKey', body: JSON.stringify(makeValidPayload({ issueKey: 'bad_key' })) },
    { label: 'invalid acId', body: JSON.stringify(makeValidPayload({ acId: 'AC/1' })) },
    { label: 'invalid commitSha', body: JSON.stringify(makeValidPayload({ commitSha: 'not-hex' })) },
    { label: 'unsupported conclusion', body: JSON.stringify(makeValidPayload({ conclusion: 'skipped' })) },
    { label: 'caller-supplied status', body: JSON.stringify(makeValidPayload({ status: 'CI_VERIFIED' })) },
  ];

  for (const testCase of cases) {
    const res = await handler(makeSignedRequest(testCase.body));
    assert.equal(res.statusCode, 400, `Expected 400 for ${testCase.label}`);
  }

  assert.equal((await queryService.listCiEvidenceEvents('SPEC-500', 'AC-1')).length, 0);
});

test('records valid successful CI result as CI_VERIFIED and preserves prior AI evidence', async () => {
  const { criterionRepo, aiWriter, handler, queryService } = setupHarness();
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-500',
    criterionId: 'AC-1',
    description: 'Successful CI run sets CI_VERIFIED',
  });

  await aiWriter.recordAiEvidence({
    issueKey: 'SPEC-500',
    criterionId: 'AC-1',
    summary: 'AI self-reported unit tests passed locally',
    changedFiles: ['src/ci/ciWebtrigger.ts'],
    commitSha: 'a1b2c3d4e5f6',
    timestamp: '2026-12-14T11:55:00.000Z',
  });

  const rawBody = JSON.stringify(makeValidPayload({ conclusion: 'success' }));
  const res = await handler(makeSignedRequest(rawBody));
  assert.equal(res.statusCode, 200);

  const parsed = JSON.parse(res.body ?? '{}') as Record<string, unknown>;
  assert.equal(parsed.accepted, true);
  assert.equal(parsed.status, 'CI_VERIFIED');
  assert.equal(parsed.commitSha, 'a1b2c3d4e5f6');

  const summary = await queryService.getIssueVerificationSummary('SPEC-500');
  assert.equal(summary.counts.CI_VERIFIED, 1);
  const ac1 = summary.criteria[0];
  assert.equal(ac1?.status, 'CI_VERIFIED');
  assert.equal(ac1?.latestAiEvidence?.summary, 'AI self-reported unit tests passed locally');
  assert.equal(
    ac1?.latestCiEvidence?.ciRunUrl,
    'https://github.com/specsync-org/specsync-mcp/actions/runs/987654321'
  );
  assert.equal(ac1?.latestCiEvidence?.testReference, 'tests/ciWebtrigger.test.ts');
  assert.equal(ac1?.latestCiEvidence?.timestamp, '2026-12-14T12:00:00.000Z');
});

test('records valid failed CI result as CI_FAILED and preserves prior CI history across distinct runs', async () => {
  const { criterionRepo, ciWriter, handler, queryService } = setupHarness();
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-500',
    criterionId: 'AC-1',
    description: 'Failed CI run sets CI_FAILED while keeping prior CI history',
  });

  const initialCi = await ciWriter.recordCiVerification({
    issueKey: 'SPEC-500',
    criterionId: 'AC-1',
    status: 'CI_VERIFIED',
    summary: 'Initial run passed',
    commitSha: '1111111',
    ciRunUrl: 'https://github.com/specsync-org/specsync-mcp/actions/runs/100',
    timestamp: '2026-12-14T11:00:00.000Z',
  });

  const rawBody = JSON.stringify(
    makeValidPayload({
      conclusion: 'failure',
      runId: '200',
      runAttempt: '1',
      commitSha: '2222222',
      runUrl: 'https://github.com/specsync-org/specsync-mcp/actions/runs/200',
      timestamp: '2026-12-14T12:00:00.000Z',
    })
  );

  const res = await handler(makeSignedRequest(rawBody));
  assert.equal(res.statusCode, 200);

  const parsed = JSON.parse(res.body ?? '{}') as Record<string, unknown>;
  assert.equal(parsed.status, 'CI_FAILED');

  const events = await queryService.listCiEvidenceEvents('SPEC-500', 'AC-1');
  assert.equal(events.length, 2);
  assert.ok(events.some((evt) => evt.eventId === initialCi.eventId));

  const summary = await queryService.getIssueVerificationSummary('SPEC-500');
  assert.equal(summary.criteria[0]?.status, 'CI_FAILED');
  assert.equal(summary.criteria[0]?.latestCiEvidence?.commitSha, '2222222');
});

test('allows multiple criteria in one workflow run while blocking duplicate replay of the same criterion', async () => {
  const { criterionRepo, handler, queryService } = setupHarness();
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-500',
    criterionId: 'AC-1',
    description: 'First criterion verified in shared workflow run',
  });
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-500',
    criterionId: 'AC-2',
    description: 'Second criterion verified in shared workflow run',
  });
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-501',
    criterionId: 'AC-1',
    description: 'Criterion on another issue in same workflow run',
  });

  const ac1Body = JSON.stringify(
    makeValidPayload({
      issueKey: 'SPEC-500',
      acId: 'AC-1',
      repository: 'specsync-org/specsync-mcp',
      runId: '555666',
      runAttempt: '1',
    })
  );

  // Concurrent duplicate submissions for the exact same (repo, runId, runAttempt, issueKey, acId)
  const [resA, resB] = await Promise.all([
    handler(makeSignedRequest(ac1Body)),
    handler(makeSignedRequest(ac1Body)),
  ]);

  const statusCodes = [resA.statusCode, resB.statusCode].sort();
  assert.deepEqual(statusCodes, [200, 409]);

  // Sequential replay with same repository + runId + runAttempt + issueKey + acId is rejected
  const resC = await handler(makeSignedRequest(ac1Body));
  assert.equal(resC.statusCode, 409);

  // Different criterion in the SAME workflow run (same repository + runId + runAttempt) succeeds
  const ac2Body = JSON.stringify(
    makeValidPayload({
      issueKey: 'SPEC-500',
      acId: 'AC-2',
      repository: 'specsync-org/specsync-mcp',
      runId: '555666',
      runAttempt: '1',
      testReference: 'demo-app/test/orderDiscount.test.mjs#AC-2',
    })
  );
  const ac2Res = await handler(makeSignedRequest(ac2Body));
  assert.equal(ac2Res.statusCode, 200);

  // Different issue in the SAME workflow run also succeeds
  const otherIssueBody = JSON.stringify(
    makeValidPayload({
      issueKey: 'SPEC-501',
      acId: 'AC-1',
      repository: 'specsync-org/specsync-mcp',
      runId: '555666',
      runAttempt: '1',
    })
  );
  const otherIssueRes = await handler(makeSignedRequest(otherIssueBody));
  assert.equal(otherIssueRes.statusCode, 200);

  // Only one CI event was persisted for SPEC-500 AC-1, and one for SPEC-500 AC-2
  assert.equal((await queryService.listCiEvidenceEvents('SPEC-500', 'AC-1')).length, 1);
  assert.equal((await queryService.listCiEvidenceEvents('SPEC-500', 'AC-2')).length, 1);
  assert.equal((await queryService.listCiEvidenceEvents('SPEC-501', 'AC-1')).length, 1);

  // A retry with a new runAttempt (attempt 2) for SPEC-500 AC-1 is accepted
  const attempt2Body = JSON.stringify(
    makeValidPayload({
      issueKey: 'SPEC-500',
      acId: 'AC-1',
      repository: 'specsync-org/specsync-mcp',
      runId: '555666',
      runAttempt: '2',
    })
  );
  const attempt2Res = await handler(makeSignedRequest(attempt2Body));
  assert.equal(attempt2Res.statusCode, 200);
  assert.equal((await queryService.listCiEvidenceEvents('SPEC-500', 'AC-1')).length, 2);
});

test('in-memory KvsBackend.delete validates keys consistently', async () => {
  const kvs = createInMemoryKvsBackend();
  await assert.rejects(() => kvs.delete('bad/key'), SpecSyncValidationError);
  await assert.rejects(() => kvs.delete('a'), SpecSyncValidationError);
  assertValidKvsKey('replay:ci:abc123');
});

test('failed evidence write returns 500, releases replay key for retry, and blocks duplicate after retry succeeds', async () => {
  const baseKvs = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(baseKvs);
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-510',
    criterionId: 'AC-1',
    description: 'Retry succeeds after transient KVS failure',
  });

  let failNextEventWrite = true;
  const deletedKeys: string[] = [];

  const faultyKvs: KvsBackend = {
    get: (key) => baseKvs.get(key),
    queryByPrefix: (prefix, limit, cursor) => baseKvs.queryByPrefix(prefix, limit, cursor),
    setIfAbsent: (key, value, ttl) => baseKvs.setIfAbsent(key, value, ttl),
    async set(key, value) {
      if (failNextEventWrite && key.startsWith('evt:ci:')) {
        failNextEventWrite = false;
        throw new Error('Simulated transient KVS failure');
      }
      return baseKvs.set(key, value);
    },
    async delete(key) {
      deletedKeys.push(key);
      return baseKvs.delete(key);
    },
  };

  const handler = createCiWebtriggerHandler({
    kvsBackend: faultyKvs,
    signatureVerifier: createHmacSignatureVerifier({
      secretProvider: () => TEST_SECRET,
      now: () => FIXED_NOW_MS,
    }),
  });
  const queryService = new VerificationQueryService(faultyKvs);

  const rawBody = JSON.stringify(
    makeValidPayload({
      issueKey: 'SPEC-510',
      acId: 'AC-1',
      repository: 'specsync-org/specsync-mcp',
      runId: '7001',
      runAttempt: '1',
    })
  );
  const expectedReplayKey = KeyBuilder.ciReplayGuard(
    'specsync-org/specsync-mcp',
    '7001',
    '1',
    'SPEC-510',
    'AC-1'
  );

  // First attempt fails during recordCiVerification -> returns 500 and releases replay key.
  const firstRes = await handler(makeSignedRequest(rawBody));
  assert.equal(firstRes.statusCode, 500);
  assert.deepEqual(deletedKeys, [expectedReplayKey]);
  assert.equal(await faultyKvs.get(expectedReplayKey), undefined);
  assert.equal((await queryService.listCiEvidenceEvents('SPEC-510', 'AC-1')).length, 0);

  // Exact retry succeeds without deleting the replay key.
  const retryRes = await handler(makeSignedRequest(rawBody));
  assert.equal(retryRes.statusCode, 200);
  assert.deepEqual(deletedKeys, [expectedReplayKey]);
  assert.ok(await faultyKvs.get(expectedReplayKey));
  const summaryAfterRetry = await queryService.getIssueVerificationSummary('SPEC-510');
  assert.equal(summaryAfterRetry.criteria[0]?.status, 'CI_VERIFIED');

  // Subsequent identical request is blocked with 409 and never deletes the replay key.
  const duplicateRes = await handler(makeSignedRequest(rawBody));
  assert.equal(duplicateRes.statusCode, 409);
  assert.deepEqual(deletedKeys, [expectedReplayKey]);
  assert.ok(await faultyKvs.get(expectedReplayKey));
});

test('concurrent duplicate stays 409 while first write is in flight, and later retry succeeds if first fails', async () => {
  const baseKvs = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(baseKvs);
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-511',
    criterionId: 'AC-1',
    description: 'Concurrent replay guard while write is in flight',
  });

  let signalWriteStarted!: () => void;
  const writeStarted = new Promise<void>((resolve) => {
    signalWriteStarted = resolve;
  });
  let rejectInFlightWrite!: (err: Error) => void;
  const inFlightWrite = new Promise<void>((_, reject) => {
    rejectInFlightWrite = reject;
  });

  let shouldPauseFirstEventWrite = true;
  const deletedKeys: string[] = [];

  const gatedKvs: KvsBackend = {
    get: (key) => baseKvs.get(key),
    queryByPrefix: (prefix, limit, cursor) => baseKvs.queryByPrefix(prefix, limit, cursor),
    setIfAbsent: (key, value, ttl) => baseKvs.setIfAbsent(key, value, ttl),
    async set(key, value) {
      if (shouldPauseFirstEventWrite && key.startsWith('evt:ci:')) {
        shouldPauseFirstEventWrite = false;
        signalWriteStarted();
        await inFlightWrite;
      }
      return baseKvs.set(key, value);
    },
    async delete(key) {
      deletedKeys.push(key);
      return baseKvs.delete(key);
    },
  };

  const handler = createCiWebtriggerHandler({
    kvsBackend: gatedKvs,
    signatureVerifier: createHmacSignatureVerifier({
      secretProvider: () => TEST_SECRET,
      now: () => FIXED_NOW_MS,
    }),
  });
  const queryService = new VerificationQueryService(gatedKvs);

  const rawBody = JSON.stringify(
    makeValidPayload({
      issueKey: 'SPEC-511',
      acId: 'AC-1',
      repository: 'specsync-org/specsync-mcp',
      runId: '7002',
      runAttempt: '1',
    })
  );

  const firstPromise = handler(makeSignedRequest(rawBody));
  await writeStarted;

  // While Request 1 holds the replay key mid-write, concurrent Request 2 is blocked with 409.
  const concurrentDuplicateRes = await handler(makeSignedRequest(rawBody));
  assert.equal(concurrentDuplicateRes.statusCode, 409);
  assert.equal(deletedKeys.length, 0);

  // Request 1 fails during storage write -> returns 500 and releases replay key.
  rejectInFlightWrite(new Error('Simulated in-flight storage outage'));
  const firstRes = await firstPromise;
  assert.equal(firstRes.statusCode, 500);
  assert.equal(deletedKeys.length, 1);

  // Later retry after failure can now succeed cleanly.
  const retryRes = await handler(makeSignedRequest(rawBody));
  assert.equal(retryRes.statusCode, 200);
  assert.equal((await queryService.listCiEvidenceEvents('SPEC-511', 'AC-1')).length, 1);
});

test('cleanup failure during write error still returns sanitized 500 without unhandled rejection', async () => {
  const baseKvs = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(baseKvs);
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-512',
    criterionId: 'AC-1',
    description: 'Safe 500 when both write and replay cleanup fail',
  });

  const failingCleanupKvs: KvsBackend = {
    get: (key) => baseKvs.get(key),
    queryByPrefix: (prefix, limit, cursor) => baseKvs.queryByPrefix(prefix, limit, cursor),
    setIfAbsent: (key, value, ttl) => baseKvs.setIfAbsent(key, value, ttl),
    async set() {
      throw new Error('KVS write failure token=internal-secret-value');
    },
    async delete() {
      throw new Error('KVS delete failure token=internal-delete-secret');
    },
  };

  const handler = createCiWebtriggerHandler({
    kvsBackend: failingCleanupKvs,
    signatureVerifier: createHmacSignatureVerifier({
      secretProvider: () => TEST_SECRET,
      now: () => FIXED_NOW_MS,
    }),
  });

  const rawBody = JSON.stringify(
    makeValidPayload({
      issueKey: 'SPEC-512',
      acId: 'AC-1',
      repository: 'specsync-org/specsync-mcp',
      runId: '7003',
      runAttempt: '1',
    })
  );

  const res = await handler(makeSignedRequest(rawBody));
  assert.equal(res.statusCode, 500);
  assert.doesNotMatch(res.body ?? '', /internal-secret-value|internal-delete-secret/);
  assert.deepEqual(JSON.parse(res.body ?? '{}'), {
    error: 'INTERNAL_ERROR',
    message: 'Unable to record CI verification result.',
  });
});

test('partial write where evt:ci succeeds and latest:ci fails releases replay key without deleting historical event', async () => {
  const baseKvs = createInMemoryKvsBackend();
  const criterionRepo = new CriterionRepository(baseKvs);
  await criterionRepo.upsertCriterion({
    issueKey: 'SPEC-513',
    criterionId: 'AC-1',
    description: 'Partial write failure preserves historical event and allows retry',
  });

  let failNextLatestWrite = true;
  const deletedKeys: string[] = [];

  const partialWriteKvs: KvsBackend = {
    get: (key) => baseKvs.get(key),
    queryByPrefix: (prefix, limit, cursor) => baseKvs.queryByPrefix(prefix, limit, cursor),
    setIfAbsent: (key, value, ttl) => baseKvs.setIfAbsent(key, value, ttl),
    async set(key, value) {
      if (failNextLatestWrite && key.startsWith('latest:ci:')) {
        failNextLatestWrite = false;
        throw new Error('Simulated latest snapshot write failure');
      }
      return baseKvs.set(key, value);
    },
    async delete(key) {
      deletedKeys.push(key);
      return baseKvs.delete(key);
    },
  };

  const handler = createCiWebtriggerHandler({
    kvsBackend: partialWriteKvs,
    signatureVerifier: createHmacSignatureVerifier({
      secretProvider: () => TEST_SECRET,
      now: () => FIXED_NOW_MS,
    }),
  });
  const queryService = new VerificationQueryService(partialWriteKvs);

  const rawBody = JSON.stringify(
    makeValidPayload({
      issueKey: 'SPEC-513',
      acId: 'AC-1',
      repository: 'specsync-org/specsync-mcp',
      runId: '7004',
      runAttempt: '1',
    })
  );
  const expectedReplayKey = KeyBuilder.ciReplayGuard(
    'specsync-org/specsync-mcp',
    '7004',
    '1',
    'SPEC-513',
    'AC-1'
  );

  // First call writes evt:ci:... then fails on latest:ci:... -> returns 500 and deletes only replayKey.
  const firstRes = await handler(makeSignedRequest(rawBody));
  assert.equal(firstRes.statusCode, 500);
  assert.deepEqual(deletedKeys, [expectedReplayKey]);
  assert.equal((await queryService.listCiEvidenceEvents('SPEC-513', 'AC-1')).length, 1);
  assert.equal(
    (await queryService.getIssueVerificationSummary('SPEC-513')).criteria[0]?.status,
    'NOT_VERIFIED'
  );

  // Retry succeeds, writes latest:ci:..., and leaves historical evt:ci:... intact.
  const retryRes = await handler(makeSignedRequest(rawBody));
  assert.equal(retryRes.statusCode, 200);
  const events = await queryService.listCiEvidenceEvents('SPEC-513', 'AC-1');
  assert.equal(events.length, 2);
  const summary = await queryService.getIssueVerificationSummary('SPEC-513');
  assert.equal(summary.criteria[0]?.status, 'CI_VERIFIED');

  // Subsequent duplicate after successful retry is blocked with 409.
  const dupRes = await handler(makeSignedRequest(rawBody));
  assert.equal(dupRes.statusCode, 409);
});
