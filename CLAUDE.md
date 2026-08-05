# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

The import above carries the repo's runtime rules, verification commands, per-file
ownership, tool/schema rules, DB guidance, and testing guidance. Read it — this
file only adds what it doesn't cover.

## Running a subset of tests

```bash
bun test tests/tools/review-handlers.test.ts   # one file
bun test --test-name-pattern "re-review"       # one test by name (regex)
bun test tests/db                              # one directory
```

## Request path

Every tool call goes: MCP stdio → Zod schema in `src/schemas/index.ts` → handler in
`src/tools/*.ts` → `resolveProjectId()` → `getGitLabClient()` → GitLab REST.

`resolveProjectId()` falls back explicit → `default_project_id` setting → `GITLAB_PROJECT_ID`.
Don't treat a configured default as a safety net: MR IIDs are per-project, so a call that
omits `project_id` resolves against the default and usually finds a real, unrelated MR
there. Failing loudly with no default beats resolving to the wrong project.
Review-session tools additionally read/write SQLite via `getQueries()`.

Handlers return `{ content: [{ type: 'text', text: JSON.stringify(x, null, 2) }] }` —
JSON-as-text, never structured content. Match that shape in new tools.

Tool invocation logging is a monkey-patch of `server.registerTool` in
`src/tools/index.ts`; handlers must not log start/end/error themselves.

## Behavior that spans files

- **MR lookup by branch.** Read tools accept `mr_iid` *or* `source_branch`
  (`MrLookupSchema`). The either/or is enforced in the handler by `resolveMrIid()`,
  not the schema — see the `.refine()` prohibition in AGENTS.md.
- **Enrichment never fails the call.** `get_merge_request` wraps optional data in
  `safeEnrich()`, yielding `{ available, data }` or `{ available: false, unavailable_reason }`.
  Approvals come from either the Premium `approval_state` endpoint (rule-based) or the
  Free `/approvals` endpoint (flat); `buildApprovalSummary()` normalizes both.
- **`get_mr_diff` drops `generated_file` diffs** unless `include_generated: true`, on top
  of caller-supplied `exclude_patterns`.
- **`requestMergeRequestChanges()` is the only GraphQL call** in `src/gitlab/client.ts`;
  REST does not expose reviewer state.
- **`getJobTrace()` is the only text response.** `request()` takes a `responseType`
  parameter for it — everything else parses JSON. The `get_job_trace` tool returns only
  the tail (default 200 lines, ANSI stripped) because traces run to megabytes.
- **`get_pipeline_jobs` accepts `pipeline_id` or `mr_iid`**, resolved by
  `resolvePipelineId()` in the handler (same either/or pattern as `resolveMrIid()`), and
  projects jobs down to review-relevant fields — raw job objects embed the full commit,
  pipeline, and user records.

## Review session lifecycle

`in_progress` and `pending_changes` are *active* (writable); `approved`,
`requested_changes`, and `closed` are terminal history.

- `add_review_comment` and `complete_review` call `assertActiveReviewSession()` and throw
  on terminal sessions.
- Posting any comment flips the session to `pending_changes`.
- `start_review` resumes an active session if one exists; otherwise it creates a fresh
  `in_progress` session seeded with the prior session's `head_sha` as `previous_head_sha`,
  and returns the old one under `previous_session` / `previous_review`. That SHA pair is
  what drives `has_new_commits` and `get_mr_changes_since`.
- `enrichReviewItems()` is not read-only: it cross-references GitLab discussions and
  writes resolution status back to the local DB.
- **`add_review_comment` requires `position`.** Without it GitLab posts an MR-level
  discussion rather than an inline comment, and a posted note can only be removed with
  `delete_merge_request_note`. `file_path`/`line_number` are local bookkeeping and do not
  create a position, so `assertInlinePosition()` rejects the call before anything reaches
  GitLab. `delete_merge_request_note` also drops the tracked item, so a retracted comment
  stops counting toward author patterns — and it deletes locally only after GitLab confirms.
- **Per-author patterns.** Sessions store the MR `author_username`; review items store a
  `category` from the closed `REVIEW_CATEGORIES` set. `start_review` runs
  `getAuthorPatterns()` — a GROUP BY over that author's *past* sessions — and returns
  `author_patterns` plus a `hint` string. Categories are a fixed enum on purpose: free-form
  labels would never aggregate. The current session is excluded so a review never cites
  itself, and a category needs 2+ occurrences to count as a habit.
- `complete_review` performs GitLab side effects (summary note, labels, request-changes,
  approve) *before* updating the local status, and silently skips `approve` unless
  `status === 'approved'` (reported as `approve_skipped`).

## Singletons

`getGitLabClient()` / `resetGitLabClient()` and `initDatabase()` / `getQueries()` /
`closeDatabase()` are module-level singletons. Tests that touch either must reset it, or
state leaks across files.
