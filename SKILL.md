---
name: specsync-mcp
description: Workflow skill for AI coding assistants (Claude Code, Cursor, Rovo/MCP clients) to retrieve Jira acceptance criteria via SpecSync MCP, submit honest AI self-reported verification evidence, and defer CI_VERIFIED / CI_FAILED status to independent GitHub Actions execution.
---

# SpecSync MCP Coding Assistant Skill

SpecSync MCP is a verification layer between Jira acceptance criteria, AI coding assistants, and independent GitHub Actions CI execution. As an AI coding assistant, your role is to **read specifications accurately**, **implement against every criterion**, **run local checks honestly**, and **submit self-reported evidence (`AI_REPORTED`)** without ever claiming or attempting to write independent CI verification statuses.

---

## Core Integrity Rules

1. **Always fetch the contract first:** Call `get_issue_spec_contract` before writing code or claiming requirements.
2. **Understand every criterion:** Inspect every item in `acceptanceCriteria`, its `criterionId` (for example `AC-1`), and its current `verificationStatus`, `aiEvidence`, and `ciEvidence`.
3. **Never fabricate specifications or evidence:**
   * If `hasAcceptanceCriteria` is `false`, do not invent acceptance criteria. Ask the user to add structured acceptance criteria (such as `[AC-1] ...` or an `Acceptance Criteria` list) to the Jira issue.
   * Never invent test runs, test file names, commit SHAs, or changed file paths.
4. **Never claim CI verification from local tests:** Passing tests on your local machine only supports an `AI_REPORTED` self-report. It does **not** prove `CI_VERIFIED`.
5. **Never attempt to set `CI_VERIFIED` or `CI_FAILED` via MCP:** The `submit_ac_verification` tool enforces `AI_REPORTED` and will reject any attempt to supply `CI_VERIFIED` or `CI_FAILED`. Only the HMAC-authenticated GitHub Actions Webtrigger can record CI outcomes.
6. **Explain CI outcomes accurately:**
   * `CI_VERIFIED` means the configured GitHub Actions tests passed for the recorded commit SHA; it does **not** guarantee absolute correctness or that every edge case is satisfied.
   * `CI_FAILED` means the independent CI run failed for the recorded commit SHA and must be investigated and fixed.

---

## End-to-End Workflow

### Step 1: Retrieve the Jira Specification Contract

Call `get_issue_spec_contract` with the target Jira `issueKey`:

```json
{
  "tool": "get_issue_spec_contract",
  "arguments": {
    "issueKey": "SPEC-1"
  }
}
```

Example response shape:

```json
{
  "issueKey": "SPEC-1",
  "issueSummary": "Apply promo discount and tax rounding at checkout",
  "hasAcceptanceCriteria": true,
  "criterionIds": ["AC-1", "AC-2", "AC-3"],
  "acceptanceCriteria": [
    {
      "criterionId": "AC-1",
      "description": "Apply percentage promo discount when subtotal meets minimum threshold.",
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

### Step 2: Implement & Verify Locally

1. Implement the changes required for each criterion (`AC-1`, `AC-2`, ...).
2. Run the project's test suite and type/lint checks locally.
3. Record the exact files you modified, the exact test file/command you ran, and (if committed) the Git commit SHA.

### Step 3: Submit Honest Self-Reported Evidence

For each acceptance criterion you implemented and checked locally, call `submit_ac_verification`:

```json
{
  "tool": "submit_ac_verification",
  "arguments": {
    "issueKey": "SPEC-1",
    "acId": "AC-1",
    "summary": "Implemented minimum-subtotal promo eligibility check and ran AC-1 unit tests locally (2 passed).",
    "changedFiles": "demo-app/src/orderDiscount.mjs, demo-app/test/orderDiscount.test.mjs",
    "testReference": "demo-app/test/orderDiscount.test.mjs#AC-1",
    "commitSha": "a1b2c3d"
  }
}
```

Notes on parameters:
* `issueKey`, `acId`, `summary`, and `changedFiles` are **required**.
* `changedFiles` accepts a comma-separated list or a JSON array string of real modified file paths.
* `testReference` and `commitSha` (7–40 hex characters) are **optional**; omit `commitSha` if you have not created a commit yet.
* Successful submission records `recordedStatus: "AI_REPORTED"` and leaves all existing CI evidence intact.

### Step 4: Wait for Independent GitHub Actions CI Verification

After changes are pushed or a pull request is opened against `main`:
1. GitHub Actions executes the independent test suite against the exact checked-out commit.
2. The workflow signs the raw JSON payload with HMAC-SHA256 and posts it to the SpecSync Forge Webtrigger.
3. Re-query `get_issue_spec_contract` (or check the **SpecSync Verification** Jira Issue Panel) to inspect the resulting `CI_VERIFIED` or `CI_FAILED` status, commit SHA, and GitHub Actions run link.

---

## Status Reference

| Status | Meaning | Who Can Record It |
| --- | --- | --- |
| `NOT_VERIFIED` | No AI self-report or CI run recorded yet | Default initial state |
| `AI_REPORTED` | Self-reported by an AI coding assistant after local work; awaiting independent CI | AI assistant via `submit_ac_verification` |
| `CI_VERIFIED` | Independent GitHub Actions test run passed for the recorded commit | Authenticated CI Webtrigger only |
| `CI_FAILED` | Independent GitHub Actions test run failed for the recorded commit | Authenticated CI Webtrigger only |
