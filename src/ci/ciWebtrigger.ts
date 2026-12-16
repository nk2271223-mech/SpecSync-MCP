import type { WebTriggerRequest, WebTriggerResponse } from '@forge/api';
import { DEFAULT_VERIFICATION_NOTE } from '../domain/verification';
import {
  CiEvidenceWriter,
  CriterionRepository,
  forgeKvsBackend,
  KeyBuilder,
  KvsBackend,
  SpecSyncValidationError,
} from '../storage/specSyncStore';
import { parseAndValidateCiPayload } from './ciPayload';
import { createHmacSignatureVerifier, HmacSignatureVerifier } from './hmacAuth';

const DEFAULT_REPLAY_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

export interface CiWebtriggerDependencies {
  kvsBackend?: KvsBackend;
  signatureVerifier?: HmacSignatureVerifier;
  replayTtlSeconds?: number;
}

interface ReplayGuardRecord {
  repository: string;
  runId: string;
  runAttempt: string;
  issueKey: string;
  acId: string;
  recordedAt: string;
}

function jsonResponse(
  statusCode: number,
  body: Record<string, unknown>
): WebTriggerResponse {
  return {
    statusCode,
    headers: {
      'Content-Type': ['application/json'],
    },
    body: JSON.stringify(body),
  };
}

/**
 * Creates the Forge Webtrigger handler for authenticated GitHub Actions CI verification results.
 *
 * Security & atomicity notes:
 * - Only `POST` requests carrying a valid HMAC-SHA256 signature and timestamp within ±300s
 *   are allowed to invoke `CiEvidenceWriter`.
 * - Replay protection uses `@forge/kvs` `set(..., { keyPolicy: 'FAIL_IF_EXISTS' })` on a
 *   SHA-256 key derived from `repository + runId + runAttempt + issueKey + acId`. This lets
 *   one CI workflow run submit results for multiple acceptance criteria while blocking duplicate
 *   submissions for the same criterion in the same run attempt. Because Forge KVS does not
 *   combine a `FAIL_IF_EXISTS` check on the replay key with separate writes to `evt:ci:...`
 *   and `latest:ci:...` inside a single cross-key conditional transaction, replay guard
 *   registration and evidence persistence are separate KVS operations (best-effort conditional
 *   creation, not claimed to be cross-key transactionally atomic).
 */
export function createCiWebtriggerHandler(deps: CiWebtriggerDependencies = {}) {
  const backend = deps.kvsBackend ?? forgeKvsBackend;
  const verifier = deps.signatureVerifier ?? createHmacSignatureVerifier();
  const replayTtlSeconds = deps.replayTtlSeconds ?? DEFAULT_REPLAY_TTL_SECONDS;

  const criterionRepo = new CriterionRepository(backend);
  const ciWriter = new CiEvidenceWriter(backend);

  return async function ciVerificationWebtrigger(
    request: WebTriggerRequest
  ): Promise<WebTriggerResponse> {
    if (!request || request.method !== 'POST') {
      return jsonResponse(405, {
        error: 'METHOD_NOT_ALLOWED',
        message: 'Only POST requests are supported.',
      });
    }

    const rawBody = typeof request.body === 'string' ? request.body : '';
    const authResult = await verifier.verify({
      rawBody,
      headers: request.headers ?? {},
    });

    if (!authResult.authenticated) {
      return jsonResponse(authResult.httpStatus, {
        error: authResult.code,
        message: authResult.message,
      });
    }

    let payload;
    try {
      payload = parseAndValidateCiPayload(rawBody);
    } catch (error: unknown) {
      if (error instanceof SpecSyncValidationError) {
        return jsonResponse(400, {
          error: 'INVALID_PAYLOAD',
          message: error.message,
        });
      }
      return jsonResponse(400, {
        error: 'INVALID_PAYLOAD',
        message: 'Invalid CI payload.',
      });
    }

    // Confirm the acceptance criterion exists without fabricating missing specifications.
    let resolvedAcId = payload.acId;
    let existingCriterion = await criterionRepo.getCriterion(payload.issueKey, resolvedAcId);
    if (!existingCriterion && resolvedAcId.toUpperCase() !== resolvedAcId) {
      const upperAcId = resolvedAcId.toUpperCase();
      existingCriterion = await criterionRepo.getCriterion(payload.issueKey, upperAcId);
      if (existingCriterion) {
        resolvedAcId = upperAcId;
      }
    }

    if (!existingCriterion) {
      return jsonResponse(404, {
        error: 'CRITERION_NOT_FOUND',
        message: `Acceptance criterion "${payload.acId}" was not found for issue ${payload.issueKey}.`,
      });
    }

    // Best-effort server-side conditional insert using KVS FAIL_IF_EXISTS on
    // repository + runId + runAttempt + issueKey + acId before writing CI evidence.
    const replayKey = KeyBuilder.ciReplayGuard(
      payload.repository,
      payload.runId,
      payload.runAttempt,
      payload.issueKey,
      resolvedAcId
    );
    const replayValue: ReplayGuardRecord = {
      repository: payload.repository,
      runId: payload.runId,
      runAttempt: payload.runAttempt,
      issueKey: payload.issueKey,
      acId: resolvedAcId,
      recordedAt: new Date().toISOString(),
    };

    const acquired = await backend.setIfAbsent(replayKey, replayValue, replayTtlSeconds);
    if (!acquired) {
      return jsonResponse(409, {
        error: 'DUPLICATE_CI_RUN',
        message: `CI run ${payload.repository} #${payload.runId} (attempt ${payload.runAttempt}) for ${payload.issueKey} ${resolvedAcId} has already been processed.`,
      });
    }

    let recorded;
    try {
      recorded = await ciWriter.recordCiVerification({
        issueKey: payload.issueKey,
        criterionId: resolvedAcId,
        status: payload.derivedStatus,
        summary: `${payload.workflowName}: ${payload.conclusion} (${payload.testReference})`,
        testSuite: payload.workflowName,
        testReference: payload.testReference,
        repository: payload.repository,
        workflowName: payload.workflowName,
        runId: payload.runId,
        runAttempt: payload.runAttempt,
        commitSha: payload.commitSha,
        ciRunUrl: payload.runUrl,
        timestamp: payload.timestamp,
      });
    } catch {
      try {
        // Release the replay guard if persisting CI evidence failed so retries can recover.
        await backend.delete(replayKey);
      } catch {
        // Keep returning a sanitized 500 response even if best-effort cleanup fails.
      }
      return jsonResponse(500, {
        error: 'INTERNAL_ERROR',
        message: 'Unable to record CI verification result.',
      });
    }

    return jsonResponse(200, {
      accepted: true,
      issueKey: recorded.issueKey,
      acId: recorded.criterionId,
      status: recorded.status,
      commitSha: recorded.commitSha,
      runUrl: recorded.ciRunUrl,
      testReference: recorded.testReference,
      timestamp: recorded.timestamp,
      verificationNote: DEFAULT_VERIFICATION_NOTE,
    });
  };
}
