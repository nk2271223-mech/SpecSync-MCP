import Resolver from '@forge/resolver';
import { createMcpHandlers } from './mcp/tools';
import { createCiWebtriggerHandler } from './ci/ciWebtrigger';
import {
  createIssueSummaryResolverHandler,
  GetIssueSummaryPayload,
} from './resolver/issueSummaryResolver';
import type { IssueVerificationSummary } from './domain/verification';

const resolver = new Resolver();
const mcpHandlers = createMcpHandlers();
const ciWebtrigger = createCiWebtriggerHandler();
const getIssueVerificationSummaryHandler = createIssueSummaryResolverHandler();

/**
 * Returns the current SpecSync verification summary (plus Jira issue summary)
 * for the active Jira issue.
 */
resolver.define<GetIssueSummaryPayload, IssueVerificationSummary>(
  'getIssueVerificationSummary',
  getIssueVerificationSummaryHandler
);

export const handler = resolver.getDefinitions();
export const getIssueSpecContract = mcpHandlers.getIssueSpecContract;
export const submitAcVerification = mcpHandlers.submitAcVerification;
export const ciVerificationWebtrigger = ciWebtrigger;
