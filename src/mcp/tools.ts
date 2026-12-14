import {
  AiVerificationEvidence,
  CiVerificationEvidence,
  DEFAULT_VERIFICATION_NOTE,
  deriveEffectiveStatus,
  isValidCommitSha,
  isValidCriterionId,
  isValidIssueKey,
  VerificationStatus,
  VerificationStatusCounts,
} from '../domain/verification';
import { extractAcceptanceCriteria } from '../jira/acceptanceCriteria';
import {
  forgeJiraIssueClient,
  JiraIssueAccessError,
  JiraIssueClient,
} from '../jira/jiraClient';
import {
  AiEvidenceWriter,
  CriterionRepository,
  forgeKvsBackend,
  KvsBackend,
  SpecSyncPolicyError,
  SpecSyncValidationError,
  VerificationQueryService,
} from '../storage/specSyncStore';

export interface McpToolDependencies {
  kvsBackend?: KvsBackend;
  jiraClient?: JiraIssueClient;
}

export interface SpecContractCriterion {
  criterionId: string;
  description: string;
  verificationStatus: VerificationStatus;
  aiEvidence?: {
    summary: string;
    changedFiles?: string[];
    testReference?: string;
    commitSha?: string;
    timestamp: string;
    source: 'AI_MCP';
  };
  ciEvidence?: {
    status: 'CI_VERIFIED' | 'CI_FAILED';
    summary: string;
    testSuite?: string;
    passedTests?: number;
    failedTests?: number;
    commitSha: string;
    ciRunUrl: string;
    timestamp: string;
    source: 'GITHUB_ACTIONS_CI';
  };
}

export interface IssueSpecContractResult {
  issueKey: string;
  issueSummary: string;
  hasAcceptanceCriteria: boolean;
  criterionIds: string[];
  acceptanceCriteria: SpecContractCriterion[];
  counts: VerificationStatusCounts;
  verificationNote: string;
}

export interface SubmitAcVerificationResult {
  accepted: true;
  issueKey: string;
  acId: string;
  recordedStatus: 'AI_REPORTED';
  effectiveStatus: VerificationStatus;
  ciEvidencePreserved: boolean;
  aiEvidence: {
    eventId: string;
    summary: string;
    changedFiles: string[];
    testReference?: string;
    commitSha?: string;
    timestamp: string;
    source: 'AI_MCP';
  };
  verificationNote: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extracts action input arguments across Forge `action` payload shapes
 * (top-level properties, `event.inputs`, or `event.payload.inputs`).
 */
function extractActionArgs(event: unknown): Record<string, unknown> {
  if (!isPlainObject(event)) {
    return {};
  }

  if (isPlainObject(event.payload) && isPlainObject(event.payload.inputs)) {
    return event.payload.inputs;
  }

  if (isPlainObject(event.inputs)) {
    return event.inputs;
  }

  return event;
}

function readOptionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new SpecSyncValidationError(`Field "${key}" must be a string.`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readRequiredString(args: Record<string, unknown>, key: string): string {
  const value = readOptionalString(args, key);
  if (!value) {
    throw new SpecSyncValidationError(`Missing required field "${key}".`);
  }
  return value;
}

function parseChangedFiles(rawValue: unknown): string[] {
  if (Array.isArray(rawValue)) {
    const cleaned = rawValue
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (cleaned.length === 0) {
      throw new SpecSyncValidationError(
        'Field "changedFiles" must include at least one non-empty file path.'
      );
    }
    return cleaned;
  }

  if (typeof rawValue !== 'string') {
    throw new SpecSyncValidationError('Missing required field "changedFiles".');
  }

  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new SpecSyncValidationError('Missing required field "changedFiles".');
  }

  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parseChangedFiles(parsed);
      }
    } catch {
      // Fall through to delimiter splitting if not valid JSON.
    }
  }

  const files = trimmed
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  if (files.length === 0) {
    throw new SpecSyncValidationError(
      'Field "changedFiles" must include at least one non-empty file path.'
    );
  }

  return files;
}

function sanitizeAiEvidence(
  evidence?: AiVerificationEvidence
): SpecContractCriterion['aiEvidence'] {
  if (!evidence) {
    return undefined;
  }
  return {
    summary: evidence.summary,
    changedFiles: evidence.changedFiles,
    testReference: evidence.testReference,
    commitSha: evidence.commitSha,
    timestamp: evidence.timestamp,
    source: 'AI_MCP',
  };
}

function sanitizeCiEvidence(
  evidence?: CiVerificationEvidence
): SpecContractCriterion['ciEvidence'] {
  if (!evidence) {
    return undefined;
  }
  return {
    status: evidence.status,
    summary: evidence.summary,
    testSuite: evidence.testSuite,
    passedTests: evidence.passedTests,
    failedTests: evidence.failedTests,
    commitSha: evidence.commitSha,
    ciRunUrl: evidence.ciRunUrl,
    timestamp: evidence.timestamp,
    source: 'GITHUB_ACTIONS_CI',
  };
}

/**
 * Rejects any attempt by an MCP/AI caller to supply a forbidden verification status.
 * Only `CI`-authenticated pipelines may write `CI_VERIFIED` or `CI_FAILED`.
 */
function rejectUntrustedStatusFields(
  event: unknown,
  args: Record<string, unknown>
): void {
  const candidates: Record<string, unknown>[] = [args];
  if (isPlainObject(event) && event !== args) {
    candidates.push(event);
  }

  for (const container of candidates) {
    for (const field of ['status', 'claimedStatus', 'verificationStatus']) {
      const value = container[field];
      if (value === undefined || value === null) {
        continue;
      }
      if (value !== 'AI_REPORTED') {
        throw new SpecSyncPolicyError(
          `MCP tools cannot assign verification status "${String(value)}". AI reports are always recorded as "AI_REPORTED".`
        );
      }
    }
  }
}

/**
 * Creates the two Rovo MCP action handlers with strict separation from `CiEvidenceWriter`.
 * Note: `CiEvidenceWriter` is intentionally never imported or accessible in this module.
 */
export function createMcpHandlers(deps: McpToolDependencies = {}) {
  const backend = deps.kvsBackend ?? forgeKvsBackend;
  const jiraClient = deps.jiraClient ?? forgeJiraIssueClient;

  const criterionRepo = new CriterionRepository(backend);
  const aiWriter = new AiEvidenceWriter(backend);
  const queryService = new VerificationQueryService(backend);

  async function getIssueSpecContract(event: unknown): Promise<IssueSpecContractResult> {
    const args = extractActionArgs(event);
    const rawIssueKey = readRequiredString(args, 'issueKey').toUpperCase();

    if (!isValidIssueKey(rawIssueKey)) {
      throw new SpecSyncValidationError(`Invalid Jira issue key: "${rawIssueKey}".`);
    }

    const issue = await jiraClient.getIssue(rawIssueKey);
    const extracted = extractAcceptanceCriteria(issue.description);

    // Sync extracted Jira acceptance criteria definitions into KVS while preserving
    // all existing AI and CI verification evidence records.
    for (const criterion of extracted) {
      await criterionRepo.upsertCriterion({
        issueKey: issue.issueKey,
        criterionId: criterion.criterionId,
        description: criterion.description,
      });
    }

    const summary = await queryService.getIssueVerificationSummary(issue.issueKey);

    const acceptanceCriteria: SpecContractCriterion[] = summary.criteria.map((record) => ({
      criterionId: record.criterion.criterionId,
      description: record.criterion.description,
      verificationStatus: record.status,
      aiEvidence: sanitizeAiEvidence(record.latestAiEvidence),
      ciEvidence: sanitizeCiEvidence(record.latestCiEvidence),
    }));

    return {
      issueKey: summary.issueKey,
      issueSummary: issue.summary,
      hasAcceptanceCriteria: acceptanceCriteria.length > 0,
      criterionIds: acceptanceCriteria.map((item) => item.criterionId),
      acceptanceCriteria,
      counts: summary.counts,
      verificationNote: DEFAULT_VERIFICATION_NOTE,
    };
  }

  async function submitAcVerification(event: unknown): Promise<SubmitAcVerificationResult> {
    const args = extractActionArgs(event);
    rejectUntrustedStatusFields(event, args);

    const issueKey = readRequiredString(args, 'issueKey').toUpperCase();
    if (!isValidIssueKey(issueKey)) {
      throw new SpecSyncValidationError(`Invalid Jira issue key: "${issueKey}".`);
    }

    const rawAcId = readRequiredString(args, 'acId');
    if (!isValidCriterionId(rawAcId)) {
      throw new SpecSyncValidationError(`Invalid acceptance criterion ID: "${rawAcId}".`);
    }

    const summaryText = readRequiredString(args, 'summary');
    const changedFiles = parseChangedFiles(args.changedFiles);
    const testReference = readOptionalString(args, 'testReference');
    const commitSha = readOptionalString(args, 'commitSha');

    if (commitSha !== undefined && !isValidCommitSha(commitSha)) {
      throw new SpecSyncValidationError(`Invalid commit SHA: "${commitSha}".`);
    }

    // Confirm the acceptance criterion already exists before accepting evidence.
    let existingCriterion = await criterionRepo.getCriterion(issueKey, rawAcId);
    let resolvedAcId = rawAcId;
    if (!existingCriterion && rawAcId.toUpperCase() !== rawAcId) {
      const upperAcId = rawAcId.toUpperCase();
      existingCriterion = await criterionRepo.getCriterion(issueKey, upperAcId);
      if (existingCriterion) {
        resolvedAcId = upperAcId;
      }
    }

    if (!existingCriterion) {
      throw new SpecSyncValidationError(
        `Acceptance criterion "${rawAcId}" was not found for issue ${issueKey}. Run get_issue_spec_contract first or ensure the criterion exists in Jira.`
      );
    }

    const recordedAi = await aiWriter.recordAiEvidence({
      issueKey,
      criterionId: resolvedAcId,
      summary: summaryText,
      changedFiles,
      testReference,
      commitSha,
    });

    const currentSummary = await queryService.getIssueVerificationSummary(issueKey);
    const matchedRecord = currentSummary.criteria.find(
      (item) => item.criterion.criterionId === resolvedAcId
    );
    const effectiveStatus = deriveEffectiveStatus(
      recordedAi,
      matchedRecord?.latestCiEvidence
    );

    return {
      accepted: true,
      issueKey,
      acId: resolvedAcId,
      recordedStatus: 'AI_REPORTED',
      effectiveStatus,
      ciEvidencePreserved: Boolean(matchedRecord?.latestCiEvidence),
      aiEvidence: {
        eventId: recordedAi.eventId,
        summary: recordedAi.summary,
        changedFiles: recordedAi.changedFiles ?? changedFiles,
        testReference: recordedAi.testReference,
        commitSha: recordedAi.commitSha,
        timestamp: recordedAi.timestamp,
        source: 'AI_MCP',
      },
      verificationNote: DEFAULT_VERIFICATION_NOTE,
    };
  }

  return {
    getIssueSpecContract,
    submitAcVerification,
  };
}

export { JiraIssueAccessError };
