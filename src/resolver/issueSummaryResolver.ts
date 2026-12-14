import type { Request } from '@forge/resolver';
import { IssueVerificationSummary, isValidIssueKey } from '../domain/verification';
import { forgeJiraIssueClient, JiraIssueClient } from '../jira/jiraClient';
import {
  forgeKvsBackend,
  KvsBackend,
  VerificationQueryService,
} from '../storage/specSyncStore';

export interface GetIssueSummaryPayload {
  issueKey?: string;
}

export interface IssueSummaryResolverDependencies {
  kvsBackend?: KvsBackend;
  jiraClient?: JiraIssueClient;
}

/**
 * Builds the read-only UI resolver handler for the Jira Issue Panel.
 * Fetches KVS verification records and enriches the response with the Jira issue
 * summary (`fields.summary`) via a single user-scoped Jira request when available.
 */
export function createIssueSummaryResolverHandler(
  deps: IssueSummaryResolverDependencies = {}
) {
  const backend = deps.kvsBackend ?? forgeKvsBackend;
  const jiraClient = deps.jiraClient ?? forgeJiraIssueClient;
  const queryService = new VerificationQueryService(backend);

  return async function getIssueVerificationSummary(
    request: Request<GetIssueSummaryPayload>
  ): Promise<IssueVerificationSummary> {
    const contextIssueKey =
      typeof request.context?.extension?.issue?.key === 'string'
        ? request.context.extension.issue.key
        : undefined;
    const rawIssueKey = contextIssueKey ?? request.payload?.issueKey;

    if (!rawIssueKey || !isValidIssueKey(rawIssueKey)) {
      throw new Error('Unable to determine a valid Jira issue key from context.');
    }

    const [summary, jiraIssue] = await Promise.all([
      queryService.getIssueVerificationSummary(rawIssueKey),
      jiraClient.getIssue(rawIssueKey.trim().toUpperCase()).catch(() => undefined),
    ]);

    return {
      ...summary,
      issueSummary: jiraIssue?.summary || undefined,
    };
  };
}
