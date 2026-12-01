# PR #13 security review: portable evidence

This folder preserves the **2026-10-26 scoped, source-only audit** so a developer
can investigate its leads from a fresh checkout. No original auditor workstation,
global skill installation, or previous agent conversation is required to read it.

## Start here

1. Pick a child issue from [tracker #27](https://github.com/SamiESK/QuickMind/issues/27).
2. Read the matching section of [NEEDS-VALIDATION.md](NEEDS-VALIDATION.md) below.
3. Use the project [security-issue-resolution skill](../../../../.agents/skills/security-issue-resolution/SKILL.md)
   and its bundled validation/issue-brief references. Recheck current code before acting.
4. Keep new results and the resolution in the GitHub issue and focused fix PR.
   These historical reports are evidence, not an instruction to rerun the full audit.

**Results at the audited revision: 0 confirmed vulnerabilities, 12 pre-existing
needs-validation leads, 0 rejected candidates. No severity is assigned.**
The source-review workflow completed; runtime security validation did not.

## Historical revision and later developments

- Audited head: `fe936b4188356082d3102a5b18e0dad0366fdbdc`.
- Comparison main: `49200cf06bab4ba610f812cacaa8e72fe6b002b5`.
- Merge-base: `7c714f8fd81f2d4fe3057258d6c44f39a03b210b`.
- The historical report recommended holding security sign-off and preferably merge.
  Later focused source review and ordinary website verification supported merging
  the discovery work separately from inherited security remediation. The owner merged
  #13 as `ab26dade95aa67e948b4dbfa15fbcc622b9257f7`, then #28 as
  `4e150132ba5522694d68794fd8e1bb776a0f11e3` on 2026-10-28.
- [Website CI run 40699969105](https://github.com/SamiESK/QuickMind/actions/runs/40699969105)
  passed 15 committed tests, the static-site build, 15 rebuilt tests, and discovery parity.
  This did **not** validate or resolve the security leads.
- The bare API metadata alias described in the historical reports was separately
  removed in `f0c6031ff0be0d5da9bfcf763aca40db25363f34`; issue #14 is outside these 12 leads.
- The subsequent custom sandbox experiment was retired and cleaned up. Its failures
  were harness failures, not application findings. No capability result from that
  host determines what another developer's approved runner can safely execute.

The issue tracker carries current status. A source-reviewed callback patch was
prepared but was still **uncommitted and unpublished** when this evidence was imported.
There is no transferable fix commit to infer from the local branch name. Follow #16
for its eventual patch/PR; the issue's reproduction plan does not require that draft.

## Issue-to-evidence index

| Issue | Concern | Detailed trace and validation plan |
| --- | --- | --- |
| [#15](https://github.com/SamiESK/QuickMind/issues/15) | Deployment provenance | [Lead 15](NEEDS-VALIDATION.md#lead-15) |
| [#16](https://github.com/SamiESK/QuickMind/issues/16) | Callback admission | [Lead 16](NEEDS-VALIDATION.md#lead-16) |
| [#17](https://github.com/SamiESK/QuickMind/issues/17) | Conversation identifier reuse | [Lead 17](NEEDS-VALIDATION.md#lead-17) |
| [#18](https://github.com/SamiESK/QuickMind/issues/18) | Individual-forget cleanup failure | [Lead 18](NEEDS-VALIDATION.md#lead-18) |
| [#19](https://github.com/SamiESK/QuickMind/issues/19) | Import after wipe | [Lead 19](NEEDS-VALIDATION.md#lead-19) |
| [#20](https://github.com/SamiESK/QuickMind/issues/20) | Meeting deletion during indexing | [Lead 20](NEEDS-VALIDATION.md#lead-20) |
| [#21](https://github.com/SamiESK/QuickMind/issues/21) | Non-atomic save fences | [Lead 21](NEEDS-VALIDATION.md#lead-21) |
| [#22](https://github.com/SamiESK/QuickMind/issues/22) | Pending-state reclamation | [Lead 22](NEEDS-VALIDATION.md#lead-22) |
| [#23](https://github.com/SamiESK/QuickMind/issues/23) | JWT expiry and cached verdicts | [Lead 23](NEEDS-VALIDATION.md#lead-23) |
| [#24](https://github.com/SamiESK/QuickMind/issues/24) | MFA enrollment and cached verdicts | [Lead 24](NEEDS-VALIDATION.md#lead-24) |
| [#25](https://github.com/SamiESK/QuickMind/issues/25) | Concurrent refresh reuse | [Lead 25](NEEDS-VALIDATION.md#lead-25) |
| [#26](https://github.com/SamiESK/QuickMind/issues/26) | Recovery-code deletion assurance | [Lead 26](NEEDS-VALIDATION.md#lead-26) |

The stable fingerprint mapping is also in [issue-index.json](issue-index.json).
Priority follow-ups #15/#16 have no confirmed severity; priority is work order.

## Included records and provenance

- [REPORT.md](REPORT.md): original scoped conclusions, limitations and historical recommendation.
- [NEEDS-VALIDATION.md](NEEDS-VALIDATION.md): all 12 complete traces, controls,
  blockers, synthetic fixture prerequisites, schedules and validation plans.
- [findings.json](findings.json): unchanged structured finding records and fingerprints.
- [coverage-ledger.json](coverage-ledger.json): reviewed units, dispositions and exclusions.
- [architecture.md](architecture.md): the audited trust-boundary map.
- [FINDINGS-DETAIL.md](FINDINGS-DETAIL.md): original statement that no finding was confirmed.
- [run-metadata.json](run-metadata.json): original source pins, phase completion,
  model provenance, validator results and disclosed probe-file incident.
- [publication-manifest.json](publication-manifest.json): source/published hashes
  and the narrowly defined portability transformations.

The import preserves finding content and verdicts. Markdown reports get a historical
banner; source links become immutable GitHub links to the audited commit, and the
validation document gets stable issue anchors. Markdown line-break whitespace is
normalized without changing the text. The coverage ledger's embedded links
receive the same conversion. Original structured findings and run metadata retain
their bytes; metadata's old runner paths/commands and companion-document names are
historical provenance, not files a future agent must have or commands to execute.

Raw agent transcripts, scratch directories, and the original auditor's tool
installation are not part of this evidence package. References to `parent-notes/`
inside historical records describe omitted original-run bookkeeping. The reviewed
product diff can be reconstructed without those files:

```sh
git diff 49200cf06bab4ba610f812cacaa8e72fe6b002b5...fe936b4188356082d3102a5b18e0dad0366fdbdc
```

The completed audit's blocked dynamic checks are explicitly **not run**. Each new
issue investigation must determine its own authorized environment and record its
actual observations. Source review, ordinary CI, remediation, deployment acceptance
and issue closure remain distinct events.

## Handling and maintenance

These reports are intended for the authorized private repository audience. Review
their disclosure implications before changing repository visibility or copying them
elsewhere. They contain synthetic examples, not production credentials or user data.

Keep the historical snapshot attributable to its revision. Record corrections or
new validation in a dated follow-up linked from the issue; do not silently rewrite
the old verdict into a claim that a later test ran. Update this index if evidence
moves, preserving stable issue/fingerprint references.
