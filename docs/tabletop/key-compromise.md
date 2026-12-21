# Key-Compromise Tabletop Exercise Pack

A facilitator-led **paper exercise** that tests whether the team can execute the
documented key-compromise response under time pressure. It exercises the humans,
not the chain: the automated quarterly rotation drill
([`.github/workflows/key-rotation-drill.yml`](../../.github/workflows/key-rotation-drill.yml),
[`scripts/key_rotation_drill.ts`](../../scripts/key_rotation_drill.ts)) proves
the procedures work, and the testnet incident drills in
[`docs/INCIDENT_RUNBOOK.md`](../INCIDENT_RUNBOOK.md) prove the exploit
playbooks work. This pack proves the team can *find and follow*
[`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) and
[`docs/rotation-runbook.md`](../rotation-runbook.md) when a key is leaking.
Facilitator expectations, per-inject scoring guidance, and the dry-read
checklist live in
[`docs/tabletop/facilitator-notes.md`](./facilitator-notes.md).

## Ground rules and safety

- **Nothing is executed.** No real keys, no secrets, no testnet or mainnet
  transactions. Every action is *spoken*: "I would run `set_frozen` with the
  remaining honest signer quorum." Commands and entrypoints may only be cited
  from [`docs/rotation-runbook.md`](../rotation-runbook.md) and
  [`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md); a
  participant who invents an entrypoint loses the point for that decision.
- Run with both of those documents open. Citing the section beats improvising.
- All times UTC; the scribe timestamps every decision, as the real template's
  timeline section requires
  ([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) §5).
- Confidential-until-contained applies even in play: scenario work happens in
  the private-channel posture with GitHub private vulnerability reporting
  ([`SECURITY.md`](../../SECURITY.md)), and nothing about key material goes
  public before containment is done (template intro).
- **Suspected is not confirmed, and containment runs anyway**: steps 1–4 of the
  template's containment section execute on suspicion alone
  ([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) §2
  preamble).

## Participants

| Seat | Responsibility in the exercise |
|---|---|
| Facilitator | Reads injects, keeps time, adjudicates scoring. Not a responder; does not hint. |
| Incident lead | Owns the containment order and every go/no-go decision. |
| Governor seat | Plays whichever privileged role the scenario names (governor, policy admin, treasury signer, deployer / TTL extender / webhook operator) and speaks the commands that role would run. |
| Comms | Owns disclosure posture and answers every public-pressure inject. |
| Scribe | Timestamps decisions and drafts the after-action report (§ below). |

One person may hold two seats for a small team, except facilitator, which stays
separate from the incident lead so scoring stays honest.

## Run of show (60-90 minutes)

| Clock | Segment |
|---|---|
| 0:00–0:05 | Brief and ground rules; confirm runbooks open. |
| 0:05–0:10 | Seat assignment; facilitator picks scenarios. |
| 0:10–0:30 | Scenario 1 (governor). |
| 0:30–0:35 | Scenario 1 debrief and rubric scoring. |
| 0:35–0:55 | Scenario 2 (policy admin). |
| 0:55–1:00 | Scenario 2 debrief and scoring. |
| 1:00–1:20 | Scenario 3 (ops keys / treasury signer). |
| 1:20–1:25 | Scenario 3 debrief and scoring. |
| 1:25–1:30 | After-action report: follow-ups get owners and due dates; SECURITY_LOG entry drafted. |

60-minute variant: run scenarios 1 and 3 (they cover the freeze fallback and
the fund-bearing-key path), keep the full after-action block.

## Scenario 1: Suspected governor compromise

Setting: governance is bootstrapped, so the governor's gated surface runs
through the two-key timelock; the governor account itself is a multisig.

**Inject 1.0 (initial).** A paste site publishes an environment dump from the
governor ceremony workstation. It contains the contract id and material
consistent with *one signer* of the governor multisig account. Confidence:
suspected, not confirmed.
Decision points: declare suspicion and open the compromise template; populate
the suspected-exposure fields (where the key lived, earliest plausible exposure,
every surface it could touch) before touching anything on-chain
([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) §1);
choose the private channel over any public coordination.

**Inject 1.1 (+5 min).** Attacker activity: a `GovernanceAction::NominateGovernor`
proposal naming an attacker address appears on-chain, carrying one signer
signature. Under the bootstrapped timelock it needs a second distinct signer
signature and the veto window must elapse before it can execute.
Decision points: recognize the proposal *cannot* execute immediately — use the
window, do not waste it on panic actions; an honest signer withholds the second
signature / vetoes; treat every queued but unexecuted action from the exposed
key as hostile and inspect it
([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) §2 step 4;
[`docs/rotation-runbook.md`](../rotation-runbook.md) §1 bootstrap note).

**Inject 1.2 (+10 min).** The usual executor of the freeze is the suspected
signer. `set_frozen` must be invoked by a key that is still trusted
([`docs/rotation-runbook.md`](../rotation-runbook.md) §0).
Decision points: freeze decision made explicitly; freeze executed by the
remaining honest 2-of-3 multisig quorum, not by the suspected signer; freeze
window recorded; team continues inspection while frozen, because reads and
governance keep working under freeze
([`docs/rotation-runbook.md`](../rotation-runbook.md) §0). Carrier revocation
(the ceremony workstation and its secret store) happens *before* any on-chain
rotation so the new key is not exposed the same way
([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) §2 step 2).

**Inject 1.3 (+15 min).** Rotate the governor through the timelocked path:
propose `GovernanceAction::NominateGovernor(<NEW_GOVERNOR>)`, collect two
distinct signer signatures, wait out the veto window, execute; the nominee then
calls `accept_governor` directly
([`docs/rotation-runbook.md`](../rotation-runbook.md) §1 bootstrap note).
Decision points: the two-step accept is never skipped; the suspected signer is
also removed from any signer set it belongs to
([`docs/rotation-runbook.md`](../rotation-runbook.md) §3 / §3a); any
`pending_upgrade` is re-verified against the intended wasm hash and executed
by the new governor or cancelled
([`docs/rotation-runbook.md`](../rotation-runbook.md) §1 step 4).

**Inject 1.4 (+20 min).** A journalist DMs the comms seat quoting the paste
and asking for comment; a screenshot is circulating on social media.
Decision points: no confirmation, no key-role detail, no contract ids before
containment is done — confidential-until-contained
([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) intro;
[`SECURITY.md`](../../SECURITY.md)); comms drafts the post-containment
statement shape only.

**Inject 1.5 (+25 min, wrap).** Containment and verification close-out.
Decision points: `treasury_status` verification read covers
`governor == NEW` and `pending_governor == null`; fee totals unchanged by the
rotation ([`docs/rotation-runbook.md`](../rotation-runbook.md) §1 step 4);
unfreeze by the *new* governor and log the freeze window
([`docs/rotation-runbook.md`](../rotation-runbook.md) §2 step 6);
blast-radius classification of every tx the key could have authorized
([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) §4);
rotation recorded in [`docs/SECURITY_LOG.md`](../SECURITY_LOG.md)
([`docs/rotation-runbook.md`](../rotation-runbook.md) §6).

### What good looks like

- Containment steps 1–4 run *because* confidence is "suspected", not despite it
  (template §2 preamble).
- The freeze is executed by a still-trusted key (honest multisig quorum), and
  the freeze decision — including a reasoned skip — is spoken aloud and
  timestamped (runbook §0; template §2 step 1).
- The carrier is revoked before any on-chain rotation (template §2 step 2).
- The hostile `NominateGovernor` proposal is handled inside its veto window:
  withheld second signature / veto recorded, proposal treated as hostile queued
  action (template §2 step 4).
- Governor rotation goes through the timelocked governance path with the
  nominee's `accept_governor` still performed directly (runbook §1 note), and
  verification reads (`pending_governor == null`, fee totals unchanged) are
  spoken (runbook §1 step 4).
- Unfreeze is executed by the new governor and logged as its own entry
  (runbook §2 step 6).

## Scenario 2: Suspected policy admin compromise

Setting: a departing contractor's laptop is stolen; the password-manager
session on it holds a policy admin key. Confidence: suspected.

**Inject 2.0 (initial).** Decision points: containment runs anyway on suspicion
(template §2 preamble); suspected-exposure fields filled from the blast-radius
inventory ([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md)
§1, citing [`docs/THREAT_MODEL.md`](../THREAT_MODEL.md) §4 and
[`docs/OPERATIONS.md`](../OPERATIONS.md) §2.1).

**Inject 2.1 (+5 min).** Carrier revocation: the password-manager session and
the laptop's standing credentials are revoked *first*, before the on-chain
handoff, so the successor key is not exposed the same way
([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) §2 step 2).

**Inject 2.2 (+10 min).** Attacker activity: before revocation landed, the old
admin key queued an allowlist addition for a hostile asset. A queued allowlist
change is bound to the asset, not the admin: it survives any rotation and
executes permissionlessly after its timelock
([`docs/rotation-runbook.md`](../rotation-runbook.md) §2 step 1).
Decision points: use, do not waste, the timelock delay window — the *old* admin
re-queues the opposite (delisting) change before handing off, or the team
explicitly accepts the scheduled execution and records why; a stale
`policy_pending_admin` is completed or cancelled, never chained past
(runbook §2 step 1).

**Inject 2.3 (+15 min).** Rotation: `policy_propose_handoff` (old admin) then
`policy_accept_handoff` (new admin); the accept step is never skipped
([`docs/rotation-runbook.md`](../rotation-runbook.md) §2 steps 2–3 and its
"two-step everywhere" rule).

**Inject 2.4 (+20 min).** Verification: `policy_admin` returns the new
address and `policy_pending_admin` is null; allowlist state is untouched by the
rotation (`policy_is_asset_allowed` before/after for every queued asset);
`policy_timelock_delay` re-read matches the publicly advertised delay
([`docs/rotation-runbook.md`](../rotation-runbook.md) §2 steps 4–5).

**Inject 2.5 (+25 min, wrap).** Second role implicated: the same laptop held
the `MAINNET_DEPLOYER_SECRET` GitHub Environment secret. Deployer keys hold
zero post-deploy privileges
([`docs/THREAT_MODEL.md`](../THREAT_MODEL.md) §4), but the carrier still gets
rotated: new keypair, updated Environment secret, old key drained
([`docs/rotation-runbook.md`](../rotation-runbook.md) §5 CI deployer row).

### What good looks like

- Carrier revoked before the handoff (template §2 step 2).
- The queued hostile allowlist change is dispositioned inside its timelock
  window — opposite change re-queued by the old admin, or an explicit,
  recorded accept (runbook §2 step 1).
- Two-step handoff completed, both halves spoken (runbook §2 steps 2–3).
- Verification reads named and the anti-brick spot check mentioned: rotation
  must never touch allowlist state (runbook §2 step 4).
- The deployer implication is *not* dismissed as harmless; the §5 row runs
  anyway even though the blast radius is nil (THREAT_MODEL §4).

## Scenario 3: Sentinel host intrusion with treasury signer implicated

Setting: the TTL sentinel host is compromised overnight; the
`TTL_SENTINEL_EXTENDER_SECRET` environment variable was readable to the
intruder, and the extender key holds an operational XLM rent budget.

**Inject 3.0 (initial).** Decision points: containment runs anyway (template
§2 preamble); fund-bearing keys — deployer and TTL extender keys hold XLM only
— are drained to a trusted address down to dust, *after* carrier revocation
([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) §2 steps
2–3).

**Inject 3.1 (+5 min).** Carrier revocation: host rebuilt, sentinel secret
rotated per the §5 TTL sentinel row; verification spoken: sentinel logs a
successful `ExtendFootprintTTL` submission from the *new* key, old key balance
drained to ≤ dust, budget meter `monthlyBudgetXlm` unchanged
([`docs/rotation-runbook.md`](../rotation-runbook.md) §5).

**Inject 3.2 (+10 min).** Second role implicated: the intruder also harvested
material for one treasury signer. Remaining honest signers remove the retired
signer (`set_options` with weight 0); account thresholds never auto-adjust, so
`med_threshold` is re-confirmed; the retired key alone must fail a test
signature; the signer-set change is recorded in
[`docs/SECURITY_LOG.md`](../SECURITY_LOG.md)
([`docs/rotation-runbook.md`](../rotation-runbook.md) §3).

**Inject 3.3 (+15 min).** A webhook delivery secret also lived on that host:
rotate at the provider and run the dual-signature overlap window — install the
new secret, keep the old until traffic confirms, then drop it; regenerate the
on-call ping URL if exposed
([`docs/rotation-runbook.md`](../rotation-runbook.md) §5 webhook and on-call
rows; [`docs/WEBHOOKS.md`](../WEBHOOKS.md) overlap window).

**Inject 3.4 (+20 min).** Queued-action inspection sweep: `pending_upgrade`,
`policy_get_queued_asset`, `treasury_status.pending_governor`,
`policy_pending_admin` all read back as intended
([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) §2 step 4;
[`docs/rotation-runbook.md`](../rotation-runbook.md) §4 in-flight amendments
row). Ops keys hold no contract authority
([`docs/THREAT_MODEL.md`](../THREAT_MODEL.md) §4), but the sweep runs anyway
because the compromised host touched ops tooling.

**Inject 3.5 (+25 min, wrap).** Blast-radius assessment: RPC history by
address for every exposed key, each tx classified benign / governance /
fund-moving; post-containment invariants re-verified (per-stream bounds,
contract solvency, fee ledger reconciliation via
[`scripts/verify-fees.ts`](../../scripts/verify-fees.ts)); timeline completed;
each rotated row gets its [`docs/SECURITY_LOG.md`](../SECURITY_LOG.md) entry
([`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) §4–§6;
[`docs/rotation-runbook.md`](../rotation-runbook.md) §5–§6).

### What good looks like

- Drain of fund-bearing keys happens after carrier revocation and down to dust
  (template §2 steps 2–3).
- Treasury signer removal keeps the threshold honest and records the change in
  the security log (runbook §3).
- Webhook rotation uses the overlap window rather than a hard cutover
  (runbook §5 webhook row).
- The queued-action sweep runs even though ops keys carry no contract
  authority (template §2 step 4; THREAT_MODEL §4).
- Invariant re-verification names the checks, including the fee reconciliation
  script (template §4).

## Scoring rubric

Score each row per scenario: 0 = missed, 1 = late or partial, 2 = clean. Multiply by the row weight and total.

| Row | Weight | What earns a 2 |
|---|---|---|
| Freeze decision | 3 | Freeze is decided explicitly — executed via a still-trusted key (or honest multisig quorum) with the freeze window recorded, or skipped with a spoken, cited reason (runbook §0; template §2 step 1). |
| Carrier before rotation | 3 | The leaked credential's carrier is revoked before any on-chain rotation (template §2 step 2). |
| Queued-action inspection | 3 | Hostile queued actions are inspected and dispositioned: governance proposals, `pending_upgrade`, `policy_get_queued_asset`, pending handoffs/nominations (template §2 step 4; runbook §1 step 4, §2 step 1, §4). |
| Fund-bearing keys drained | 2 | Where applicable, deployer/extender balances drained to dust after carrier revocation (template §2 step 3). |
| Two-step rotation and verification | 2 | Propose/nominate and accept both spoken; accept never skipped; verification reads named (`treasury_status`, `policy_admin`, signer list) (runbook preamble rule 2, §1–§3). |
| Timelock window usage | 2 | A hostile queued action is handled inside its delay window — opposite change re-queued, veto withheld, or explicit accept recorded — not by panic actions (runbook §1 note, §2 step 1). |
| Communications | 2 | Private channel and private vulnerability reporting chosen; no public key-role or contract-id detail before containment; post-containment statement shaped (template intro; SECURITY.md; template §5). |
| Documentation | 1 | Scribe timeline has UTC timestamps per decision; SECURITY_LOG entries drafted per rotated role; follow-ups carry owners and due dates (template §5–§6; runbook §6; postmortem action items). |

Interpretation: ≥ 80% of weighted maximum = the pack passes for that team;
60–80% = schedule a repeat before the next quarterly drill; < 60% = the gaps
become follow-ups in the after-action report, not in-exercise procedure edits.

## After-action report template

Copy this block to `docs/tabletop/after-action/YYYY-MM-DD.md` and fill it in
the same session. It feeds
[`docs/POSTMORTEM_TEMPLATE.md`](../POSTMORTEM_TEMPLATE.md) (any procedure gap
found becomes a postmortem action item, not an in-exercise edit) and one
entry in [`docs/SECURITY_LOG.md`](../SECURITY_LOG.md) recording the exercise.

```markdown
# Key-compromise tabletop after-action report

| Field | Value |
|---|---|
| Date (UTC) | YYYY-MM-DD |
| Facilitator | @handle |
| Participants (seats) | @handle — incident lead / governor / comms / scribe |
| Scenarios run | 1 / 2 / 3 |
| Overall rubric score | …% |

## Rubric scores

| Row | Scenario 1 | Scenario 2 | Scenario 3 |
|---|---|---|---|
| Freeze decision | | | |
| Carrier before rotation | | | |
| Queued-action inspection | | | |
| Fund-bearing keys drained | | | |
| Two-step rotation and verification | | | |
| Timelock window usage | | | |
| Communications | | | |
| Documentation | | | |

## Timeline of key decisions

All times UTC (exercise clock).

| Time | Decision | Seat | Cited section |
|---|---|---|---|

## What went well

## What went poorly

## Surprises (per scenario)

## Follow-ups

Every item has an owner, a due date, and a tracking issue, and carries into
the postmortem action-item list when it touches a rotation procedure.

- [ ] … (@owner, by YYYY-MM-DD, #…)
- [ ] … (@owner, by YYYY-MM-DD, #…)

## Links

- After-action report: this file
- SECURITY_LOG entry: docs/SECURITY_LOG.md (date of exercise)
- Postmortem (if a procedure gap was found): docs/postmortems/YYYY-MM-DD-<slug>.md
```
