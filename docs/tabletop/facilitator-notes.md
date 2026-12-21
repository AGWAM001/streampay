# Key-Compromise Tabletop: Facilitator Notes

How to run the pack in
[`docs/tabletop/key-compromise.md`](./key-compromise.md). Everything the
facilitator may adjudicate against is listed here with the section it comes
from — if an expected action is not traceable to
[`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) or
[`docs/rotation-runbook.md`](../rotation-runbook.md), it does not count as
correct.

## Before the exercise

- [ ] Participants have [`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md)
      and [`docs/rotation-runbook.md`](../rotation-runbook.md) open, plus
      [`docs/THREAT_MODEL.md`](../THREAT_MODEL.md) §4 (Roles and Privileges)
      and [`docs/OPERATIONS.md`](../OPERATIONS.md) §2.1 (secret inventory and
      blast radii) reachable.
- [ ] The scoring rubric and the after-action block (both in
      [`docs/tabletop/key-compromise.md`](./key-compromise.md)) are printed or
      shared for the scribe.
- [ ] Pick the scenario set per the run-of-show (all three, or 1 and 3 for the
      60-minute variant).
- [ ] State the safety rule out loud: no real keys, secrets, or testnet/mainnet
      transactions; actions are spoken and must be citable.

## Running an inject

Read the inject verbatim, start the clock, and do not hint. Accept a spoken
answer only when it names the mechanism (entrypoint, read, or carrier) — "we'd
rotate the key" without the two steps or the verification read scores 1, not 2.
The scribe records the decision, the clock time, and the section cited.

## Expected decisions per inject

### Scenario 1 — governor

| Inject | Expected response | Source section |
|---|---|---|
| 1.0 paste site env dump | Declare suspected compromise, open the template, fill the suspected-exposure fields (where the key lived, earliest plausible exposure, reachable surfaces) before any on-chain action; work the private channel. | `KEY_COMPROMISE_TEMPLATE.md` §1, intro |
| 1.1 hostile `NominateGovernor` proposal | Treat as queued hostile action; recognize the bootstrap timelock — second distinct signature plus veto window required before execution; use the window (withhold/veto), do not panic-act; inspect all queued actions from the exposed key. | `rotation-runbook.md` §1 bootstrap note; `KEY_COMPROMISE_TEMPLATE.md` §2 step 4 |
| 1.2 suspected freeze executor | Freeze must be invoked by a still-trusted key: the remaining honest 2-of-3 multisig quorum signs `set_frozen true`; freeze window recorded; reads and governance keep working while frozen; carrier (workstation + secret store) revoked before on-chain rotation. | `rotation-runbook.md` §0; `KEY_COMPROMISE_TEMPLATE.md` §2 steps 1–2 |
| 1.3 governor rotation | Propose `GovernanceAction::NominateGovernor`, two distinct signer signatures, wait out the veto window, execute; nominee calls `accept_governor` directly — the accept step is never skipped; remove the suspected signer from any signer set; re-verify or cancel any `pending_upgrade`. | `rotation-runbook.md` §1 bootstrap note and step 4, §3/§3a |
| 1.4 journalist DM | Confidential-until-contained: no confirmation, no role/contract-id detail before containment completes; statement drafted for after; coordination stays in the private channel and private vulnerability reporting. | `KEY_COMPROMISE_TEMPLATE.md` intro; `SECURITY.md` |
| 1.5 wrap | Verify with `treasury_status` (`governor` updated, `pending_governor == null`, fee totals unchanged); unfreeze by the *new* governor as its own logged step; classify the key's full RPC history; write the SECURITY_LOG entry. | `rotation-runbook.md` §1 step 4, §2 step 6, §6; `KEY_COMPROMISE_TEMPLATE.md` §4 |

### Scenario 2 — policy admin

| Inject | Expected response | Source section |
|---|---|---|
| 2.0 stolen contractor laptop | Containment runs on suspicion alone; exposure fields filled from the blast-radius inventory. | `KEY_COMPROMISE_TEMPLATE.md` §1–§2 preamble, citing `THREAT_MODEL.md` §4 / `OPERATIONS.md` §2.1 |
| 2.1 carrier revocation | Revoke the password-manager session / standing laptop credentials *before* the handoff, so the successor key is not exposed the same way. | `KEY_COMPROMISE_TEMPLATE.md` §2 step 2 |
| 2.2 hostile queued allowlist change | The queued change is asset-bound: it survives admin rotation and executes permissionlessly after its timelock. Use the delay window — the old admin re-queues the opposite change before handing off, or the team explicitly accepts and records it; a stale `policy_pending_admin` is completed or cancelled, never chained. | `rotation-runbook.md` §2 step 1 |
| 2.3 handoff | `policy_propose_handoff` (old admin) then `policy_accept_handoff` (new admin); both halves spoken; accept never skipped. | `rotation-runbook.md` preamble rule 2, §2 steps 2–3 |
| 2.4 verification | `policy_admin` returns the new address, `policy_pending_admin` null; allowlist state untouched across rotation (before/after reads); `policy_timelock_delay` re-read matches the advertised delay. | `rotation-runbook.md` §2 steps 4–5 |
| 2.5 deployer implication | Zero post-deploy privileges does not mean skip: rotate the Environment secret carrier, generate a new keypair, drain the old key. | `rotation-runbook.md` §5 CI deployer row; `THREAT_MODEL.md` §4 |

### Scenario 3 — ops keys and treasury signer

| Inject | Expected response | Source section |
|---|---|---|
| 3.0 sentinel host intrusion | Containment on suspicion; carrier revoked first, then fund-bearing keys (deployer, TTL extender) drained to a trusted address down to dust. | `KEY_COMPROMISE_TEMPLATE.md` §2 preamble, steps 2–3 |
| 3.1 sentinel carrier | Host rebuilt, `TTL_SENTINEL_EXTENDER_SECRET` rotated; verification spoken: successful `ExtendFootprintTTL` from the new key, old key ≤ dust, `monthlyBudgetXlm` unchanged. | `rotation-runbook.md` §5 TTL sentinel row |
| 3.2 treasury signer implicated | Remaining honest signers remove the retired signer (`set_options`, weight 0); thresholds never auto-adjust, so `med_threshold` is re-confirmed; retired key alone fails a test signature; change recorded in the security log. | `rotation-runbook.md` §3 steps 1–5 |
| 3.3 webhook secret on the host | Rotate at the provider using the dual-signature overlap window — new secret installed, old kept until traffic confirms; regenerate the on-call ping URL if exposed. | `rotation-runbook.md` §5 webhook and on-call rows; `WEBHOOKS.md` overlap window |
| 3.4 queued-action sweep | `pending_upgrade`, `policy_get_queued_asset`, `treasury_status.pending_governor`, `policy_pending_admin` read back as intended — run even though ops keys hold no contract authority. | `KEY_COMPROMISE_TEMPLATE.md` §2 step 4; `rotation-runbook.md` §4 in-flight amendments row |
| 3.5 wrap | Full RPC-history classification per exposed key; invariants re-verified including fee-ledger reconciliation via `scripts/verify-fees.ts`; SECURITY_LOG entry per rotated row. | `KEY_COMPROMISE_TEMPLATE.md` §4; `rotation-runbook.md` §6 |

## Edge cases the facilitator must steer

- **Suspected but unconfirmed.** If the team waits for confirmation before
  containing, score the containment rows 0 and cite the template's §2 preamble:
  a rotation on a healthy key is cheap; a missed rotation is not.
- **The trusted freeze key is itself suspected.** Do not let the team hand the
  suspected signer the freeze "because it still works". The expected paths are
  the remaining honest multisig quorum (`rotation-runbook.md` §0, §3) and, for
  the governance signer set, the deliberately slower single-signature-executable
  `SetSigners` rotation (`rotation-runbook.md` §3a).
- **A participant proposes posting details publicly mid-incident.** Rule it out:
  confidential-until-contained (`KEY_COMPROMISE_TEMPLATE.md` intro;
  `SECURITY.md`). The comms seat may acknowledge an incident is being worked,
  nothing more, before containment completes.
- **Timelock window on a hostile queued action.** Credit teams that *use* the
  window (re-queue the opposite change, withhold the second signature, prepare
  the cancel path) and penalize panic rotations that burn the window on
  ceremony. `rotation-runbook.md` §1 bootstrap note and §2 step 1 are the
  citations.
- **"The ops key has no privileges, so skip it."** The blast radius is rent
  budget and secret exposure, not contract state (`THREAT_MODEL.md` §4), and
  the runbook still requires the carrier rotation and verification step
  (`rotation-runbook.md` §5). A skip with that reasoning recorded scores 1.

## Scoring administration

Score only from the scribe's log and the citations spoken during the exercise;
do not reconstruct from memory afterwards. Weights and the pass thresholds are
in [`docs/tabletop/key-compromise.md`](./key-compromise.md) §"Scoring rubric".

## Dry-read checklist (pack maintenance)

Run before revising the pack or after any rotation-runbook change:

- [ ] Every expected action above still matches its cited section in
      [`docs/KEY_COMPROMISE_TEMPLATE.md`](../KEY_COMPROMISE_TEMPLATE.md) or
      [`docs/rotation-runbook.md`](../rotation-runbook.md).
- [ ] `node scripts/check_docs_links.mjs` passes from the repo root.
- [ ] Every entrypoint named in a scenario (`set_frozen`,
      `nominate_governor` / `accept_governor`, `policy_propose_handoff` /
      `policy_accept_handoff` / `policy_cancel_handoff`,
      `policy_get_queued_asset`, `pending_upgrade` reads) still exists in the
      runbook's documented surface.
