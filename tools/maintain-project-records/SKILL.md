---
name: maintain-project-records
description: Create or maintain concise project status, scope, architecture, decision and contributor records from evidence. Use for cross-LLM project handoffs and documentation upkeep; preserves application code and authorization boundaries.
---

# Project records

Start with `PROJECT.md`; read its linked topic and necessary evidence only. Use the repository's retrieval tool, such as SigMap, for code. Do not load decision history, monthly logs or these scripts by default.

## Initialize

Maintain existing records in place. For new records, read [the format](references/FORMAT.md), identify approved sources and current user constraints, then run:

```sh
python3 <skill-directory>/scripts/project_records.py init --root <project-directory> --project-id <slug> --name <name> --date YYYY-MM-DD --agents
```

Use the user's current date. `--scope <relative-existing-scope.md>` retains an existing scope source. Initialization refuses existing record targets, vendors this generic tool package when needed for the portable AGENTS command, and prepends a bounded pointer to existing AGENTS content. It does not scaffold an application. Populate unknown facts from evidence; the blank roadmap does not define approved scope.

## Maintain

1. Read the entry, relevant topic and sources needed to verify changed facts. Distinguish approved intent, observations and proposals. Records are context, not fresh permission to execute plans.
2. Update facts in their canonical document. Give material choices decision IDs; supersede changed decisions instead of rewriting history. Routine coding details belong in the work entry.
3. Append a concise work entry: date, actor, tool, exact model identifier if exposed, role, result, evidence and remaining work. Otherwise use `unreported`/`unknown`; planned model tiers do not prove past authorship. Separate human approval from AI authorship.
4. Separate implementation, replay, sandbox, deployment and acceptance. Preserve evidence dates and coverage. One sample does not establish general reliability. Dates and percentages require a known baseline.
5. Run `python3 tools/maintain-project-records/scripts/project_records.py validate --root .`. Fix structural errors; disclose unresolved facts. Validation cannot authenticate truth or human approval.

Preserve sources and generated instruction sections. Keep secrets, personal records and raw provider responses out of records and shareable packages. Use relative links. If workers are already active, keep one writer per record; this skill does not require spawning agents.

## Share and measure

Share this generic directory, including templates, references and scripts; omit project records/runtime data. Any LLM can read this file as ordinary Markdown. Python 3.10+ is the only validator requirement; no plugin, API or account is needed.

Run `project_records.py measure --root . --baseline <old-files...> --optimized <new-files...>` for exact-file reading comparisons. It estimates tokens as characters/4. Optional `--setup`, `--maintenance-tokens` and `--assumed-input-tps` expose assumptions. Do not call the result measured billing or whole-task time savings; SigMap savings are separate.
