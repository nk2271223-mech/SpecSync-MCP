import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Badge,
  Box,
  Code,
  Heading,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Text,
  useProductContext,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import type {
  IssueVerificationSummary,
  VerificationStatus,
} from '../domain/verification';
import {
  buildIssuePanelViewModel,
  CI_DISCLAIMER_TEXT,
  CriterionDisplayCard,
  STATUS_META,
} from './viewModel';

const cardBoxStyle = xcss({
  backgroundColor: 'elevation.surface.raised',
  padding: 'space.200',
  borderRadius: 'radius.medium',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderColor: 'color.border',
});

const statusTileStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  padding: 'space.100',
  borderRadius: 'radius.small',
});

const aiEvidenceBoxStyle = xcss({
  backgroundColor: 'color.background.warning',
  padding: 'space.150',
  borderRadius: 'radius.small',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderColor: 'color.border.warning',
});

const aiEmptyBoxStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  padding: 'space.150',
  borderRadius: 'radius.small',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderColor: 'color.border',
});

const ciVerifiedBoxStyle = xcss({
  backgroundColor: 'color.background.success',
  padding: 'space.150',
  borderRadius: 'radius.small',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderColor: 'color.border.success',
});

const ciFailedBoxStyle = xcss({
  backgroundColor: 'color.background.danger',
  padding: 'space.150',
  borderRadius: 'radius.small',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderColor: 'color.border.danger',
});

const ciPendingBoxStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  padding: 'space.150',
  borderRadius: 'radius.small',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderColor: 'color.border',
});

function unwrapInvokeResponse<T>(response: T | { body?: T }): T {
  if (
    typeof response === 'object' &&
    response !== null &&
    'body' in response &&
    response.body !== undefined
  ) {
    return response.body;
  }
  return response as T;
}

const CriterionCard = ({ card }: { card: CriterionDisplayCard }) => {
  const ciBoxStyle =
    card.ci.outcomeStatus === 'CI_VERIFIED'
      ? ciVerifiedBoxStyle
      : card.ci.outcomeStatus === 'CI_FAILED'
        ? ciFailedBoxStyle
        : ciPendingBoxStyle;

  return (
    <Box xcss={cardBoxStyle}>
      <Stack space="space.150">
        <Inline space="space.100" alignBlock="center" spread="space-between">
          <Inline space="space.100" alignBlock="center">
            <Code>{card.criterionId}</Code>
            <Lozenge appearance={card.statusMeta.lozengeAppearance}>
              {card.statusMeta.label}
            </Lozenge>
          </Inline>
        </Inline>

        <Text>
          <Strong>{card.description}</Strong>
        </Text>

        {/* Visually distinct AI Self-Report section */}
        <Box xcss={card.ai.present ? aiEvidenceBoxStyle : aiEmptyBoxStyle}>
          <Stack space="space.075">
            <Inline space="space.100" alignBlock="center" spread="space-between">
              <Text>
                <Strong>AI Self-Reported Evidence</Strong>
              </Text>
              <Lozenge appearance={card.ai.present ? 'warning' : 'neutral'}>
                {card.ai.present ? 'AI_REPORTED' : 'NO_AI_REPORT'}
              </Lozenge>
            </Inline>

            {card.ai.present ? (
              <Stack space="space.050">
                <Text>
                  <Strong>Summary:</Strong> {card.ai.summary}
                </Text>
                <Text>
                  <Strong>Changed files:</Strong> {card.ai.changedFilesText}
                </Text>
                <Text>
                  <Strong>Test reference:</Strong> {card.ai.testReferenceText}
                </Text>
                <Inline space="space.150" shouldWrap>
                  <Text>
                    <Strong>Commit:</Strong> <Code>{card.ai.commitShaText}</Code>
                  </Text>
                  <Text>
                    <Strong>Reported at:</Strong> {card.ai.timestampText}
                  </Text>
                </Inline>
              </Stack>
            ) : (
              <Text>{card.ai.summary}</Text>
            )}
          </Stack>
        </Box>

        {/* Visually distinct Independent CI Execution section */}
        <Box xcss={ciBoxStyle}>
          <Stack space="space.075">
            <Inline space="space.100" alignBlock="center" spread="space-between">
              <Text>
                <Strong>Independent CI Evidence</Strong>
              </Text>
              <Lozenge
                appearance={
                  card.ci.outcomeStatus === 'CI_VERIFIED'
                    ? 'success'
                    : card.ci.outcomeStatus === 'CI_FAILED'
                      ? 'danger'
                      : 'neutral'
                }
              >
                {card.ci.outcomeStatus ?? 'AWAITING_CI'}
              </Lozenge>
            </Inline>

            {card.ci.present ? (
              <Stack space="space.050">
                <Text>
                  <Strong>Workflow:</Strong> {card.ci.workflowNameText}
                </Text>
                <Text>
                  <Strong>Summary:</Strong> {card.ci.summaryText}
                </Text>
                <Text>
                  <Strong>Test reference:</Strong> {card.ci.testReferenceText}
                </Text>
                <Inline space="space.150" shouldWrap>
                  <Text>
                    <Strong>Commit:</Strong> <Code>{card.ci.commitShaText}</Code>
                  </Text>
                  <Text>
                    <Strong>CI timestamp:</Strong> {card.ci.timestampText}
                  </Text>
                </Inline>
                {card.ci.runUrl && (
                  <Text>
                    <Strong>CI run:</Strong>{' '}
                    <Link href={card.ci.runUrl} openNewTab>
                      Open GitHub Actions run
                    </Link>
                  </Text>
                )}
              </Stack>
            ) : (
              <Text>{card.ci.summaryText}</Text>
            )}
          </Stack>
        </Box>
      </Stack>
    </Box>
  );
};

const App = () => {
  const productContext = useProductContext();
  const contextIssueKey =
    typeof productContext?.extension?.issue?.key === 'string'
      ? productContext.extension.issue.key
      : undefined;

  const [summary, setSummary] = useState<IssueVerificationSummary | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!contextIssueKey) {
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    invoke<IssueVerificationSummary>('getIssueVerificationSummary', {
      issueKey: contextIssueKey,
    })
      .then((result) => {
        if (!cancelled) {
          setSummary(unwrapInvokeResponse(result));
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const message =
            err instanceof Error ? err.message : 'Failed to load verification summary.';
          setError(message);
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [contextIssueKey]);

  const activeIssueKey = summary?.issueKey ?? contextIssueKey;
  const viewModel = summary ? buildIssuePanelViewModel(summary) : null;

  return (
    <Stack space="space.200">
      <Box xcss={cardBoxStyle}>
        <Stack space="space.100">
          <Inline space="space.100" alignBlock="center" spread="space-between">
            <Heading as="h2" size="medium">
              SpecSync Verification
            </Heading>
            {activeIssueKey ? (
              <Inline space="space.075" alignBlock="center">
                <Text>Issue:</Text>
                <Code>{activeIssueKey}</Code>
              </Inline>
            ) : (
              <Lozenge appearance="neutral">Resolving issue</Lozenge>
            )}
          </Inline>
          {viewModel?.issueSummary && (
            <Text>
              <Strong>{viewModel.issueSummary}</Strong>
            </Text>
          )}
          <Text>
            Separates self-reported AI claims from independently executed CI test evidence.
          </Text>
        </Stack>
      </Box>

      {loading && (
        <Inline space="space.100" alignBlock="center">
          <Spinner label="Loading verification summary" size="small" />
          <Text>Loading verification summary...</Text>
        </Inline>
      )}

      {error && (
        <SectionMessage appearance="error" title="Could not load verification state">
          <Text>{error}</Text>
        </SectionMessage>
      )}

      {!loading && !error && viewModel && (
        <Stack space="space.200">
          <Box xcss={cardBoxStyle}>
            <Stack space="space.150">
              <Inline space="space.100" alignBlock="center" spread="space-between">
                <Heading as="h3" size="small">
                  Verification Summary
                </Heading>
                <Inline space="space.075" alignBlock="center">
                  <Text>Total Criteria:</Text>
                  <Badge appearance="primary">{viewModel.counts.total}</Badge>
                </Inline>
              </Inline>

              <Inline space="space.100" shouldWrap>
                {(Object.keys(STATUS_META) as VerificationStatus[]).map((statusKey) => {
                  const meta = STATUS_META[statusKey];
                  const count = viewModel.counts[statusKey];
                  return (
                    <Box key={statusKey} xcss={statusTileStyle}>
                      <Inline space="space.075" alignBlock="center">
                        <Lozenge appearance={meta.lozengeAppearance}>{meta.label}</Lozenge>
                        <Badge appearance={meta.badgeAppearance}>{count}</Badge>
                      </Inline>
                    </Box>
                  );
                })}
              </Inline>
            </Stack>
          </Box>

          {viewModel.isEmpty ? (
            <SectionMessage
              appearance="information"
              title="No Acceptance Criteria Recorded Yet"
            >
              <Stack space="space.100">
                <Text>
                  No structured acceptance criteria or verification events have been synced for{' '}
                  <Strong>{viewModel.issueKey}</Strong> yet. Use the SpecSync MCP{' '}
                  <Code>get_issue_spec_contract</Code> tool or run the CI verification workflow
                  once criteria are defined in the issue description.
                </Text>
                <Text>{CI_DISCLAIMER_TEXT}</Text>
              </Stack>
            </SectionMessage>
          ) : (
            <Stack space="space.150">
              {viewModel.criteria.map((card) => (
                <CriterionCard key={card.criterionId} card={card} />
              ))}
              <SectionMessage appearance="information" title="Verification Scope">
                <Text>{CI_DISCLAIMER_TEXT}</Text>
              </SectionMessage>
            </Stack>
          )}
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
