# Project record format v1

Managed Markdown starts with `---` lines enclosing metadata. Each line is `key: JSON_VALUE` (quoted strings, numbers or inline JSON arrays). This small YAML-compatible subset requires no dependencies. Do not use multiline YAML, tags, anchors or implicit date types.

Common keys: `schema: "project-records/v1"`, `kind`, `id`, `updated` (ISO date). IDs are unique. Local paths are relative; private runtime, credential, dependency and outside-project targets are disallowed. Local Markdown anchors must exist. External URLs are not fetched.

## Entry and canonical roles

`PROJECT.md` has kind `project`, a project id, named `baseline`, and root-relative `scope`, `architecture`, `roadmap`, `decisions`, `worklog` paths. Its body gives objective, constraints, last evidence date, blockers and next three actions. Runtime facts are dated observations, not indefinite claims of current process state.

`scope` may point to existing approved Markdown without metadata; preserve it unchanged. Other role kinds are `architecture`, `roadmap`, `decision-index`, `worklog`. Architecture records actual components, data boundaries and a curated folder map; label proposals. Scope identifies source-linked requirements, exclusions and change control. Roadmap owns the execution matrix; link contractual timing instead of duplicating it.

## Requirement matrix

Roadmap has one Markdown table beginning `| Requirement |`, with columns:

`Requirement | Deliverable | Implementation | Replay | Sandbox | Deployment | Acceptance | Evidence`

IDs: `R-01`, `R-02`, etc. Allowed values:

- Implementation: `unknown`, `not_started`, `partial`, `implemented`, `blocked`, `deferred`.
- Replay: `unknown`, `not_run`, `partial`, `passed`, `failed`.
- Sandbox: `unknown`, `not_run`, `sampled`, `passed`, `failed`, `blocked`.
- Deployment: `unknown`, `not_deployed`, `prepared`, `staging`, `production`.
- Acceptance: `unknown`, `pending`, `accepted`, `rejected`.

Progress claims need linked evidence. Evidence for one axis does not prove others. State coverage/limitations beside the matrix. Percentages need a named baseline, axis and denominator. Keep planned/actual dates distinct; unknown kickoff stays unknown. Record blockers, dependencies, owner when known and next acceptance gate.

## Decisions

Store decisions at `decisions/D-NNNN-short-title.md` beside the index. Additional metadata: `status`, `decision_maker`, `basis`, `decided` (ISO date or `unknown`), `recorded` (ISO date), `evidence` (array of root-relative source paths), `supersedes` (array of decision IDs).

Statuses: `proposed`, `accepted`, `observed`, `superseded`, `rejected`. Accepted needs a known decision maker and evidence; identify who authorized it. `observed` uses basis `observed_implementation`: an implemented choice without invented human approval. Proposals are open choices, not authorization. Distinguish source date from backfill date. Preserve history; correct factual errors explicitly.

Body: Decision, Reason/consequence, Source/limits. Include material alternatives when evidenced; do not invent past discussions. Index rows: `| D-0001 | accepted | [Title](decisions/D-0001-title.md) |`. IDs/statuses must match records. Historical backfill may be selective: state coverage.

## Work attribution

Monthly logs use kind `worklog`, unique IDs such as `work-202611`, and headings `## W-YYYYMMDD-NNN — Title`. Required fields, one per line:

```md
- date: 2026-11-22
- actor: ai
- tool: Codex
- model: unreported
- role: documentation
- status: completed
- evidence: [Validation](../../../validation/example.json)
```

Actors: `ai`, `human`, `unknown`. Human model: `not_applicable`; undisclosed AI model: `unreported`. Statuses: `in_progress`, `completed`, `blocked`, `recorded`. Completed/recorded entries need linked evidence. Summarize changed paths, checks, result and remaining work. Backfilled entries use the recording date and name the historical event date separately. Git revision is optional; never invent one for a non-Git workspace. Exclude hidden reasoning and chat transcripts.

## Budgets and validation

Estimated token limits (characters/4, not a tokenizer): entry 900; scope/architecture 1,800 each; roadmap 2,000; index 1,400; decision 1,500; work entry 450; monthly log 4,500. Split a full month into `YYYY-MM-part-N.md`, retain IDs and update the current pointer. Old logs are retrievable, not startup context. External scope sources are exempt from reformatting/budgets.

`validate` checks managed records, not the entire repository: schema, IDs, dates, role kinds, states, local links, evidence presence, index agreement, supersession references and budgets. It cannot prove factual truth, approval, historical completeness, current runtime behavior or compliance. `--output report.json` writes the requested JSON report. Initialization creates documentation/tool files only, refuses overwrite and preserves existing AGENTS content after the marked pointer.
