import type {
  CriterionVerificationRecord,
  IssueVerificationSummary,
  VerificationStatus,
} from '../domain/verification';

export interface StatusMeta {
  label: VerificationStatus;
  lozengeAppearance: 'neutral' | 'warning' | 'success' | 'danger';
  badgeAppearance: 'neutral' | 'warning' | 'success' | 'danger';
  description: string;
}

export const STATUS_META: Record<VerificationStatus, StatusMeta> = {
  NOT_VERIFIED: {
    label: 'NOT_VERIFIED',
    lozengeAppearance: 'neutral',
    badgeAppearance: 'neutral',
    description: 'No AI self-report or independent CI execution recorded yet.',
  },
  AI_REPORTED: {
    label: 'AI_REPORTED',
    lozengeAppearance: 'warning',
    badgeAppearance: 'warning',
    description: 'Self-reported by AI assistant; not independently verified by CI.',
  },
  CI_VERIFIED: {
    label: 'CI_VERIFIED',
    lozengeAppearance: 'success',
    badgeAppearance: 'success',
    description: 'Independent CI tests passed for the recorded commit.',
  },
  CI_FAILED: {
    label: 'CI_FAILED',
    lozengeAppearance: 'danger',
    badgeAppearance: 'danger',
    description: 'Independent CI tests failed for the recorded commit.',
  },
};

export const CI_DISCLAIMER_TEXT =
  'CI verification confirms that the configured tests passed or failed for the recorded commit. It does not guarantee that a requirement is completely satisfied.';

export interface AiEvidenceDisplay {
  present: boolean;
  summary: string;
  changedFilesText: string;
  testReferenceText: string;
  commitShaText: string;
  timestampText: string;
}

export interface CiEvidenceDisplay {
  present: boolean;
  outcomeStatus?: 'CI_VERIFIED' | 'CI_FAILED';
  workflowNameText: string;
  summaryText: string;
  testReferenceText: string;
  commitShaText: string;
  runUrl?: string;
  timestampText: string;
}

export interface CriterionDisplayCard {
  criterionId: string;
  description: string;
  status: VerificationStatus;
  statusMeta: StatusMeta;
  ai: AiEvidenceDisplay;
  ci: CiEvidenceDisplay;
}

export interface IssuePanelViewModel {
  issueKey: string;
  issueSummary?: string;
  isEmpty: boolean;
  counts: IssueVerificationSummary['counts'];
  disclaimer: string;
  criteria: CriterionDisplayCard[];
}

export function formatShortSha(sha?: string): string {
  if (!sha || sha.trim().length === 0) {
    return 'Not recorded';
  }
  const trimmed = sha.trim();
  return trimmed.length > 10 ? trimmed.slice(0, 10) : trimmed;
}

export function buildCriterionDisplayCard(
  record: CriterionVerificationRecord
): CriterionDisplayCard {
  const ai = record.latestAiEvidence;
  const ci = record.latestCiEvidence;

  return {
    criterionId: record.criterion.criterionId,
    description: record.criterion.description,
    status: record.status,
    statusMeta: STATUS_META[record.status],
    ai: ai
      ? {
          present: true,
          summary: ai.summary,
          changedFilesText:
            ai.changedFiles && ai.changedFiles.length > 0
              ? ai.changedFiles.join(', ')
              : 'Not specified',
          testReferenceText: ai.testReference ?? 'Not specified',
          commitShaText: formatShortSha(ai.commitSha),
          timestampText: ai.timestamp,
        }
      : {
          present: false,
          summary: 'No AI self-report recorded.',
          changedFilesText: 'None',
          testReferenceText: 'None',
          commitShaText: 'None',
          timestampText: 'None',
        },
    ci: ci
      ? {
          present: true,
          outcomeStatus: ci.status,
          workflowNameText: ci.workflowName ?? ci.testSuite ?? 'GitHub Actions',
          summaryText: ci.summary,
          testReferenceText: ci.testReference ?? ci.testSuite ?? 'Not specified',
          commitShaText: formatShortSha(ci.commitSha),
          runUrl: ci.ciRunUrl,
          timestampText: ci.timestamp,
        }
      : {
          present: false,
          workflowNameText: 'Awaiting independent CI run',
          summaryText: 'No CI verification recorded yet.',
          testReferenceText: 'None',
          commitShaText: 'None',
          timestampText: 'None',
        },
  };
}

export function buildIssuePanelViewModel(
  summary: IssueVerificationSummary
): IssuePanelViewModel {
  return {
    issueKey: summary.issueKey,
    issueSummary: summary.issueSummary,
    isEmpty: summary.criteria.length === 0,
    counts: summary.counts,
    disclaimer: CI_DISCLAIMER_TEXT,
    criteria: summary.criteria.map(buildCriterionDisplayCard),
  };
}
