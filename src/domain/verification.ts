/**
 * Core verification domain types and validation invariants for SpecSync MCP.
 *
 * Trust boundary:
 * - AI coding assistants may only submit self-reported evidence (`AI_REPORTED`).
 * - Only independent CI execution (wired in a later milestone via an authenticated
 *   Webtrigger) may record `CI_VERIFIED` or `CI_FAILED`.
 * - CI verification reflects automated check outcomes for a commit and never proves
 *   absolute correctness.
 */

export const VERIFICATION_STATUSES = [
  'NOT_VERIFIED',
  'AI_REPORTED',
  'CI_VERIFIED',
  'CI_FAILED',
] as const;

export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

/**
 * Statuses that an AI/MCP caller is permitted to record.
 * `CI_VERIFIED` and `CI_FAILED` are intentionally excluded at the type level.
 */
export type AiClaimedStatus = 'AI_REPORTED';

/**
 * Statuses that only an authenticated CI pipeline path is permitted to record.
 */
export type CiOutcomeStatus = 'CI_VERIFIED' | 'CI_FAILED';

export type EvidenceSource = 'AI_MCP' | 'GITHUB_ACTIONS_CI';

export interface AcceptanceCriterionDefinition {
  issueKey: string;
  criterionId: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiVerificationEvidence {
  eventId: string;
  issueKey: string;
  criterionId: string;
  claimedStatus: AiClaimedStatus;
  summary: string;
  details?: string;
  changedFiles?: string[];
  testReference?: string;
  commitSha?: string;
  timestamp: string;
  source: 'AI_MCP';
}

export interface CiVerificationEvidence {
  eventId: string;
  issueKey: string;
  criterionId: string;
  status: CiOutcomeStatus;
  summary: string;
  testSuite?: string;
  testReference?: string;
  repository?: string;
  workflowName?: string;
  runId?: string;
  runAttempt?: string;
  passedTests?: number;
  failedTests?: number;
  commitSha: string;
  ciRunUrl: string;
  timestamp: string;
  source: 'GITHUB_ACTIONS_CI';
}

export interface CriterionVerificationRecord {
  criterion: AcceptanceCriterionDefinition;
  status: VerificationStatus;
  latestAiEvidence?: AiVerificationEvidence;
  latestCiEvidence?: CiVerificationEvidence;
}

export interface VerificationStatusCounts {
  NOT_VERIFIED: number;
  AI_REPORTED: number;
  CI_VERIFIED: number;
  CI_FAILED: number;
  total: number;
}

export interface IssueVerificationSummary {
  issueKey: string;
  issueSummary?: string;
  criteria: CriterionVerificationRecord[];
  counts: VerificationStatusCounts;
  isPlaceholder: boolean;
  verificationNote: string;
}

export const DEFAULT_VERIFICATION_NOTE =
  'CI verification confirms that the configured tests passed or failed for the recorded commit. It does not guarantee that a requirement is completely satisfied.';

const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;
const CRITERION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const COMMIT_SHA_PATTERN = /^[0-9a-fA-F]{7,40}$/;

export function isValidIssueKey(value: string): boolean {
  return ISSUE_KEY_PATTERN.test(value.trim());
}

export function isValidCriterionId(value: string): boolean {
  return CRITERION_ID_PATTERN.test(value.trim());
}

export function isValidCommitSha(value: string): boolean {
  return COMMIT_SHA_PATTERN.test(value.trim());
}

export function isValidHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isValidIsoTimestamp(value: string): boolean {
  if (!value || Number.isNaN(Date.parse(value))) {
    return false;
  }
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value);
}

/**
 * Computes the effective verification status from separate AI and CI evidence records.
 *
 * Rules:
 * - No AI and no CI evidence -> `NOT_VERIFIED`
 * - Only AI evidence -> `AI_REPORTED`
 * - CI evidence present -> `CI_VERIFIED` or `CI_FAILED`, unless a strictly newer
 *   AI submission omits a commit SHA or references a different commit SHA (indicating
 *   new or uncommitted changes not yet checked by CI), in which case status reverts to
 *   `AI_REPORTED`.
 */
export function deriveEffectiveStatus(
  latestAiEvidence?: AiVerificationEvidence,
  latestCiEvidence?: CiVerificationEvidence
): VerificationStatus {
  if (!latestCiEvidence) {
    return latestAiEvidence ? 'AI_REPORTED' : 'NOT_VERIFIED';
  }

  if (latestAiEvidence) {
    const aiTime = Date.parse(latestAiEvidence.timestamp);
    const ciTime = Date.parse(latestCiEvidence.timestamp);
    // Treat undefined or blank commitSha on newer AI evidence as unverified changes.
    const aiCommit = latestAiEvidence.commitSha?.trim().toLowerCase() || undefined;
    const ciCommit = latestCiEvidence.commitSha.trim().toLowerCase();

    if (
      !Number.isNaN(aiTime) &&
      !Number.isNaN(ciTime) &&
      aiTime > ciTime &&
      (aiCommit === undefined || aiCommit !== ciCommit)
    ) {
      return 'AI_REPORTED';
    }
  }

  return latestCiEvidence.status;
}

export function countVerificationStatuses(
  records: readonly CriterionVerificationRecord[]
): VerificationStatusCounts {
  const counts: VerificationStatusCounts = {
    NOT_VERIFIED: 0,
    AI_REPORTED: 0,
    CI_VERIFIED: 0,
    CI_FAILED: 0,
    total: records.length,
  };

  for (const record of records) {
    counts[record.status] += 1;
  }

  return counts;
}
