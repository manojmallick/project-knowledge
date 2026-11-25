---
schema: "project-records/v1"
kind: "decision"
id: "D-0002"
updated: "2026-11-24"
status: "accepted"
decision_maker: "Manoj Mallick"
basis: "observed_implementation"
decided: "2026-11-24"
recorded: "2026-11-24"
evidence: ["docs/project/SCOPE.md"]
code_refs: [{"path": "src/batch.py", "verified_hash": "905952f4f3c9"}]
supersedes: []
---
# D-0002 — Bounded In-Memory Batch Discount Processing

## Context & Problem
Promotional discount calculations need batch processing for multiple orders without causing runtime crashes or violating project scope.

## Goldfish Independent Audit Findings
The initial proposal for an external AWS Lambda pipeline with unchecked -20% to 150% discounts was audited by an independent stateless Goldfish reviewer and returned **REJECTED** due to:
1. Scope violation: External cloud deployment and network streaming contradicted `SCOPE.md`.
2. Contract conflict: Negative discounts (-20%) guaranteed an unhandled `ValueError` in `src/calc.py`.
3. Pricing anomaly: Discounts > 100% resulted in negative final prices.
4. Error handling omission: Lack of return value checks risked whole-batch failure on any single bad item.

## Resolved Specification & Decision
Following Goldfish audit resolutions, the approved design:
1. **Local Scope:** Purely in-memory, local Python batch processing. Zero external provider deployments or network dependencies.
2. **Contract Alignment:** Strictly enforces `0.0 <= discount_percent <= 100.0`.
3. **Structured Resilience:** Traps `ValueError` per item, returning structured result dictionaries with success/failure statuses.
4. **Typed Schema:** Expects typed dictionary inputs with positive numeric prices.
