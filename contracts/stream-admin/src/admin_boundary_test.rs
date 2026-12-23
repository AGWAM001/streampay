//! Admin trust-boundary authorization matrix (#837).
//!
//! Exercises the seam created by the split: core trusts privileged calls only
//! from the one-time wired admin contract. Every `admin_apply*` entrypoint is
//! driven against the allowed caller (the wired admin) and every refused
//! caller class (unwired state, EOA, wrong/rogue contract, the core itself,
//! and an EOA passing the wired admin's address without auth). Payload-level
//! abuse (replay, cancellation, expiry, wrong stream/recipient, non-conserving
//! split/merge payloads, boundary values) is covered in the same suite.

use soroban_sdk::{
    contract, contractimpl, contracttype, testutils::Address as _, vec, Address, Env, Vec,
};
use streampay_contract::surface::{trace, Branch};
use streampay_contract::test_client::StreamingPaymentsClient as CoreClient;
use streampay_contract::{
    ConditionPredicate, ConditionStatus, Dispute, LineageChild, OwnershipRole, PendingRateChange,
    PendingSenderTransfer, Stream, StreamError, StreamStatus, StreamingPayments, MAX_FEE_BPS,
};
use streampay_types::{
    AdminAction, OWNERSHIP_PROPOSAL_TTL_SECONDS, RATE_PROPOSAL_TTL_SECONDS,
};

use crate::governance::{GovernanceAction, DEFAULT_VETO_WINDOW_SECONDS};
use crate::test_client::StreamAdminClient;
use crate::StreamAdmin;

const DAY: u64 = 86_400;
const DEPOSIT: i128 = 10_000_000_000;

// ---------------------------------------------------------------- rogue admin

/// A contract that answers the pairing views with the real core/governor and
/// exposes functions that try to call core's privileged entrypoints itself.
#[contract]
pub(crate) struct RogueAdmin;

#[contracttype]
enum RogueKey {
    Core,
    Governor,
}

#[contractimpl]
impl RogueAdmin {
    pub fn __constructor(env: Env, core: Address, governor: Address) {
        env.storage().instance().set(&RogueKey::Core, &core);
        env.storage()
            .instance()
            .set(&RogueKey::Governor, &governor);
    }

    pub fn core_contract(env: Env) -> Address {
        env.storage().instance().get(&RogueKey::Core).unwrap()
    }

    pub fn governor(env: Env) -> Address {
        env.storage().instance().get(&RogueKey::Governor).unwrap()
    }

    /// Asks the core to apply an admin action on the rogue's own behalf.
    pub fn attack_admin_apply(env: Env, actor: Address) -> Result<(), StreamError> {
        let core: Address = env.storage().instance().get(&RogueKey::Core).unwrap();
        let me = env.current_contract_address();
        match RogueCoreClient::new(&env, &core).try_admin_apply(
            &me,
            &actor,
            &AdminAction::SetFeeBps(1),
        ) {
            Ok(_) => Ok(()),
            Err(Ok(e)) => Err(e),
            Err(Err(_)) => panic!("core admin_apply invocation failed unexpectedly"),
        }
    }

    /// Tries to re-wire the core to the rogue contract through `caller`.
    pub fn attack_set_admin_contract(env: Env, caller: Address) -> Result<(), StreamError> {
        let core: Address = env.storage().instance().get(&RogueKey::Core).unwrap();
        let me = env.current_contract_address();
        match RogueCoreClient::new(&env, &core).try_set_admin_contract(&caller, &me) {
            Ok(_) => Ok(()),
            Err(Ok(e)) => Err(e),
            Err(Err(_)) => panic!("core set_admin_contract invocation failed unexpectedly"),
        }
    }
}

#[allow(dead_code)]
#[soroban_sdk::contractclient(name = "RogueCoreClient")]
trait RogueCoreApi {
    fn admin_apply(
        env: Env,
        admin: Address,
        actor: Address,
        action: AdminAction,
    ) -> Result<(), StreamError>;
    fn set_admin_contract(
        env: Env,
        caller: Address,
        admin: Address,
    ) -> Result<(), StreamError>;
}

// ----------------------------------------------------------- caller matrix

type Row = (&'static str, Option<Result<(), StreamError>>);

fn dummy_child(env: &Env, template: &Stream) -> LineageChild {
    LineageChild {
        stream: template.clone(),
        segments: Vec::new(env),
    }
}

/// Runs every core `admin_*` entrypoint with `admin` as the claimed admin.
///
/// `None` in a row means the host refused the call (auth failure), not a
/// contract error. A contract error is `Some(Err(code))`; success is
/// `Some(Ok(()))`.
fn call_all(
    f: &crate::fixture::Fixture,
    core: &CoreClient<'_>,
    admin: &Address,
    use_mock_auth: bool,
) -> (std::vec::Vec<Row>, bool) {
    let env = &f.env;
    let client = if use_mock_auth {
        core.mock_all_auths()
    } else {
        CoreClient::new(env, &core.address)
    };
    let sender = f.sender.clone();
    let recipient = f.recipient.clone();
    let token = f.token.clone();
    let now = env.ledger().timestamp();
    let dummy_stream = Stream {
        id: 0,
        sender: sender.clone(),
        recipient: recipient.clone(),
        token: token.clone(),
        deposit: 1,
        withdrawn: 0,
        start_time: now,
        end_time: now + 100,
        cancelable: false,
        status: StreamStatus::Active,
        use_oracle: Some(false),
    };
    let child = dummy_child(env, &dummy_stream);
    let dispute = Dispute {
        stream_id: 0,
        raised_by: recipient.clone(),
        bond: 0,
        started_at: 0,
        expires_at: 0,
    };
    let pending_sender = PendingSenderTransfer {
        stream_id: 0,
        sender_from: sender.clone(),
        new_sender: recipient.clone(),
        nonce: 0,
        expires_at: 100,
        transfer_refund_rights: false,
    };
    let pending_rate = PendingRateChange {
        stream_id: 0,
        proposed_by: sender.clone(),
        counterparty: recipient.clone(),
        amount_per_second: 1,
        expires_at: 100,
    };
    let publisher = Address::generate(env);
    let mut host_failed = false;
    let mut rows: std::vec::Vec<Row> = std::vec::Vec::new();
    macro_rules! push {
        ($name:expr, $call:expr) => {{
            match $call {
                Ok(_) => rows.push(($name, Some(Ok(())))),
                Err(Ok(e)) => rows.push(($name, Some(Err(e)))),
                Err(Err(_)) => {
                    host_failed = true;
                    rows.push(($name, None));
                }
            }
        }};
    }

    push!(
        "admin_apply",
        client
            .try_admin_apply(admin, &sender, &AdminAction::SetFeeBps(1))
    );
    push!(
        "admin_withdraw_one",
        client
            .try_admin_withdraw_one(admin, &0, &recipient)
    );
    push!(
        "admin_persist_stream",
        client.try_admin_persist_stream(
            admin,
            &sender,
            &recipient,
            &token,
            &1,
            &now,
            &(now + 100),
            &false,
            &sender,
            &0,
        )
    );
    push!(
        "admin_policy_apply_asset",
        client
            .try_admin_policy_apply_asset(admin, &token, &true)
    );
    push!(
        "admin_dispute_raise",
        client
            .try_admin_dispute_raise(admin, &0, &0, &dispute)
    );
    push!(
        "admin_dispute_resolve",
        client
            .try_admin_dispute_resolve(admin, &sender, &0, &true)
    );
    push!(
        "admin_dispute_expire",
        client
            .try_admin_dispute_expire(admin, &0, &0, &0)
    );
    push!(
        "admin_apply_ownership_transfer",
        client.try_admin_apply_ownership_transfer(
            admin,
            &0,
            &OwnershipRole::Recipient,
            &recipient
        )
    );
    push!(
        "admin_apply_sender_transfer",
        client
            .try_admin_apply_sender_transfer(admin, &0, &pending_sender)
    );
    push!(
        "admin_set_transfer_pending",
        client
            .try_admin_set_transfer_pending(admin, &0, &false)
    );
    push!(
        "admin_submit_oracle_time",
        client
            .try_admin_submit_oracle_time(admin, &publisher, &now)
    );
    push!(
        "admin_apply_rate_change",
        client.try_admin_apply_rate_change(
            admin,
            &sender,
            &0,
            &pending_rate
        )
    );
    push!(
        "admin_refund_intent",
        client
            .try_admin_refund_intent(admin, &token, &sender, &0)
    );
    push!(
        "admin_consume_legacy_intent",
        client
            .try_admin_consume_legacy_intent(admin, &0)
    );
    push!(
        "admin_sponsored_withdraw",
        client
            .try_admin_sponsored_withdraw(admin, &0, &token, &recipient, &0)
    );
    push!(
        "admin_register_condition",
        client.try_admin_register_condition(
            admin,
            &0,
            &ConditionPredicate::TimeWindow(0, 1),
            &vec![env, publisher.clone()],
            &1,
            &100,
        )
    );
    push!(
        "admin_record_attestation",
        client.try_admin_record_attestation(
            admin,
            &0,
            &publisher,
            &ConditionPredicate::Boolean(true),
            &ConditionStatus::Met,
        )
    );
    push!(
        "admin_expire_condition",
        client
            .try_admin_expire_condition(admin, &0)
    );
    push!(
        "admin_apply_lineage_split",
        client
            .try_admin_apply_lineage_split(admin, &0, &child, &child)
    );
    push!(
        "admin_apply_lineage_merge",
        client
            .try_admin_apply_lineage_merge(admin, &0, &0, &child)
    );
    (rows, host_failed)
}

#[test]
fn every_admin_apply_entrypoint_refuses_unwired_and_wrong_callers() {
    let f = crate::fixture::Fixture::setup_quiet();
    let env = &f.env;

    // A fresh core with no admin wired at all.
    let governor = Address::generate(env);
    let unwired_id = env.register(StreamingPayments, (governor.clone(),));
    let unwired = CoreClient::new(env, &unwired_id);
    // A rogue contract that answers the pairing views but is not wired.
    let rogue_id = env.register(RogueAdmin, (f.core_id.clone(), f.governor.clone()));
    let rogue = RogueAdminClient::new(env, &rogue_id);

    let wrong_actor = Address::generate(env);
    let wrong_contract = f.token.clone();
    let wrong_admin = f.core_id.clone();

    // Each refused caller class, against the same 20 entrypoints.
    let cases: std::vec::Vec<(&str, &CoreClient<'_>, Address)> = std::vec![
        ("unwired state", &unwired, wrong_actor.clone()),
        ("EOA", &f.core, wrong_actor.clone()),
        ("wrong contract", &f.core, wrong_contract.clone()),
        ("rogue contract", &f.core, rogue_id.clone()),
        ("core itself", &f.core, wrong_admin.clone()),
    ];
    for (class, core, claimed_admin) in cases {
        let (rows, host_failed) = call_all(&f, core, &claimed_admin, true);
        assert!(!host_failed, "{class}: unexpected host failure");
        assert_eq!(rows.len(), 20, "{class}: matrix row count");
        for (name, result) in rows {
            assert_eq!(
                result,
                Some(Err(StreamError::NotAuthorized)),
                "{class} must be refused by {name} with NotAuthorized"
            );
        }
    }

    // The rogue contract's own attempt to call core's privileged entrypoint
    // is refused with the same exact code, and nothing changes.
    let err = match rogue.try_attack_admin_apply(&f.sender) {
        Err(Ok(e)) => e,
        other => panic!("rogue admin_apply should return NotAuthorized, got {other:?}"),
    };
    assert_eq!(err, StreamError::NotAuthorized);
    assert_eq!(f.core.mock_all_auths().treasury_status(&f.token).fee_bps, 0);

    // And swapping the wired admin for the rogue is refused as already
    // initialized, even though the rogue answers both pairing views.
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_set_admin_contract(&f.governor, &rogue_id),
        Err(Ok(StreamError::GovernanceAlreadyInitialized))
    );
}

#[test]
fn wired_admin_is_allowed_and_an_eoa_holding_its_address_is_not() {
    let f = crate::fixture::Fixture::setup_quiet();

    // Wired admin: every entrypoint passes the authorization boundary.
    trace::clear();
    let (rows, host_failed) = call_all(&f, &f.core, &f.admin_id, true);
    let hits = trace::drain();
    assert!(!host_failed, "wired admin should not fail auth");
    assert_eq!(rows.len(), 20);
    assert!(
        !hits.contains(&Branch::AdminApplyNotAdmin),
        "wired admin must never hit the not-admin branch"
    );
    for (name, result) in &rows {
        assert!(
            !matches!(result, Some(Err(StreamError::NotAuthorized))),
            "wired admin should be allowed through {name}, got {result:?}"
        );
    }
    assert!(
        rows.iter().any(|(_, r)| matches!(r, Some(Ok(())))),
        "at least one wired-admin call should complete"
    );

    // EOA supplying the wired admin's address: every entrypoint gets past the
    // address check and then fails the admin contract's own auth.
    f.env.mock_auths(&[]);
    let (rows, host_failed) = call_all(&f, &f.core, &f.admin_id, false);
    f.env.mock_all_auths();
    assert!(rows.len() == 20);
    let refused = rows.iter().filter(|(_, r)| r.is_none()).count();
    assert_eq!(refused, 20, "every entrypoint must reject missing admin auth");
    assert!(host_failed);
}

// ------------------------------------------------------- re-wiring / pairing

#[test]
fn set_admin_contract_is_governor_only_one_shot_and_rejects_mispaired_admins() {
    let f = crate::fixture::Fixture::setup_quiet();
    let env = &f.env;
    let governor = Address::generate(env);
    let core_id = env.register(StreamingPayments, (governor.clone(),));
    let core = CoreClient::new(env, &core_id);

    // Non-governor cannot wire at all.
    let outsider = Address::generate(env);
    let admin_id = env.register(StreamAdmin, (core_id.clone(), governor.clone()));
    assert_eq!(
        core.mock_all_auths()
            .try_set_admin_contract(&outsider, &admin_id),
        Err(Ok(StreamError::NotGovernor))
    );

    // Mispaired admin: wrong core, wrong governor, and a non-admin contract.
    let wrong_core_admin = env.register(StreamAdmin, (f.core_id.clone(), governor.clone()));
    assert_eq!(
        core.mock_all_auths()
            .try_set_admin_contract(&governor, &wrong_core_admin),
        Err(Ok(StreamError::NotAuthorized))
    );
    let other_governor = Address::generate(env);
    let wrong_governor_admin =
        env.register(StreamAdmin, (core_id.clone(), other_governor));
    assert_eq!(
        core.mock_all_auths()
            .try_set_admin_contract(&governor, &wrong_governor_admin),
        Err(Ok(StreamError::NotAuthorized))
    );
    assert_eq!(
        core.mock_all_auths()
            .try_set_admin_contract(&governor, &f.token),
        Err(Ok(StreamError::NotAuthorized))
    );

    // Rogue answering the pairing views still cannot be swapped in after real
    // wiring: the wiring is one-shot.
    core.mock_all_auths()
        .set_admin_contract(&governor, &admin_id);
    let rogue_id = env.register(RogueAdmin, (core_id.clone(), governor.clone()));
    assert_eq!(
        core.mock_all_auths()
            .try_set_admin_contract(&governor, &rogue_id),
        Err(Ok(StreamError::GovernanceAlreadyInitialized))
    );
    assert_eq!(
        core.mock_all_auths()
            .try_set_admin_contract(&governor, &admin_id),
        Err(Ok(StreamError::GovernanceAlreadyInitialized))
    );

    // Re-wiring after unrelated lifecycle changes and a governance bootstrap
    // is still refused.
    let admin = StreamAdminClient::new(env, &admin_id);
    let signer_a = Address::generate(env);
    let signer_b = Address::generate(env);
    admin.mock_all_auths().governance_bootstrap(
        &governor,
        &vec![env, signer_a, signer_b],
        &DEFAULT_VETO_WINDOW_SECONDS,
    );
    assert_eq!(
        core.mock_all_auths()
            .try_set_admin_contract(&governor, &rogue_id),
        Err(Ok(StreamError::GovernanceAlreadyInitialized))
    );
    // The original wiring still only trusts the same admin.
    assert_eq!(
        core.mock_all_auths()
            .try_admin_apply(&rogue_id, &governor, &AdminAction::SetFeeBps(1)),
        Err(Ok(StreamError::NotAuthorized))
    );
    assert_eq!(core.mock_all_auths().treasury_status(&f.token).fee_bps, 0);
}

// --------------------------------------------------------- payload-level abuse

#[test]
fn replayed_stale_and_mismatched_admin_payloads_are_refused() {
    let f = crate::fixture::Fixture::setup_quiet();
    let admin = f.admin.mock_all_auths();
    let core = f.core.mock_all_auths();
    let target = Address::generate(&f.env);
    let stranger = Address::generate(&f.env);

    let s0 = f.create_stream(DEPOSIT / 8, 0, 10 * DAY, true);
    let s1 = f.create_stream(DEPOSIT / 8, 0, 10 * DAY, true);
    let s2 = f.create_stream(DEPOSIT / 8, 0, 10 * DAY, true);
    let s3 = f.create_stream(DEPOSIT / 8, 0, 10 * DAY, true);

    // Ownership: replayed accept, wrong caller, wrong stream, cancel, expiry.
    admin.propose_ownership_transfer(&f.sender, &s0, &target);
    assert_eq!(
        admin
            .try_accept_ownership_transfer(&stranger, &s0)
            .unwrap_err()
            .unwrap(),
        StreamError::NotAuthorized
    );
    admin.accept_ownership_transfer(&target, &s0);
    assert_eq!(
        core.get_stream(&s0).sender,
        target,
        "accepted transfer moves the role once"
    );
    assert_eq!(
        admin
            .try_accept_ownership_transfer(&target, &s0)
            .unwrap_err()
            .unwrap(),
        StreamError::NoPendingOwnership
    );

    admin.propose_ownership_transfer(&f.sender, &s1, &target);
    assert_eq!(
        admin
            .try_accept_ownership_transfer(&target, &s2)
            .unwrap_err()
            .unwrap(),
        StreamError::NoPendingOwnership,
        "a payload naming a different stream has no proposal"
    );
    admin.cancel_ownership_transfer(&f.sender, &s1);
    assert_eq!(
        admin
            .try_accept_ownership_transfer(&target, &s1)
            .unwrap_err()
            .unwrap(),
        StreamError::NoPendingOwnership,
        "execution after cancellation is refused"
    );

    admin.propose_ownership_transfer(&f.sender, &s1, &target);
    f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS + 1);
    assert_eq!(
        admin
            .try_accept_ownership_transfer(&target, &s1)
            .unwrap_err()
            .unwrap(),
        StreamError::OwnershipProposalExpired
    );

    // Sender transfer: replay, wrong recipient/stream, expiry.
    let new_sender = Address::generate(&f.env);
    admin.propose_sender_transfer(&f.sender, &s2, &new_sender, &1, &false);
    assert_eq!(
        admin
            .try_accept_sender_transfer(&stranger, &s2, &1)
            .unwrap_err()
            .unwrap(),
        StreamError::SenderTransferNotConsenter
    );
    admin.accept_sender_transfer(&f.recipient, &s2, &1);
    assert_eq!(
        admin
            .try_accept_sender_transfer(&f.recipient, &s2, &1)
            .unwrap_err()
            .unwrap(),
        StreamError::SenderTransferNotFound,
        "replayed sender-transfer accept is refused"
    );

    admin.propose_sender_transfer(&f.sender, &s3, &new_sender, &2, &false);
    assert_eq!(
        admin
            .try_accept_sender_transfer(&f.recipient, &s3, &3)
            .unwrap_err()
            .unwrap(),
        StreamError::SenderTransferNonceMismatch
    );
    assert_eq!(
        admin
            .try_accept_sender_transfer(&f.recipient, &s0, &2)
            .unwrap_err()
            .unwrap(),
        StreamError::SenderTransferNotFound,
        "a payload naming a different stream has no proposal"
    );
    f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS + 1);
    assert_eq!(
        admin
            .try_accept_sender_transfer(&f.recipient, &s3, &2)
            .unwrap_err()
            .unwrap(),
        StreamError::SenderTransferExpired
    );

    // Rate change: replay, wrong stream, cancel, expiry.
    let s4 = f.create_stream(DEPOSIT / 8, 0, 10 * DAY, true);
    let s5 = f.create_stream(DEPOSIT / 8, 0, 10 * DAY, true);
    let s6 = f.create_stream(DEPOSIT / 8, 0, 10 * DAY, true);
    admin.propose_rate_change(&f.sender, &s4, &2);
    assert_eq!(
        admin
            .try_accept_rate_change(&stranger, &s4)
            .unwrap_err()
            .unwrap(),
        StreamError::NotAuthorized
    );
    admin.accept_rate_change(&f.recipient, &s4);
    assert_eq!(
        admin
            .try_accept_rate_change(&f.recipient, &s4)
            .unwrap_err()
            .unwrap(),
        StreamError::NoPendingRateChange,
        "replayed rate-change accept is refused"
    );

    admin.propose_rate_change(&f.sender, &s5, &2);
    assert_eq!(
        admin
            .try_accept_rate_change(&f.recipient, &s6)
            .unwrap_err()
            .unwrap(),
        StreamError::NoPendingRateChange,
        "a payload naming a different stream has no proposal"
    );
    admin.cancel_rate_change(&f.sender, &s5);
    assert_eq!(
        admin
            .try_accept_rate_change(&f.recipient, &s5)
            .unwrap_err()
            .unwrap(),
        StreamError::NoPendingRateChange,
        "execution after cancellation is refused"
    );

    admin.propose_rate_change(&f.sender, &s5, &2);
    f.advance_time(RATE_PROPOSAL_TTL_SECONDS + 1);
    assert_eq!(
        admin
            .try_accept_rate_change(&f.recipient, &s5)
            .unwrap_err()
            .unwrap(),
        StreamError::RateProposalExpired
    );

    // Governance proposal replay through the timelock.
    let signer_a = Address::generate(&f.env);
    let signer_b = Address::generate(&f.env);
    admin.governance_bootstrap(
        &f.governor,
        &vec![&f.env, signer_a.clone(), signer_b.clone()],
        &DEFAULT_VETO_WINDOW_SECONDS,
    );
    let proposal = admin.governance_propose(&signer_a, &GovernanceAction::SetFeeBps(7));
    admin.governance_sign(&signer_a, &proposal);
    admin.governance_sign(&signer_b, &proposal);
    f.advance_time(DEFAULT_VETO_WINDOW_SECONDS + 1);
    let executor = Address::generate(&f.env);
    admin.governance_execute(&executor, &proposal);
    assert_eq!(core.treasury_status(&f.token).fee_bps, 7);
    assert_eq!(
        admin
            .try_governance_execute(&executor, &proposal)
            .unwrap_err()
            .unwrap(),
        StreamError::GovernanceAlreadyExecuted,
        "governance execution cannot be replayed"
    );
    // The direct path stays closed after bootstrap: the timelock is the only
    // path, even if a caller holds the governor key.
    assert_eq!(
        admin
            .try_set_fee_bps(&f.governor, &9)
            .unwrap_err()
            .unwrap(),
        StreamError::GovernanceTimelockRequired
    );

    // Vetoed proposal cannot execute.
    let vetoed = admin.governance_propose(&signer_a, &GovernanceAction::SetFeeBps(8));
    admin.governance_sign(&signer_a, &vetoed);
    admin.governance_veto(&signer_b, &vetoed);
    f.advance_time(DEFAULT_VETO_WINDOW_SECONDS + 1);
    assert_eq!(
        admin
            .try_governance_execute(&executor, &vetoed)
            .unwrap_err()
            .unwrap(),
        StreamError::GovernanceAlreadyVetoed
    );
    assert_eq!(core.treasury_status(&f.token).fee_bps, 7);
}

#[test]
fn non_conserving_split_and_merge_payloads_are_rejected_by_core() {
    let f = crate::fixture::Fixture::setup_quiet();
    let core = f.core.mock_all_auths();
    f.advance_time(DAY);
    let a = f.create_stream(DEPOSIT / 2, 0, 10 * DAY, false);
    let b = f.create_stream(DEPOSIT / 2, 0, 10 * DAY, false);
    let parent = core.get_stream(&a);
    let second = core.get_stream(&b);

    let good_child = dummy_child(&f.env, &parent);
    let mut inflated = good_child.clone();
    inflated.stream.deposit = parent.deposit * 2;
    let mut wrong_party = good_child.clone();
    wrong_party.stream.recipient = Address::generate(&f.env);

    // Split payload that does not conserve value.
    trace::clear();
    assert_eq!(
        core.try_admin_apply_lineage_split(&f.admin_id, &a, &good_child, &inflated),
        Err(Ok(StreamError::MathOverflow))
    );
    assert!(trace::drain().contains(&Branch::LineageConservationViolated));

    // Split payload that redirects a child to a different recipient.
    trace::clear();
    assert_eq!(
        core.try_admin_apply_lineage_split(&f.admin_id, &a, &wrong_party, &good_child),
        Err(Ok(StreamError::MathOverflow))
    );
    assert!(trace::drain().contains(&Branch::LineageConservationViolated));

    // Merge payload whose merged record does not conserve value.
    let merged = dummy_child(&f.env, &parent);
    let mut bad_merge = merged.clone();
    bad_merge.stream.deposit = parent.deposit + second.deposit + 1;
    bad_merge.stream.start_time = parent.start_time;
    bad_merge.stream.end_time = parent.end_time;
    bad_merge.stream.withdrawn = parent.withdrawn + second.withdrawn;
    trace::clear();
    assert_eq!(
        core.try_admin_apply_lineage_merge(&f.admin_id, &a, &b, &bad_merge),
        Err(Ok(StreamError::MathOverflow))
    );
    assert!(trace::drain().contains(&Branch::LineageConservationViolated));

    // The refused payloads left the parents untouched and live.
    assert_eq!(core.get_stream(&a).status, StreamStatus::Active);
    assert_eq!(core.get_stream(&a).deposit, parent.deposit);
    assert_eq!(core.get_stream(&b).status, StreamStatus::Active);
    assert_eq!(core.get_stream(&b).deposit, second.deposit);
}

#[test]
fn boundary_ids_and_amounts_reach_core_checks_as_the_wired_admin() {
    let f = crate::fixture::Fixture::setup_quiet();
    let admin = f.admin.mock_all_auths();
    let core = f.core.mock_all_auths();

    // Max stream id and max batch bounds are business errors after the admin
    // boundary, never authorization failures.
    assert_eq!(
        core.try_admin_withdraw_one(&f.admin_id, &u64::MAX, &f.recipient)
            .unwrap_err()
            .unwrap(),
        StreamError::StreamNotFound
    );
    assert_eq!(
        core.try_admin_expire_condition(&f.admin_id, &u64::MAX)
            .unwrap_err()
            .unwrap(),
        StreamError::ConditionNotFound
    );
    let child = dummy_child(&f.env, &Stream {
        id: 0,
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: 0,
        withdrawn: 0,
        start_time: 0,
        end_time: 1,
        cancelable: false,
        status: StreamStatus::Active,
        use_oracle: Some(false),
    });
    assert_eq!(
        core.try_admin_apply_lineage_split(&f.admin_id, &u64::MAX, &child, &child)
            .unwrap_err()
            .unwrap(),
        StreamError::StreamNotFound
    );
    assert_eq!(
        core.try_admin_apply_lineage_merge(&f.admin_id, &u64::MAX, &u64::MAX, &child)
            .unwrap_err()
            .unwrap(),
        StreamError::StreamNotFound
    );

    // Zero and over-cap direct admin amounts hit the admin's own validation.
    admin.set_fee_bps(&f.governor, &0);
    assert_eq!(core.treasury_status(&f.token).fee_bps, 0);
    assert_eq!(
        admin
            .try_set_fee_bps(&f.governor, &(MAX_FEE_BPS + 1))
            .unwrap_err()
            .unwrap(),
        StreamError::FeeRateTooHigh
    );
}
