import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ISSUE_KEY_FINDER = /\b([A-Z][A-Z0-9_]*-\d+)\b/;
const STRICT_ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/**
 * Resolves the target Jira issue key from explicit workflow input, repository variable,
 * or branch/PR/commit metadata. Returns undefined if none is found.
 */
export function resolveIssueKey(candidates = []) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') {
      continue;
    }
    const trimmed = candidate.trim().toUpperCase();
    if (!trimmed) {
      continue;
    }
    if (STRICT_ISSUE_KEY.test(trimmed)) {
      return trimmed;
    }
    const match = ISSUE_KEY_FINDER.exec(trimmed);
    if (match && match[1]) {
      return match[1];
    }
  }
  return undefined;
}

/**
 * Computes the HMAC-SHA256 header values matching SpecSync Forge Webtrigger:
 * canonical message = `${timestampSeconds}.${rawBody}`
 * header format = `sha256=<hex digest>`
 */
export function signSpecSyncPayload(secret, rawBody, nowMs = Date.now()) {
  if (!secret || typeof secret !== 'string' || secret.trim().length === 0) {
    throw new Error('Missing SPECSYNC_CI_WEBHOOK_SECRET.');
  }
  const timestamp = String(Math.floor(nowMs / 1000));
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');

  return {
    timestamp,
    signature: `sha256=${digest}`,
  };
}

/**
 * Builds the exact JSON payload contract expected by SpecSync's ci-verification-webtrigger.
 */
export function buildCiReportPayload({
  issueKey,
  acId,
  commitSha,
  repository,
  workflowName,
  runId,
  runAttempt,
  runUrl,
  conclusion,
  testReference,
  timestamp = new Date().toISOString(),
}) {
  return {
    issueKey,
    acId,
    commitSha,
    repository,
    workflowName,
    runId: String(runId),
    runAttempt: String(runAttempt),
    runUrl,
    conclusion,
    testReference,
    timestamp,
  };
}

const CRITERION_JSON_REPORTER_SOURCE = `export default async function* (source) {
  for await (const event of source) {
    if (event.type === 'test:pass' || event.type === 'test:fail' || event.type === 'test:summary') {
      yield JSON.stringify({
        type: event.type,
        name: event.data.name,
        skip: Boolean(event.data.skip),
        todo: Boolean(event.data.todo),
        kind: event.data.details?.type,
        counts: event.data.counts,
        file: event.data.file,
      }) + '\\n';
    }
  }
}`;

const CRITERION_JSON_REPORTER_URL =
  'data:text/javascript;base64,' +
  Buffer.from(CRITERION_JSON_REPORTER_SOURCE, 'utf8').toString('base64');

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Validates all criterion-to-test mappings up front before running any tests
 * or delivering any Webtrigger payloads.
 */
export function validateCriteriaMappings(criteria, cwd = process.cwd()) {
  if (!Array.isArray(criteria) || criteria.length === 0) {
    throw new Error('Criteria configuration must include at least one criterion mapping.');
  }

  return criteria.map((criterion, index) => {
    if (!criterion || typeof criterion !== 'object' || Array.isArray(criterion)) {
      throw new Error(`Invalid criterion mapping at index ${index}: expected an object.`);
    }

    if (!isNonEmptyString(criterion.acId)) {
      throw new Error(`Invalid criterion mapping at index ${index}: missing non-empty "acId".`);
    }
    const acId = criterion.acId.trim();

    if (!isNonEmptyString(criterion.testFile)) {
      throw new Error(`Invalid criterion mapping for ${acId}: missing non-empty "testFile".`);
    }
    const testFile = criterion.testFile.trim();
    const resolvedTestFile = path.resolve(cwd, testFile);

    let fileStats;
    try {
      fileStats = fs.statSync(resolvedTestFile);
    } catch {
      throw new Error(
        `Invalid criterion mapping for ${acId}: testFile "${testFile}" does not exist.`
      );
    }
    if (!fileStats.isFile()) {
      throw new Error(
        `Invalid criterion mapping for ${acId}: testFile "${testFile}" is not a file.`
      );
    }

    if (!isNonEmptyString(criterion.testNamePattern)) {
      throw new Error(
        `Invalid criterion mapping for ${acId}: missing non-empty "testNamePattern".`
      );
    }
    const testNamePattern = criterion.testNamePattern;
    try {
      new RegExp(testNamePattern);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'invalid regex';
      throw new Error(
        `Invalid criterion mapping for ${acId}: "testNamePattern" is not a valid regular expression (${reason}).`
      );
    }

    if (!isNonEmptyString(criterion.testReference)) {
      throw new Error(
        `Invalid criterion mapping for ${acId}: missing non-empty "testReference".`
      );
    }

    return {
      acId,
      testFile,
      testNamePattern,
      testReference: criterion.testReference.trim(),
    };
  });
}

function isFileWrapperEvent(event, resolvedTestFile, testFile, cwd) {
  if (typeof event.name !== 'string') {
    return false;
  }
  const normalizedName = event.name.trim();
  if (normalizedName === testFile || normalizedName === resolvedTestFile) {
    return true;
  }
  return path.resolve(cwd, normalizedName) === resolvedTestFile;
}

/**
 * Parses NDJSON events emitted by Node's test runner and verifies that at least one
 * non-skipped, non-todo, non-wrapper test matching `patternRegex` executed and passed.
 */
export function evaluateCriterionTestEvents({
  stdout,
  resolvedTestFile,
  testFile,
  patternRegex,
  cwd,
}) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return {
      ok: false,
      matchedPassedTests: 0,
      failedTests: 0,
      reason: 'Test runner produced no structured test events.',
    };
  }

  let matchedPassedTests = 0;
  let failedEvents = 0;
  const fileSummaries = [];

  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return {
        ok: false,
        matchedPassedTests: 0,
        failedTests: failedEvents,
        reason: 'Test runner produced malformed event output.',
      };
    }

    if (event.type === 'test:summary' && typeof event.file === 'string') {
      fileSummaries.push(event);
      continue;
    }

    if (event.type === 'test:fail') {
      failedEvents += 1;
      continue;
    }

    if (
      event.type === 'test:pass' &&
      event.kind === 'test' &&
      !event.skip &&
      !event.todo &&
      !isFileWrapperEvent(event, resolvedTestFile, testFile, cwd) &&
      typeof event.name === 'string' &&
      patternRegex.test(event.name)
    ) {
      matchedPassedTests += 1;
    }
  }

  if (fileSummaries.length === 0) {
    return {
      ok: false,
      matchedPassedTests,
      failedTests: failedEvents,
      reason: 'Test file executed no test definitions.',
    };
  }

  const anySummaryFailure = fileSummaries.some(
    (summary) => (summary.counts?.failed ?? 0) > 0 || (summary.counts?.cancelled ?? 0) > 0
  );

  if (failedEvents > 0 || anySummaryFailure) {
    return {
      ok: false,
      matchedPassedTests,
      failedTests: Math.max(failedEvents, 1),
      reason: 'One or more matched tests failed or were cancelled.',
    };
  }

  if (matchedPassedTests === 0) {
    return {
      ok: false,
      matchedPassedTests: 0,
      failedTests: 0,
      reason: 'Test pattern matched zero executed passing tests.',
    };
  }

  return {
    ok: true,
    matchedPassedTests,
    failedTests: 0,
  };
}

export function runCriterionTest({
  testFile,
  testNamePattern,
  cwd = process.cwd(),
}) {
  if (!isNonEmptyString(testFile)) {
    return {
      passed: false,
      exitCode: 1,
      matchedTests: 0,
      stdout: '',
      stderr: 'Missing non-empty testFile.',
    };
  }

  const trimmedTestFile = testFile.trim();
  const resolvedTestFile = path.resolve(cwd, trimmedTestFile);

  let fileStats;
  try {
    fileStats = fs.statSync(resolvedTestFile);
  } catch {
    return {
      passed: false,
      exitCode: 1,
      matchedTests: 0,
      stdout: '',
      stderr: `Test file does not exist: ${trimmedTestFile}`,
    };
  }

  if (!fileStats.isFile()) {
    return {
      passed: false,
      exitCode: 1,
      matchedTests: 0,
      stdout: '',
      stderr: `Test path is not a file: ${trimmedTestFile}`,
    };
  }

  if (!isNonEmptyString(testNamePattern)) {
    return {
      passed: false,
      exitCode: 1,
      matchedTests: 0,
      stdout: '',
      stderr: 'Missing non-empty testNamePattern.',
    };
  }

  let patternRegex;
  try {
    patternRegex = new RegExp(testNamePattern);
  } catch (error) {
    return {
      passed: false,
      exitCode: 1,
      matchedTests: 0,
      stdout: '',
      stderr: `Invalid testNamePattern regex: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const args = [
    '--test',
    '--test-reporter',
    CRITERION_JSON_REPORTER_URL,
    '--test-name-pattern',
    testNamePattern,
    trimmedTestFile,
  ];

  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;

  const result = spawnSync(process.execPath, args, {
    cwd,
    env: childEnv,
    encoding: 'utf8',
  });

  if (result.error || result.signal !== null || result.status !== 0) {
    return {
      passed: false,
      exitCode: result.status ?? 1,
      matchedTests: 0,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? (result.error ? result.error.message : `Terminated by signal ${result.signal}`),
    };
  }

  const evaluation = evaluateCriterionTestEvents({
    stdout: result.stdout ?? '',
    resolvedTestFile,
    testFile: trimmedTestFile,
    patternRegex,
    cwd,
  });

  return {
    passed: evaluation.ok,
    exitCode: evaluation.ok ? 0 : 1,
    matchedTests: evaluation.matchedPassedTests,
    stdout: result.stdout ?? '',
    stderr: evaluation.ok ? (result.stderr ?? '') : (evaluation.reason ?? result.stderr ?? ''),
  };
}

const MAX_ERROR_SUMMARY_LENGTH = 160;

/**
 * Produces a short, single-line sanitized summary of a non-2xx Webtrigger response
 * without dumping full unexpected HTML or raw response payloads into CI logs.
 */
export function summarizeWebtriggerErrorBody(responseText) {
  if (typeof responseText !== 'string' || responseText.trim().length === 0) {
    return 'empty response body';
  }

  const trimmed = responseText.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const code =
        typeof parsed.error === 'string' && parsed.error.trim()
          ? parsed.error.trim().slice(0, 64)
          : undefined;
      const msg =
        typeof parsed.message === 'string' && parsed.message.trim()
          ? parsed.message.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 120)
          : undefined;

      if (code && msg) {
        return `${code}: ${msg}`;
      }
      if (code || msg) {
        return code ?? msg;
      }
    }
  } catch {
    // Non-JSON response (e.g., upstream proxy error page); sanitize below.
  }

  const collapsed = trimmed
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (collapsed.length === 0) {
    return 'non-printable response body';
  }
  if (collapsed.length <= MAX_ERROR_SUMMARY_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_ERROR_SUMMARY_LENGTH)}...`;
}

export async function deliverSignedCiReport({
  webhookUrl,
  webhookSecret,
  payload,
  fetchImpl = fetch,
  nowMs = Date.now(),
}) {
  const rawBody = JSON.stringify(payload);
  const { timestamp, signature } = signSpecSyncPayload(
    webhookSecret,
    rawBody,
    nowMs
  );

  const response = await fetchImpl(webhookUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-specsync-timestamp': timestamp,
      'x-specsync-signature': signature,
    },
    body: rawBody,
  });

  const responseText = await response.text();
  if (!response.ok) {
    const summary = summarizeWebtriggerErrorBody(responseText);
    throw new Error(
      `SpecSync Webtrigger delivery failed for ${payload.issueKey} ${payload.acId} with HTTP ${response.status} (${summary})`
    );
  }

  return {
    status: response.status,
    body: responseText,
  };
}

const ABORTED_SUITE_CONCLUSIONS = new Set([
  'cancelled',
  'timed_out',
  'action_required',
  'startup_failure',
]);

/**
 * Resolves the CI conclusion for a single acceptance criterion.
 *
 * - Aborted/skipped suite outcomes (`cancelled`, `skipped`, `timed_out`, etc.) never
 *   report `success`, preventing cancelled or infrastructure-failed runs from appearing `CI_VERIFIED`.
 * - Normal `success` or `failure` suite outcomes evaluate each criterion using its own
 *   mapped test execution so passing criteria remain `CI_VERIFIED` when another criterion fails.
 */
export function resolveCriterionConclusion({
  suiteOutcome,
  criterion,
  cwd,
  testRunner,
}) {
  if (
    suiteOutcome !== undefined &&
    suiteOutcome !== '' &&
    suiteOutcome !== 'success' &&
    suiteOutcome !== 'failure'
  ) {
    return ABORTED_SUITE_CONCLUSIONS.has(suiteOutcome) ? suiteOutcome : 'failure';
  }

  const testResult = testRunner({
    testFile: criterion.testFile,
    testNamePattern: criterion.testNamePattern,
    cwd,
  });

  return testResult.passed ? 'success' : 'failure';
}

export async function runSpecSyncCi({
  env = process.env,
  cwd = process.cwd(),
  criteriaConfigPath = path.join(cwd, 'demo-app', 'specsync-criteria.json'),
  testRunner = runCriterionTest,
  fetchImpl = fetch,
} = {}) {
  const webhookUrl = env.SPECSYNC_CI_WEBHOOK_URL?.trim();
  const webhookSecret = env.SPECSYNC_CI_WEBHOOK_SECRET?.trim();

  if (!webhookUrl) {
    throw new Error('SPECSYNC_CI_WEBHOOK_URL secret is not configured.');
  }
  if (!webhookSecret) {
    throw new Error('SPECSYNC_CI_WEBHOOK_SECRET secret is not configured.');
  }

  const issueKey = resolveIssueKey([
    env.INPUT_ISSUE_KEY,
    env.SPECSYNC_ISSUE_KEY,
    env.PR_TITLE,
    env.GITHUB_HEAD_REF,
    env.GITHUB_REF_NAME,
    env.COMMIT_MESSAGE,
  ]);

  if (!issueKey) {
    throw new Error(
      'Unable to determine Jira issue key. Configure SPECSYNC_ISSUE_KEY variable, workflow_dispatch issue_key input, or include the issue key (e.g. SPEC-1) in PR title / branch name.'
    );
  }

  const repository = env.GITHUB_REPOSITORY?.trim();
  const workflowName = env.GITHUB_WORKFLOW?.trim() || 'SpecSync CI Verification';
  const runId = env.GITHUB_RUN_ID?.trim();
  const runAttempt = env.GITHUB_RUN_ATTEMPT?.trim() || '1';
  const commitSha = env.GITHUB_SHA?.trim();
  const serverUrl = (env.GITHUB_SERVER_URL?.trim() || 'https://github.com').replace(/\/+$/, '');

  if (!repository || !runId || !commitSha) {
    throw new Error(
      'Missing required GitHub Actions metadata (GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA).'
    );
  }

  const runUrl = `${serverUrl}/${repository}/actions/runs/${runId}`;
  const suiteOutcome = env.TESTS_STEP_OUTCOME?.trim().toLowerCase();

  const configRaw = fs.readFileSync(criteriaConfigPath, 'utf8');
  const config = JSON.parse(configRaw);
  const criteria = validateCriteriaMappings(config.criteria, cwd);

  let anyTestFailed = suiteOutcome !== undefined && suiteOutcome !== '' && suiteOutcome !== 'success';
  const deliveryResults = [];

  for (const criterion of criteria) {
    const conclusion = resolveCriterionConclusion({
      suiteOutcome,
      criterion,
      cwd,
      testRunner,
    });

    if (conclusion !== 'success') {
      anyTestFailed = true;
    }

    const payload = buildCiReportPayload({
      issueKey,
      acId: criterion.acId,
      commitSha,
      repository,
      workflowName,
      runId,
      runAttempt,
      runUrl,
      conclusion,
      testReference: criterion.testReference,
    });

    const delivery = await deliverSignedCiReport({
      webhookUrl,
      webhookSecret,
      payload,
      fetchImpl,
    });

    console.log(
      `Reported ${payload.issueKey} ${payload.acId} conclusion=${payload.conclusion} (HTTP ${delivery.status})`
    );
    deliveryResults.push({ acId: payload.acId, conclusion: payload.conclusion, status: delivery.status });
  }

  if (anyTestFailed) {
    throw new Error('One or more verification tests failed. CI_FAILED status was reported to SpecSync.');
  }

  return {
    issueKey,
    deliveryResults,
  };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runSpecSyncCi().catch((error) => {
    const message = error instanceof Error ? error.message : 'SpecSync CI reporting failed.';
    console.error(message);
    process.exitCode = 1;
  });
}
