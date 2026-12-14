import api, { route } from '@forge/api';

export interface JiraIssueData {
  issueKey: string;
  summary: string;
  description: unknown;
}

export interface JiraIssueClient {
  getIssue(issueKey: string): Promise<JiraIssueData>;
}

export class JiraIssueAccessError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number
  ) {
    super(message);
    this.name = 'JiraIssueAccessError';
  }
}

/**
 * Fetches Jira issue summary and description using the invoking user's permissions
 * (`api.asUser().requestJira`).
 */
export const forgeJiraIssueClient: JiraIssueClient = {
  async getIssue(issueKey: string): Promise<JiraIssueData> {
    let response;
    try {
      response = await api
        .asUser()
        .requestJira(
          route`/rest/api/3/issue/${issueKey}?fields=summary,description`,
          {
            headers: {
              Accept: 'application/json',
            },
          }
        );
    } catch {
      throw new JiraIssueAccessError(
        `Unable to reach Jira API while retrieving issue ${issueKey}.`
      );
    }

    if (response.status === 404) {
      throw new JiraIssueAccessError(
        `Jira issue ${issueKey} was not found or is not visible to the current user.`,
        404
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new JiraIssueAccessError(
        `Current user does not have permission to read Jira issue ${issueKey}.`,
        response.status
      );
    }

    if (!response.ok) {
      throw new JiraIssueAccessError(
        `Failed to retrieve Jira issue ${issueKey} (HTTP ${response.status}).`,
        response.status
      );
    }

    const body = (await response.json()) as {
      key?: string;
      fields?: {
        summary?: string;
        description?: unknown;
      };
    };

    return {
      issueKey: typeof body.key === 'string' ? body.key : issueKey,
      summary: typeof body.fields?.summary === 'string' ? body.fields.summary : '',
      description: body.fields?.description ?? null,
    };
  },
};
