import {
  CiOutcomeStatus,
  isValidCommitSha,
  isValidCriterionId,
  isValidHttpsUrl,
  isValidIsoTimestamp,
  isValidIssueKey,
} from '../domain/verification';
import { SpecSyncValidationError } from '../storage/specSyncStore';

export const SUPPORTED_CI_CONCLUSIONS = [
  'success',
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
] as const;

export type SupportedCiConclusion = (typeof SUPPORTED_CI_CONCLUSIONS)[number];

export interface ValidatedCiPayload {
  issueKey: string;
  acId: string;
  commitSha: string;
  repository: string;
  workflowName: string;
  runId: string;
  runAttempt: string;
  runUrl: string;
  conclusion: SupportedCiConclusion;
  derivedStatus: CiOutcomeStatus;
  testReference: string;
  timestamp: string;
}

const REPOSITORY_PATTERN = /^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/;
const POSITIVE_ID_PATTERN = /^[1-9]\d{0,29}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRequiredNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
  maxLength = 500
): string {
  const val = obj[field];
  if (typeof val !== 'string') {
    throw new SpecSyncValidationError(`Field "${field}" must be a non-empty string.`);
  }
  const trimmed = val.trim();
  if (trimmed.length === 0) {
    throw new SpecSyncValidationError(`Field "${field}" cannot be empty.`);
  }
  if (trimmed.length > maxLength) {
    throw new SpecSyncValidationError(
      `Field "${field}" exceeds maximum length of ${maxLength} characters.`
    );
  }
  return trimmed;
}

function readPositiveIdentifier(obj: Record<string, unknown>, field: string): string {
  const raw = obj[field];
  let asString: string;

  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    asString = String(raw);
  } else if (typeof raw === 'string') {
    asString = raw.trim();
  } else {
    throw new SpecSyncValidationError(
      `Field "${field}" must be a positive integer or numeric string.`
    );
  }

  if (!POSITIVE_ID_PATTERN.test(asString)) {
    throw new SpecSyncValidationError(
      `Field "${field}" must be a positive integer identifier.`
    );
  }
  return asString;
}

export function mapConclusionToCiStatus(
  conclusion: SupportedCiConclusion
): CiOutcomeStatus {
  return conclusion === 'success' ? 'CI_VERIFIED' : 'CI_FAILED';
}

/**
 * Parses and strictly validates the raw JSON CI verification payload.
 * Never trusts caller-supplied `status`, `claimedStatus`, or `verificationStatus` fields.
 */
export function parseAndValidateCiPayload(rawBody: string): ValidatedCiPayload {
  if (!rawBody || rawBody.trim().length === 0) {
    throw new SpecSyncValidationError('Request body cannot be empty.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new SpecSyncValidationError('Malformed JSON request body.');
  }

  if (!isPlainObject(parsed)) {
    throw new SpecSyncValidationError('CI payload must be a JSON object.');
  }

  // Reject any attempt by an external caller to inject a verification status directly.
  for (const forbiddenField of ['status', 'claimedStatus', 'verificationStatus']) {
    if (parsed[forbiddenField] !== undefined) {
      throw new SpecSyncValidationError(
        `Field "${forbiddenField}" is not accepted; CI status is derived exclusively from "conclusion".`
      );
    }
  }

  const issueKey = readRequiredNonEmptyString(parsed, 'issueKey', 64).toUpperCase();
  if (!isValidIssueKey(issueKey)) {
    throw new SpecSyncValidationError(`Invalid Jira issue key: "${issueKey}".`);
  }

  const acId = readRequiredNonEmptyString(parsed, 'acId', 64);
  if (!isValidCriterionId(acId)) {
    throw new SpecSyncValidationError(`Invalid acceptance criterion ID: "${acId}".`);
  }

  const commitSha = readRequiredNonEmptyString(parsed, 'commitSha', 40).toLowerCase();
  if (!isValidCommitSha(commitSha)) {
    throw new SpecSyncValidationError(`Invalid commit SHA: "${commitSha}".`);
  }

  const repository = readRequiredNonEmptyString(parsed, 'repository', 201);
  if (!REPOSITORY_PATTERN.test(repository)) {
    throw new SpecSyncValidationError(
      `Invalid repository format "${repository}"; expected "owner/repo".`
    );
  }

  const workflowName = readRequiredNonEmptyString(parsed, 'workflowName', 200);
  const runId = readPositiveIdentifier(parsed, 'runId');
  const runAttempt = readPositiveIdentifier(parsed, 'runAttempt');

  const runUrl = readRequiredNonEmptyString(parsed, 'runUrl', 1000);
  if (!isValidHttpsUrl(runUrl)) {
    throw new SpecSyncValidationError(`Invalid HTTPS CI run URL: "${runUrl}".`);
  }

  const rawConclusion = readRequiredNonEmptyString(parsed, 'conclusion', 64).toLowerCase();
  if (
    !(SUPPORTED_CI_CONCLUSIONS as readonly string[]).includes(rawConclusion)
  ) {
    throw new SpecSyncValidationError(
      `Unsupported CI conclusion "${rawConclusion}".`
    );
  }
  const conclusion = rawConclusion as SupportedCiConclusion;

  const testReference = readRequiredNonEmptyString(parsed, 'testReference', 300);

  const timestamp = readRequiredNonEmptyString(parsed, 'timestamp', 64);
  if (!isValidIsoTimestamp(timestamp)) {
    throw new SpecSyncValidationError(`Invalid ISO-8601 timestamp: "${timestamp}".`);
  }

  return {
    issueKey,
    acId,
    commitSha,
    repository,
    workflowName,
    runId,
    runAttempt,
    runUrl,
    conclusion,
    derivedStatus: mapConclusionToCiStatus(conclusion),
    testReference,
    timestamp,
  };
}
