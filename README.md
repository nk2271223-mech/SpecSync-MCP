# SpecSync MCP

**SpecSync MCP** is an Atlassian Forge verification layer connecting Jira acceptance criteria, MCP-compatible AI coding assistants, and independently executed GitHub Actions CI test results.

Built for **Atlassian Codegeist 2026** (targeting **Best Atlassian MCP App**), SpecSync MCP closes the trust gap between what an AI coding assistant claims it implemented and what automated CI actually verified against a specific Git commit.

---

## The Problem

AI coding assistants (such as Rovo-connected agents, Claude Code, and Cursor) frequently summarize changes as *"done"* or *"all tests pass"* based on local edits or partial checks. Meanwhile:
* Jira issues hold the source-of-truth acceptance criteria, often disconnected from the coding agent's context.
* Reviewers in Jira cannot tell whether an implementation claim came solely from an AI assistant's self-report or from independent CI execution on a real commit.

---

## What SpecSync MCP Does

SpecSync MCP establishes an explicit, auditable boundary between **AI self-reported claims** and **independent CI test results**:

1. **Contract Retrieval (`get_issue_spec_contract`):** AI coding assistants retrieve structured acceptance criteria directly from a Jira issue via Atlassian's `rovo:mcp` module.
2. **Honest AI Self-Reporting (`submit_ac_verification`):** After implementing and running local checks, the AI assistant records changed files, test references, and summary notes strictly as `AI_REPORTED`.
3. **Independent CI Execution (GitHub Actions -> Forge Webtrigger):** On push/PR, GitHub Actions checks out the exact commit, runs tests mapped to each acceptance criterion, signs the raw JSON payload with HMAC-SHA256, and delivers the result to SpecSync's Forge Webtrigger.
4. **Jira Issue Panel Visibility:** Inside Jira (`jira:issuePanel`), developers and reviewers see each criterion's status alongside visually separated **AI Self-Reported Evidence** and **Independent CI Evidence**.

---

## Architecture & Workflow

```text
Jira Issue (Structured ACs)
        │
        ├──▶ [rovo:mcp] get_issue_spec_contract ──▶ AI Coding Assistant (Claude Code / Cursor)
        │                                                   │
        │                                    implements & runs local checks
        │                                                   ▼
        ├──◀ [rovo:mcp] submit_ac_verification ◀────────────┘
        │        (AiEvidenceWriter -> AI_REPORTED only)
        │
        ├──◀ [webtrigger] ci-verification-webtrigger ◀── GitHub Actions CI (HMAC-SHA256 signed)
        │        (CiEvidenceWriter -> CI_VERIFIED / CI_FAILED)
        ▼
[Forge KVS] Separate AI (evt:ai / latest:ai) & CI (evt:ci / latest:ci) namespaces
        │
        ▼
[jira:issuePanel] SpecSync Verification UI Kit Panel
```

### Trust Boundary: `AI_REPORTED` vs `CI_VERIFIED`

| Status | Meaning | Permitted Write Path |
| --- | --- | --- |
| `NOT_VERIFIED` | Criterion synced from Jira; no AI or CI evidence recorded yet | Default initial state |
| `AI_REPORTED` | Self-reported by an AI coding assistant after local work; awaiting independent CI | `submit_ac_verification` (`AiEvidenceWriter`) |
| `CI_VERIFIED` | Independent GitHub Actions test run passed for the recorded commit | Authenticated `ci-verification-webtrigger` (`CiEvidenceWriter`) |
| `CI_FAILED` | Independent GitHub Actions test run failed for the recorded commit | Authenticated `ci-verification-webtrigger` (`CiEvidenceWriter`) |

**Key security invariants:**
* [`src/mcp/tools.ts`](./src/mcp/tools.ts) does not import or instantiate `CiEvidenceWriter`.
* Both the MCP handler and [`AiEvidenceWriter`](./src/storage/specSyncStore.ts) reject any attempt to supply `CI_VERIFIED` or `CI_FAILED`.
* [`src/ci/hmacAuth.ts`](./src/ci/hmacAuth.ts) authenticates CI requests using constant-time HMAC-SHA256 (`crypto.timingSafeEqual`) over `${timestamp}.${rawBody}` within a ±300-second window, backed by an encrypted Forge environment variable (`SPECSYNC_CI_WEBHOOK_SECRET`).
* If a newer AI report references a different commit SHA than an older CI run, [`deriveEffectiveStatus`](./src/domain/verification.ts) reverts the effective status back to `AI_REPORTED` until CI verifies the new commit, while preserving historical CI records.

---

## Technical Stack

* **Platform & Runtime:** Atlassian Forge (`nodejs24.x`, `arm64`)
* **Language:** TypeScript (strict mode)
* **MCP Integration:** Forge `rovo:mcp` + `action` modules ([`manifest.yml`](./manifest.yml))
* **Jira UI:** Forge UI Kit (`@forge/react`, `@forge/bridge`, `@forge/resolver`)
* **Persistence:** Forge Key-Value Store (`@forge/kvs`) with unique event keys (`evt:ai:...`, `evt:ci:...`), latest snapshots, and `keyPolicy: 'FAIL_IF_EXISTS'` replay guard keys (`replay:ci:...`)
* **CI Integration:** GitHub Actions + Node.js 24 (`node:crypto`, `node:test`)

---

## Installation & Configuration Overview

### 1. Forge App Setup

```bash
npm install
npm run typecheck
npm test
forge lint
```

Before live end-to-end testing in a Forge environment:

```bash
# Set the shared HMAC secret as an encrypted Forge environment variable
forge variables set --encrypt -e development SPECSYNC_CI_WEBHOOK_SECRET

# Deploy to development and install/upgrade on your Jira Cloud site
forge deploy --non-interactive -e development
forge install --non-interactive --upgrade --site <your-site>.atlassian.net --product jira -e development

# Generate the Webtrigger URL for GitHub Actions
forge webtrigger create
```

Enable the `SpecSync MCP` server tools for your site in Atlassian Administration (**Connected apps**) so MCP clients can discover `get_issue_spec_contract` and `submit_ac_verification`. See [`SKILL.md`](./SKILL.md) for AI assistant usage instructions and tool examples.

### 2. GitHub Actions Secrets & Variables

In your GitHub repository (**Settings -> Secrets and variables -> Actions**):

* **Repository Secrets (Required):**
  * `SPECSYNC_CI_WEBHOOK_URL` — Forge Webtrigger URL generated by `forge webtrigger create`
  * `SPECSYNC_CI_WEBHOOK_SECRET` — Shared HMAC-SHA256 secret matching Forge's encrypted `SPECSYNC_CI_WEBHOOK_SECRET` variable
* **Repository Variable (Recommended):**
  * `SPECSYNC_ISSUE_KEY` — Target Jira issue key (e.g., `SPEC-1`) for deterministic issue resolution on `push` and `pull_request` runs (also supports `workflow_dispatch` `issue_key` input, or PR title / branch / commit fallback when `SPECSYNC_ISSUE_KEY` is unset)

*Note on external fork pull requests:* [`.github/workflows/specsync-verification.yml`](./.github/workflows/specsync-verification.yml) continues running automated tests on external fork PRs while skipping the authenticated Webtrigger reporting step, because GitHub Actions does not expose repository secrets to fork PR workflows.

---

## Demo Application

[`demo-app/`](./demo-app) provides a self-contained checkout promo discount and tax calculator ([`demo-app/src/orderDiscount.mjs`](./demo-app/src/orderDiscount.mjs)) with automated tests ([`demo-app/test/orderDiscount.test.mjs`](./demo-app/test/orderDiscount.test.mjs)) mapped explicitly to `AC-1`, `AC-2`, and `AC-3` in [`demo-app/specsync-criteria.json`](./demo-app/specsync-criteria.json). See [`demo-app/README.md`](./demo-app/README.md) for full setup steps.

---

## Honest Limitations

* **CI verifies test execution, not absolute correctness:** `CI_VERIFIED` confirms that the configured automated tests passed for the recorded commit SHA. It does not guarantee that a requirement is completely satisfied or free of untested edge cases.
* **Forge KVS storage model:** Forge KVS provides app-scoped key-value persistence with logical separation between AI and CI namespaces—it is not cryptographically immutable. Replay protection uses single-key `keyPolicy: 'FAIL_IF_EXISTS'` (`replay:ci:<sha256>`), which is separate from `CiEvidenceWriter` writes rather than a cross-key atomic transaction.
* **Criterion pre-sync requirement:** Acceptance criteria must already exist in KVS (synced from Jira via `get_issue_spec_contract`) before CI ingestion accepts results for them (`404 CRITERION_NOT_FOUND` otherwise).
* **Live testing scope:** Local unit/integration checks validate domain rules, MCP handlers, HMAC verification, UI view-model formatting, and workflow script signing against mocked/in-memory adapters; live Jira Cloud, live `rovo:mcp`, and live GitHub Actions Webtrigger delivery require deployment and site installation.
