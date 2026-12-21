//! Storage TTL / rent-extension coverage for stream-admin records (#897).
//!
//! Coverage table. Every record type owned by this contract, its storage
//! class, expected TTL behaviour (threshold 200_000 / extend 500_000
//! ledgers everywhere, ADR 0008), and the entrypoints that must extend it.
//! A simulated read/view cannot commit a TTL extension; only a submitted
//! transaction touching the record does, so "extend on touch" below means
//! mutating entrypoints (and views only when actually submitted).
//!
//! | Record | Class | Create | Extend on touch | Terminal |
//! |---|---|---|---|---|
//! | AdminDataKey::CoreContract/Governor | instance | constructor | accept_governor, governance/policy writes | n/a (config) |
//! | GovernanceDataKey::Signers/VetoWindow/ProposalCount | instance | governance_bootstrap | propose/sign/veto/execute (put_proposal) | n/a (config) |
//! | GovernanceDataKey::Proposal(id) | persistent | governance_propose | sign/veto/execute, proposal getter | executed/vetoed: archives by design if untouched |
//! | PolicyDataKey::Admin/PendingAdmin/TimelockDelay | instance | policy_init | handoff propose/accept/cancel, set delay | n/a (config) |
//! | PolicyDataKey::QueuedAsset(addr) | persistent | policy_propose_asset | queued-asset getter, execute touches then removes | removed on execute |
//! | OwnershipDataKey::PendingOwnership(id) | persistent | propose_ownership_transfer | accept/cancel/expire, pending getter | removed on accept/cancel/expire |
//! | OwnershipDataKey::PendingSenderTransfer(id) | persistent | propose_sender_transfer | accept/cancel/expire, pending getter | removed on accept/cancel/expire |
//! | ScheduleDataKey::Intent(id) | persistent | schedule_stream/import | execute/cancel/reclaim, get_intent | terminal status: archives by design if untouched |
//! | ScheduleDataKey::SenderIntents(addr) | persistent | schedule_stream/import | sender_intents getter, new intent | index: kept warm by use |
//! | ScheduleDataKey::NextIntentId | persistent | first schedule_stream | every schedule_stream | never archives while intents exist |
//! | SponsorKey::SponsorConfig(addr) | persistent | register_sponsor | sponsored_withdraw validation, set-active | config: kept warm by use |
//! | SponsorKey::OperatorKey(addr) | persistent | register_sponsor | sponsored_withdraw validation, rotate | config: kept warm by use |
//! | SponsorKey::BeneficiaryKey(addr) | persistent | enroll_beneficiary | sponsored_withdraw validation | config: kept warm by use |
//! | SponsorKey::SponsorPeriod(addr) | persistent | register_sponsor | sponsored claim, period getter | window record: archives by design if sponsor idle |
//! | SponsorKey::BeneficiarySpend(s,b) | persistent | first sponsored claim | sponsored claim, spend getter | window record: archives by design if idle |
//! | SponsorKey::ClaimNonce(s,b,n) | persistent | sponsored claim | none needed | replay record: archives by design |
//! | RateDataKey::PendingRateChange(id) | instance | propose_rate_change | accept/cancel, pending getter | removed on accept/cancel/expire |
//!
//! Core-owned records (disputes, oracle config, streams) are not admin
//! storage and are out of scope here; admin entrypoints dispatch to core.
#![cfg(test)]

use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{token::StellarAssetClient, Address, BytesN, Vec};

use crate::fixture::{Fixture, DEPOSIT};
use crate::governance::{GovernanceDataKey, DEFAULT_VETO_WINDOW_SECONDS};
use crate::ownership::OwnershipDataKey;
use crate::policy::PolicyDataKey;
use crate::schedule::ScheduleDataKey;
use crate::sponsor::SponsorKey;
use crate::GovernanceAction;

const DAY: u64 = 24 * 60 * 60;
const THRESHOLD: u32 = 200_000;
const EXTEND: u32 = 500_000;
/// Advance far enough that a freshly extended entry drops below threshold.
const PAST_THRESHOLD: u32 = EXTEND - THRESHOLD + 1;

fn persistent_ttl<K>(f: &Fixture, key: &K) -> u32
where
    K: soroban_sdk::IntoVal<soroban_sdk::Env, soroban_sdk::Val>,
{
    f.env
        .as_contract(&f.admin_id, || f.env.storage().persistent().get_ttl(key))
}

fn instance_ttl(f: &Fixture) -> u32 {
    f.env
        .as_contract(&f.admin_id, || f.env.storage().instance().get_ttl())
}

fn advance_ledgers(f: &Fixture, ledgers: u32) {
    f.env.ledger().with_mut(|li| li.sequence_number += ledgers);
}

fn addrs(f: &Fixture, list: &[Address]) -> Vec<Address> {
    let mut v = Vec::new(&f.env);
    for a in list {
        v.push_back(a.clone());
    }
    v
}

#[test]
fn governance_proposal_and_instance_extend_on_sign_after_ledger_advance() {
    let f = Fixture::setup_quiet();
    let a = Address::generate(&f.env);
    let b = Address::generate(&f.env);
    f.admin.mock_all_auths().governance_bootstrap(
        &f.governor,
        &addrs(&f, &[a.clone(), b.clone()]),
        &DEFAULT_VETO_WINDOW_SECONDS,
    );
    assert_eq!(instance_ttl(&f), EXTEND);

    let id = f
        .admin
        .mock_all_auths()
        .governance_propose(&a, &GovernanceAction::SetFeeBps(100));
    let key = GovernanceDataKey::Proposal(id);
    assert_eq!(persistent_ttl(&f, &key), EXTEND, "set on create");

    advance_ledgers(&f, PAST_THRESHOLD);
    assert!(persistent_ttl(&f, &key) < THRESHOLD);
    assert!(instance_ttl(&f) < THRESHOLD);

    // A pending proposal must not archive before its deadline under normal
    // interaction: signing extends both the proposal and the instance.
    f.admin.mock_all_auths().governance_sign(&a, &id);
    assert_eq!(persistent_ttl(&f, &key), EXTEND, "extend on touch");
    assert_eq!(instance_ttl(&f), EXTEND, "instance extend on touch");
}

#[test]
fn policy_queued_asset_ttl_and_terminal_removal() {
    let f = Fixture::setup_quiet();
    let admin = Address::generate(&f.env);
    f.admin.mock_all_auths().policy_init(&f.governor, &admin);
    assert_eq!(instance_ttl(&f), EXTEND);

    f.admin
        .mock_all_auths()
        .policy_propose_asset(&f.token, &false);
    let key = PolicyDataKey::QueuedAsset(f.token.clone());
    assert_eq!(persistent_ttl(&f, &key), EXTEND, "set on create");

    advance_ledgers(&f, PAST_THRESHOLD);
    assert!(persistent_ttl(&f, &key) < THRESHOLD);
    // Submitted touch through the getter path extends (a simulated read
    // would not commit this on-chain).
    assert!(f.admin.policy_get_queued_asset(&f.token).is_some());
    assert_eq!(persistent_ttl(&f, &key), EXTEND, "extend on touch");

    // Terminal: executing after the timelock removes the queued record.
    f.advance_time(30 * DAY);
    f.admin.mock_all_auths().policy_execute_asset(&f.token);
    assert!(f.admin.policy_get_queued_asset(&f.token).is_none());
}

#[test]
fn scheduled_intent_counter_and_index_extend_on_touch() {
    let f = Fixture::setup_quiet();
    // schedule_stream pulls escrow through the admin contract.
    StellarAssetClient::new(&f.env, &f.token).approve(
        &f.sender,
        &f.admin_id,
        &(10 * DEPOSIT),
        &1_000_000u32,
    );
    let now = f.env.ledger().timestamp();
    let schedule = |start_in: u64| {
        f.admin.mock_all_auths().schedule_stream(
            &f.sender,
            &f.recipient,
            &f.token,
            &(DEPOSIT / 10),
            &(now + start_in),
            &(now + start_in + 10 * DAY),
            &false,
            &0,
            &1,
            &1_000_000,
            &now,
            &(now + 365 * DAY),
        )
    };
    let id = schedule(DAY);
    let intent_key = ScheduleDataKey::Intent(id);
    let index_key = ScheduleDataKey::SenderIntents(f.sender.clone());
    assert_eq!(persistent_ttl(&f, &intent_key), EXTEND, "intent set");
    assert_eq!(persistent_ttl(&f, &index_key), EXTEND, "index set");
    assert_eq!(
        persistent_ttl(&f, &ScheduleDataKey::NextIntentId),
        EXTEND,
        "counter set (regression: it was never extended)"
    );

    // Long-lived intent: repeated interaction keeps it non-archivable well
    // past one extension period, before its 365-day deadline.
    advance_ledgers(&f, PAST_THRESHOLD);
    assert!(persistent_ttl(&f, &intent_key) < THRESHOLD);
    let _ = f.admin.get_intent(&id);
    assert_eq!(persistent_ttl(&f, &intent_key), EXTEND, "intent touch");
    let _ = f.admin.sender_intents(&f.sender, &0, &10);
    assert_eq!(persistent_ttl(&f, &index_key), EXTEND, "index touch");

    advance_ledgers(&f, PAST_THRESHOLD);
    let id2 = schedule(2 * DAY);
    assert_eq!(id2, id + 1, "counter never reset");
    assert_eq!(
        persistent_ttl(&f, &ScheduleDataKey::NextIntentId),
        EXTEND,
        "counter extend on touch"
    );
}

#[test]
fn ownership_and_sender_proposals_extend_on_touch() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
    let new_recipient = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.recipient, &id, &new_recipient);
    let key = OwnershipDataKey::PendingOwnership(id);
    assert_eq!(persistent_ttl(&f, &key), EXTEND, "set on create");

    let new_sender = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .propose_sender_transfer(&f.sender, &id, &new_sender, &1u64, &true);
    let skey = OwnershipDataKey::PendingSenderTransfer(id);
    assert_eq!(persistent_ttl(&f, &skey), EXTEND, "set on create");

    advance_ledgers(&f, PAST_THRESHOLD);
    assert!(persistent_ttl(&f, &key) < THRESHOLD);
    assert!(f.admin.pending_ownership_transfer(&id).is_some());
    assert_eq!(persistent_ttl(&f, &key), EXTEND, "extend on touch");
    assert!(f.admin.pending_sender_transfer(&id).is_some());
    assert_eq!(persistent_ttl(&f, &skey), EXTEND, "extend on touch");
}

#[test]
fn sponsor_records_extend_on_touch() {
    let f = Fixture::setup_quiet();
    let sponsor = Address::generate(&f.env);
    let op_key = BytesN::from_array(&f.env, &[7u8; 32]);
    f.admin
        .mock_all_auths()
        .register_sponsor(&sponsor, &f.token, &DEPOSIT, &DEPOSIT, &DAY, &op_key);
    let ben_key = BytesN::from_array(&f.env, &[9u8; 32]);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&f.recipient, &ben_key);

    let config_key = SponsorKey::SponsorConfig(sponsor.clone());
    let operator_key = SponsorKey::OperatorKey(sponsor.clone());
    let beneficiary_key = SponsorKey::BeneficiaryKey(f.recipient.clone());
    let period_key = SponsorKey::SponsorPeriod(sponsor.clone());
    for key in [&config_key, &operator_key, &beneficiary_key, &period_key] {
        assert_eq!(persistent_ttl(&f, key), EXTEND, "set on create");
    }

    advance_ledgers(&f, PAST_THRESHOLD);
    assert!(persistent_ttl(&f, &config_key) < THRESHOLD);
    // The sponsored-claim validation path reads config/operator/beneficiary
    // through these getters; touching them must extend (regression: an
    // actively used sponsor could previously go cold).
    f.env.as_contract(&f.admin_id, || {
        assert!(crate::sponsor::get_config(&f.env, &sponsor).is_some());
        assert!(crate::sponsor::get_operator_key(&f.env, &sponsor).is_some());
        assert!(crate::sponsor::get_beneficiary_key(&f.env, &f.recipient).is_some());
    });
    assert_eq!(persistent_ttl(&f, &config_key), EXTEND, "config touch");
    assert_eq!(persistent_ttl(&f, &operator_key), EXTEND, "operator touch");
    assert_eq!(
        persistent_ttl(&f, &beneficiary_key),
        EXTEND,
        "beneficiary touch"
    );
    let _ = f.admin.sponsor_period_spend(&sponsor);
    assert_eq!(persistent_ttl(&f, &period_key), EXTEND, "period touch");
}

#[test]
fn rate_proposal_instance_ttl_extends_on_touch() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
    f.advance_time(2 * DAY);
    let per_second = DEPOSIT / (10 * DAY as i128);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &per_second);
    assert_eq!(instance_ttl(&f), EXTEND, "set on create");

    advance_ledgers(&f, PAST_THRESHOLD);
    assert!(instance_ttl(&f) < THRESHOLD);
    assert!(f.admin.pending_rate_change(&id).is_some());
    assert_eq!(instance_ttl(&f), EXTEND, "extend on touch");
}
