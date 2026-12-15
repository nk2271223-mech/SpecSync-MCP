---
name: specsync-mcp
description: Workflow skill for AI coding assistants (Claude Code, Cursor, Rovo/MCP clients) to retrieve and sync Jira acceptance criteria via SpecSync MCP, submit honest AI_REPORTED verification evidence, and verify independent GitHub Actions CI_VERIFIED / CI_FAILED outcomes.
---

# SpecSync MCP Coding Assistant Skill

SpecSync MCP is a verification layer between Jira acceptance criteria, AI coding assistants, and independent GitHub Actions CI execution. As an AI coding assistant, your role is to **sync and read specifications accurately**, **implement against every criterion**, **run local checks honestly**, **submit self-reported evidence (`AI_REPORTED`)**, and **verify independent CI outcomes (`CI_VERIFIED` / `CI_FAILED`)** without ever claiming or attempting to write CI statuses yourself.

---

## Core Integrity Rules

1. **Always fetch and sync the contract first:** Call `get_issue_spec_contract` (or its environment-suffixed name in dev/staging) before writing code, claiming requirements, or triggering CI. This extracts structured criteria from Jira and stores them in Forge KVS so both `submit_ac_verification` and GitHub Actions CI can record evidence against them.
2. **Understand every criterion:** Inspect every item in `acceptanceCriteria`, its `criterionId` (for example `AC-1`), and its current `verificationStatus`, `aiEvidence`, and `ciEvidence`.
3. **Never fabricate specifications or evidence:**
   * If `hasAcceptanceCriteria` is `false`, do not invent acceptance criteria. Ask the user to add structured acceptance criteria to the Jira issue description (supported formats: `[AC-1] ...`, `AC-1: ...`, `AC-1 - ...`, or bullet/numbered/task-list items beneath an `Acceptance Criteria` heading).
   * Never invent test runs, test file names, changed file paths, or commit SHAs.
4. **Never claim CI verification from local tests:** Passing tests on your local machine only supports an `AI_REPORTED` self-report. It does **not** prove `CI_VERIFIED`.
5. **Never attempt to set `CI_VERIFIED` or `CI_FAILED` via MCP:** The `submit_ac_verification` tool enforces `recordedStatus: "AI_REPORTED"` and rejects any `status`, `claimedStatus`, or `verificationStatus` value other than `"AI_REPORTED"`. Only the HMAC-authenticated GitHub Actions Webtrigger can record CI outcomes.
6. **Use full 40-character commit SHAs for committed work:** Always retrieve the exact 40-character SHA using `git rev-parse HEAD`. Never fabricate or shorten a commit SHA (for example, do not pass a 7-character prefix when matching against CI).
7. **Explain CI outcomes accurately:**
   * `CI_VERIFIED` means the configured GitHub Actions tests passed for the recorded commit SHA; it does **not** guarantee absolute correctness or that every edge case is satisfied.
   * `CI_FAILED` means the independent CI run failed for the recorded commit SHA and must be investigated and fixed.

---

## MCP Connection, Environment Naming, and Authentication

### Environment-Suffixed Tool Names
Atlassian Forge exposes Rovo MCP action tools with an environment suffix in non-production environments:

| Forge Environment | Contract Retrieval Tool | AI Verification Tool |
| --- | --- | --- |
| `production` | `get_issue_spec_contract` | `submit_ac_verification` |
| `staging` | `get_issue_spec_contract_staging` | `submit_ac_verification_staging` |
| `development` | `get_issue_spec_contract_development` | `submit_ac_verification_development` |

Use the exact tool names discovered in your active MCP session.

### Connecting and Authenticating
1. **Site enablement:** A Jira/Atlassian administrator must deploy and install SpecSync MCP on the Jira site and enable the **SpecSync MCP** server tools in Atlassian Administration (**Connected apps**).
2. **Client connection:** Connect your MCP-compatible coding assistant (Claude Code, Cursor, VS Code, Antigravity, or other Rovo MCP client) to your Atlassian site's MCP integration so it discovers the `SpecSync MCP` tools.
3. **User-scoped Jira OAuth consent:** `get_issue_spec_contract` reads Jira issues via `api.asUser().requestJira(...)`. On first use for a user/site, Atlassian may require the user to complete the app authorization consent prompt before Jira API calls succeed (see Troubleshooting for `NEEDS_AUTHENTICATION_ERR`).

---

## End-to-End Workflow

### Step 1: Retrieve and Sync the Jira Specification Contract (Mandatory First Step)

Call `get_issue_spec_contract` (or `get_issue_spec_contract_development` in `development`) with the target Jira `issueKey`:

```json
{
  "issueKey": "CLSD-6"
}
```

Why this step is mandatory:
* It fetches the Jira issue's `summary` and `description` and parses structured acceptance criteria.
* It **syncs those criteria into SpecSync's Forge KVS store** while preserving any existing AI and CI evidence. If you skip this step, both `submit_ac_verification` and GitHub Actions CI delivery will fail because the criteria do not exist in KVS yet.

Example initial response (`NOT_VERIFIED`):

```json
{
  "issueKey": "CLSD-6",
  "issueSummary": "Implement checkout promo discount and tax rounding calculator",
  "hasAcceptanceCriteria": true,
  "criterionIds": ["AC-1", "AC-2", "AC-3"],
  "acceptanceCriteria": [
    {
      "criterionId": "AC-1",
      "description": "Apply a percentage promo discount when subtotal meets the promo minimum threshold, and support checkout without a promo code.",
      "verificationStatus": "NOT_VERIFIED"
    }
  ],
  "counts": {
    "NOT_VERIFIED": 3,
    "AI_REPORTED": 0,
    "CI_VERIFIED": 0,
    "CI_FAILED": 0,
    "total": 3
  },
  "verificationNote": "CI verification confirms that the configured tests passed or failed for the recorded commit. It does not guarantee that a requirement is completely satisfied."
}
```

### Step 2: Implement Changes Against Every Criterion

1. Map your implementation and tests explicitly to every `criterionId` (`AC-1`, `AC-2`, ...).
2. Check whether criterion-to-test mappings (such as `demo-app/specsync-criteria.json`) exist in the repository and ensure tests are mapped cleanly.
3. Preserve all existing passing behavior while implementing missing logic or edge-case coverage.

### Step 3: Run Relevant Local Tests and Checks

1. Run criterion-filtered tests (when supported) and the full relevant test suite, plus any typecheck or lint checks.
2. Record the exact file paths you modified, the exact test file/command/reference you ran, and the exact pass/fail counts observed.

### Step 4: Commit Changes and Submit `AI_REPORTED` Evidence

Whenever possible, commit your verified changes **before** calling `submit_ac_verification` so you can record the exact pushed commit SHA:

```bash
git rev-parse HEAD
```

Example `submit_ac_verification` (or `submit_ac_verification_development`) payload:

```json
{
  "issueKey": "CLSD-6",
  "acId": "AC-1",
  "summary": "Verified percentage promo discount, case-insensitive normalization, minimum threshold check, and no-promo fallback. Both AC-1 tests passed (2/2) and the full demo-app suite passed (11/11).",
  "changedFiles": "demo-app/src/orderDiscount.mjs,demo-app/test/orderDiscount.test.mjs",
  "testReference": "demo-app/test/orderDiscount.test.mjs#AC-1",
  "commitSha": "59a91b23fe6c50a93ea3bacafb316c014d6feaab"
}
```

Parameter rules (enforced by schema with `additionalProperties: false`):
* **Required:** `issueKey`, `acId`, `summary`, `changedFiles` (comma-separated string or JSON array string of modified file paths).
* **Optional:** `testReference`, `commitSha` (7–40 hex chars in schema validation, **always supply the full 40-character SHA from `git rev-parse HEAD` when a commit exists**, or omit `commitSha` if reporting pre-commit before committing).
* **Do not send** `status`, `claimedStatus`, or `verificationStatus`—the tool always records `recordedStatus: "AI_REPORTED"` and preserves any existing `ciEvidence`.

#### Commit SHA Matching Rule (Critical)
SpecSync's `deriveEffectiveStatus` checks exact string equality (case-insensitive) between `aiEvidence.commitSha` and `ciEvidence.commitSha` whenever an AI report is newer than a CI report:
* GitHub Actions always records the **full 40-character `GITHUB_SHA`**.
* If your `AI_REPORTED` submission uses a **short 7-character SHA** (or an older/different SHA) after CI ran—or if you amend/add a new commit without re-submitting—`aiEvidence.commitSha !== ciEvidence.commitSha`, and `effectiveStatus` reverts to **`AI_REPORTED`** until CI verifies the new commit or AI evidence is submitted for the exact 40-character CI commit SHA.

### Step 5: Push and Wait for Independent GitHub Actions CI Verification

1. Push your commit(s) (or open/update a pull request targeting `main`) so `.github/workflows/specsync-verification.yml` runs on GitHub Actions.
2. Ensure the workflow can resolve the Jira issue key (`SPECSYNC_ISSUE_KEY` repository variable, `workflow_dispatch` `issue_key` input, PR title, branch name, or commit message).
3. GitHub Actions checks out `github.sha`, runs the independent test suite per criterion, signs the payload with HMAC-SHA256, and delivers the real test outcome (`CI_VERIFIED` or `CI_FAILED`) to SpecSync's Forge Webtrigger.

### Step 6: Retrieve Updated Verification Status and Inspect Evidence

After the GitHub Actions workflow completes, call `get_issue_spec_contract` again with `{ "issueKey": "CLSD-6" }` and inspect each item in `acceptanceCriteria`:
* **`verificationStatus`**: Effective status (`NOT_VERIFIED`, `AI_REPORTED`, `CI_VERIFIED`, or `CI_FAILED`).
* **`aiEvidence`**: Self-reported AI claim (`summary`, `changedFiles`, `testReference`, `commitSha`, `timestamp`, `source: "AI_MCP"`).
* **`ciEvidence`**: Independent CI execution record (`status`, `summary`, `testSuite`, `passedTests`/`failedTests`, `commitSha`, `ciRunUrl`, `timestamp`, `source: "GITHUB_ACTIONS_CI"`).

Example post-CI response showing separated `aiEvidence` and `ciEvidence`:

```json
{
  "issueKey": "CLSD-6",
  "issueSummary": "Implement checkout promo discount and tax rounding calculator",
  "hasAcceptanceCriteria": true,
  "criterionIds": ["AC-1", "AC-2", "AC-3"],
  "acceptanceCriteria": [
    {
      "criterionId": "AC-1",
      "description": "Apply a percentage promo discount when subtotal meets the promo minimum threshold, and support checkout without a promo code.",
      "verificationStatus": "CI_VERIFIED",
      "aiEvidence": {
        "summary": "Verified percentage promo discount, case-insensitive normalization, minimum threshold check, and no-promo fallback. Both AC-1 tests passed (2/2) and the full demo-app suite passed (11/11).",
        "changedFiles": [
          "demo-app/src/orderDiscount.mjs",
          "demo-app/test/orderDiscount.test.mjs"
        ],
        "testReference": "demo-app/test/orderDiscount.test.mjs#AC-1",
        "commitSha": "59a91b23fe6c50a93ea3bacafb316c014d6feaab",
        "timestamp": "2026-12-14T18:19:15.135Z",
        "source": "AI_MCP"
      },
      "ciEvidence": {
        "status": "CI_VERIFIED",
        "summary": "SpecSync CI Verification: success (demo-app/test/orderDiscount.test.mjs#AC-1)",
        "testSuite": "SpecSync CI Verification",
        "commitSha": "59a91b23fe6c50a93ea3bacafb316c014d6feaab",
        "ciRunUrl": "https://github.com/owner/repo/actions/runs/1234567890",
        "timestamp": "2026-12-14T18:17:24.471Z",
        "source": "GITHUB_ACTIONS_CI"
      }
    }
  ],
  "counts": {
    "NOT_VERIFIED": 0,
    "AI_REPORTED": 0,
    "CI_VERIFIED": 3,
    "CI_FAILED": 0,
    "total": 3
  },
  "verificationNote": "CI verification confirms that the configured tests passed or failed for the recorded commit. It does not guarantee that a requirement is completely satisfied."
}
```

#### Handling `CI_FAILED` and Commit SHA Mismatches
* **If `verificationStatus` is `CI_FAILED`:**
  1. Open `ciEvidence.ciRunUrl` (or inspect CI logs) to identify the failing tests for `ciEvidence.commitSha`.
  2. Fix the implementation or test defect locally and re-run the affected and full test suites.
  3. Commit the fix, get the new full 40-character SHA with `git rev-parse HEAD`, submit updated `AI_REPORTED` evidence via `submit_ac_verification`, push, and re-check `get_issue_spec_contract` after CI finishes.
* **If `verificationStatus` shows `AI_REPORTED` even though `ciEvidence.status` is `CI_VERIFIED`:**
  * Compare `aiEvidence.commitSha` and `ciEvidence.commitSha`. If `aiEvidence` is newer and has a different (or shortened 7-char) SHA, the current commit has not been matched against CI yet. Ensure the latest commit is pushed to trigger CI, and align `aiEvidence.commitSha` with the full 40-character SHA tested by CI.

---

## Troubleshooting

| Symptom / Error | Cause | Resolution |
| --- | --- | --- |
| `404 CRITERION_NOT_FOUND` (from CI Webtrigger) or `Acceptance criterion "..." was not found` (from `submit_ac_verification`) | Criteria for that `issueKey` were never synced into Forge KVS, or the criterion ID does not exist in Jira. | Call `get_issue_spec_contract` for the `issueKey` first. If `hasAcceptanceCriteria` is `false`, add structured `AC-1`, `AC-2`, ... items to the Jira issue description and call `get_issue_spec_contract` again before re-running CI or `submit_ac_verification`. |
| `NEEDS_AUTHENTICATION_ERR` (HTTP `401` from `get_issue_spec_contract`) | The Forge app uses `api.asUser().requestJira(...)`, and the current user has not completed Atlassian OAuth consent for SpecSync on the Jira site. | Prompt the user to authorize/connect the SpecSync Forge app in Jira or via the Atlassian consent prompt, then retry `get_issue_spec_contract`. |
| `SpecSync Verification` panel not visible on a Jira issue | `jira:issuePanel` is hidden by default until opened, requires **Edit Issues** permission on the work item, and does not appear in Jira's top **Apps** bar or the JSM Customer Portal. | Open the issue in the internal **new issue view** (`/browse/<ISSUE-KEY>`), click **`+ Add`** / **`Apps`** / **`•••`** beneath the issue title, and select **`SpecSync Verification`** (Jira Admins can choose **`•••` -> `Show for all work items`**). |
| `effectiveStatus` stays `AI_REPORTED` after `CI_VERIFIED` | `aiEvidence.commitSha` was submitted after `ciEvidence.timestamp` with a non-matching (or truncated 7-char) SHA. | Always pass the full 40-character SHA from `git rev-parse HEAD` and push that exact commit so CI verifies the same SHA. |

---

## Status Reference

| Status | Meaning | Who Can Record It |
| --- | --- | --- |
| `NOT_VERIFIED` | No AI self-report or CI run recorded yet | Default initial state |
| `AI_REPORTED` | Self-reported by an AI coding assistant after local work; awaiting independent CI | AI assistant via `submit_ac_verification` |
| `CI_VERIFIED` | Independent GitHub Actions test run passed for the recorded commit | Authenticated CI Webtrigger only |
| `CI_FAILED` | Independent GitHub Actions test run failed for the recorded commit | Authenticated CI Webtrigger only |
