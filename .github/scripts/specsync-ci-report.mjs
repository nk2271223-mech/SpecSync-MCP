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

export function runCriterionTest({
  testFile,
  testNamePattern,
  cwd = process.cwd(),
}) {
  const args = ['--test'];
  if (testNamePattern) {
    args.push('--test-name-pattern', testNamePattern);
  }
  args.push(testFile);

  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
  });

  return {
    passed: result.status === 0,
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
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
  const criteria = Array.isArray(config.criteria) ? config.criteria : [];
  if (criteria.length === 0) {
    throw new Error(`No criteria configured in ${criteriaConfigPath}.`);
  }

  let anyTestFailed = suiteOutcome !== undefined && suiteOutcome !== '' && suiteOutcome !== 'success';
  const deliveryResults = [];

  for (const criterion of criteria) {
    const testResult = testRunner({
      testFile: criterion.testFile,
      testNamePattern: criterion.testNamePattern,
      cwd,
    });

    const passed = testResult.passed && suiteOutcome !== 'failure' && suiteOutcome !== 'cancelled';
    if (!passed) {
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
      conclusion: passed ? 'success' : 'failure',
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
