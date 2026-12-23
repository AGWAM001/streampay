//! Error-surface firing matrix, stream-admin contract (issue #830).
//!
//! Restores the per-branch firing matrix deleted in the #441 split
//! (`error_surface_test.rs`, 3,047 lines pre-`50b10cfd`), split-aware:
//! every branch in this crate's registry is probed here through a real
//! admin entrypoint, driving the real core contract cross-contract where
//! the rejection fires in a core setter (the documented transitive
//! branches), asserting the exact `StreamError` code and that this exact
//! branch fired (the test-only branch traces of both crates).
//!
//! The core-attributed branches are probed by the core crate's matrix;
//! the partition test below proves the two registries together account
//! for every branch, the merged matrix has no duplicate
//! `(entrypoint, condition)` row (with a seeded-duplicate negative
//! demo), retired codes (2, 3, and the session-key codes) are
//! unreachable from both registries, and the defensive set is exactly
//! the documented one. The error catalog (`docs/errors.md`, issue #81
//! scope) documents codes; it does not prove firing — this matrix and
//! its core counterpart do.

#![cfg(test)]

use std::vec::Vec;

use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, BytesN};

use crate::fixture::Fixture;
use crate::refusing_fixture::RefusingFixture;
use crate::surface::{trace, Branch, Reachability};
use streampay_contract::surface::{
    trace as core_trace, Branch as CoreBranch, Reachability as CoreReachability, RETIRED_CODES,
};
use streampay_contract::{MAX_FEE_BPS, MIN_STREAM_DEPOSIT};
use streampay_types::{
    StreamError, MAX_DURATION_SECONDS, MAX_RATE_SEGMENTS, MAX_WITHDRAW_BATCH,
    OWNERSHIP_PROPOSAL_TTL_SECONDS, RATE_PROPOSAL_TTL_SECONDS,
};

const DAY: u64 = 24 * 60 * 60;
const DEPOSIT: i128 = 10_000_000_000;
const RATE_PER_SECOND: i128 = DEPOSIT / (10 * DAY) as i128;

/// Unwraps the contract's rejection into its `StreamError`.
macro_rules! rejected {
    ($call:expr) => {
        $call
            .expect_err("expected the contract to reject the call")
            .unwrap()
    };
}

/// Reads the per-entry rejection out of a `withdraw_many` batch that itself
/// succeeded — reporting an entry as skipped *is* success for the call.
macro_rules! skipped {
    ($call:expr) => {{
        let rows = crate::withdraw_many_test::batch_rows(
            $call
                .expect("expected the batch call to succeed")
                .expect("expected no whole-batch rejection"),
        );
        match rows.first() {
            Some(Err(error)) => *error,
            _ => panic!("expected the entry to be skipped"),
        }
    }};
}

/// Applies `count` accepted rate changes, one per second.
fn fill_rate_segments(f: &Fixture, id: u64, count: u32) {
    for _ in 0..count {
        f.advance_time(1);
        f.admin
            .mock_all_auths()
            .propose_rate_change(&f.sender, &id, &RATE_PER_SECOND);
        f.admin
            .mock_all_auths()
            .accept_rate_change(&f.recipient, &id);
    }
}

fn set_stream_policy(f: &Fixture, policy: streampay_types::StreamPolicy) {
    f.admin
        .mock_all_auths()
        .set_stream_policy(&f.governor, &Some(f.token.clone()), &policy);
}

/// Pins the governance rate bounds for the stream's token.
fn set_rate_policy(f: &Fixture, min_rate: i128, max_rate: i128) {
    set_stream_policy(
        f,
        streampay_types::StreamPolicy {
            min_deposit: 0,
            min_duration: 0,
            max_duration: 0,
            min_rate,
            max_rate,
        },
    );
}

/// A stream template for the policy-floor probes.
fn template(
    f: &Fixture,
    duration: u64,
    min_deposit: i128,
    max_deposit: i128,
) -> streampay_types::StreamTemplate {
    streampay_types::StreamTemplate {
        id: 1,
        version: 1,
        token: f.token.clone(),
        duration,
        cancelable: true,
        use_oracle: false,
        min_deposit,
        max_deposit,
        created_at: 0,
    }
}

fn schedule_intent(f: &Fixture, execute_after: u64, expires_at: u64) -> u64 {
    // Scheduling escrows through the admin contract, so the sender must
    // approve it (the fixture only approves core).
    soroban_sdk::token::StellarAssetClient::new(&f.env, &f.token).approve(
        &f.sender,
        &f.admin_id,
        &(10 * DEPOSIT),
        &1_000_000u32,
    );
    let now = f.env.ledger().timestamp();
    f.admin.mock_all_auths().schedule_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &DEPOSIT,
        &(now + 2 * DAY),
        &(now + 3 * DAY),
        &false,
        &0,
        &1,
        &0,
        &execute_after,
        &expires_at,
    )
}

// ------------------------------------------- sponsorship probe scaffolding ---
//
// The rejectable sponsorship branches all fire *before* signature
// verification, so dummy signatures never reach verification.

fn register_sponsor(f: &Fixture, sponsor: &Address, period: i128, beneficiary: i128) {
    let op_key = BytesN::from_array(&f.env, &[1u8; 32]);
    f.admin.mock_all_auths().register_sponsor(
        sponsor,
        &f.token,
        &period,
        &beneficiary,
        &DAY,
        &op_key,
    );
}

fn enroll(f: &Fixture, b: &Address) {
    let key = BytesN::from_array(&f.env, &[2u8; 32]);
    f.admin.mock_all_auths().enroll_beneficiary(b, &key);
}

fn sponsored_claim(
    f: &Fixture,
    sponsor: &Address,
    id: u64,
    amount: i128,
    nonce: u64,
    deadline: u64,
) -> Result<Result<(), soroban_sdk::ConversionError>, Result<StreamError, soroban_sdk::InvokeError>>
{
    let sig = BytesN::from_array(&f.env, &[0u8; 64]);
    f.admin.mock_all_auths().try_sponsored_withdraw(
        sponsor,
        &f.recipient,
        &id,
        &amount,
        &nonce,
        &deadline,
        &sig,
        &sig,
    )
}

// ------------------------------------------------------- governance probes ---

struct Governed {
    f: Fixture,
    a: Address,
    b: Address,
}

impl Governed {
    fn new() -> Self {
        Self::with_window(crate::DEFAULT_VETO_WINDOW_SECONDS)
    }

    fn with_window(window: u64) -> Self {
        let f = Fixture::setup_quiet();
        let a = Address::generate(&f.env);
        let b = Address::generate(&f.env);
        let mut set = soroban_sdk::Vec::new(&f.env);
        set.push_back(a.clone());
        set.push_back(b.clone());
        f.admin
            .mock_all_auths()
            .governance_bootstrap(&f.governor, &set, &window);
        Governed { f, a, b }
    }

    fn propose_fee(&self, caller: &Address, new_fee_bps: u32) -> u64 {
        self.f
            .admin
            .mock_all_auths()
            .governance_propose(caller, &crate::GovernanceAction::SetFeeBps(new_fee_bps))
    }

    fn mature(&self) {
        self.f.advance_time(crate::DEFAULT_VETO_WINDOW_SECONDS + 1);
    }
}

fn probe(branch: Branch) -> Option<StreamError> {
    match branch {
        Branch::GovernanceNotInitialized => {
            let f = Fixture::setup_quiet();
            let stranger = Address::generate(&f.env);
            Some(rejected!(f.admin.mock_all_auths().try_governance_propose(
                &stranger,
                &crate::GovernanceAction::SetFeeBps(100)
            )))
        }
        Branch::GovernanceAlreadyInitialized => {
            let g = Governed::new();
            let mut set = soroban_sdk::Vec::new(&g.f.env);
            set.push_back(g.a.clone());
            set.push_back(g.b.clone());
            Some(rejected!(g
                .f
                .admin
                .mock_all_auths()
                .try_governance_bootstrap(
                    &g.f.governor,
                    &set,
                    &crate::DEFAULT_VETO_WINDOW_SECONDS
                )))
        }
        Branch::NotGovernanceSigner => {
            let g = Governed::new();
            let stranger = Address::generate(&g.f.env);
            Some(rejected!(g
                .f
                .admin
                .mock_all_auths()
                .try_governance_propose(
                    &stranger,
                    &crate::GovernanceAction::SetFeeBps(100)
                )))
        }
        Branch::GovernanceDuplicateSigner => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let mut set = soroban_sdk::Vec::new(&f.env);
            set.push_back(a.clone());
            set.push_back(a.clone());
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_governance_bootstrap(
                    &f.governor,
                    &set,
                    &crate::DEFAULT_VETO_WINDOW_SECONDS,
                )))
        }
        Branch::GovernanceSignerSetEmpty => {
            let f = Fixture::setup_quiet();
            let set = soroban_sdk::Vec::new(&f.env);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_governance_bootstrap(
                    &f.governor,
                    &set,
                    &crate::DEFAULT_VETO_WINDOW_SECONDS,
                )))
        }
        Branch::GovernanceTooManySigners => {
            let f = Fixture::setup_quiet();
            let mut set = soroban_sdk::Vec::new(&f.env);
            for _ in 0..crate::MAX_SIGNERS + 1 {
                set.push_back(Address::generate(&f.env));
            }
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_governance_bootstrap(
                    &f.governor,
                    &set,
                    &crate::DEFAULT_VETO_WINDOW_SECONDS,
                )))
        }
        Branch::GovernanceSignersNotDistinct => {
            let f = Fixture::setup_quiet();
            let mut set = soroban_sdk::Vec::new(&f.env);
            set.push_back(Address::generate(&f.env));
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_governance_bootstrap(
                    &f.governor,
                    &set,
                    &crate::DEFAULT_VETO_WINDOW_SECONDS,
                )))
        }
        Branch::GovernanceProposalNotFound => {
            let g = Governed::new();
            let id = g.propose_fee(&g.a, 100);
            assert_eq!(id, 1);
            Some(rejected!(g
                .f
                .admin
                .mock_all_auths()
                .try_governance_sign(&g.b, &(id + 999))))
        }
        Branch::GovernanceVetoWindowOpen => {
            let g = Governed::new();
            let id = g.propose_fee(&g.a, 100);
            g.f.admin.mock_all_auths().governance_sign(&g.a, &id);
            g.f.admin.mock_all_auths().governance_sign(&g.b, &id);
            Some(rejected!(g
                .f
                .admin
                .mock_all_auths()
                .try_governance_execute(&Address::generate(&g.f.env), &id)))
        }
        Branch::GovernanceVetoWindowClosed => {
            let g = Governed::new();
            let id = g.propose_fee(&g.a, 100);
            g.mature();
            Some(rejected!(g
                .f
                .admin
                .mock_all_auths()
                .try_governance_veto(&g.b, &id)))
        }
        Branch::GovernanceVetoWindowTooShort => {
            let f = Fixture::setup_quiet();
            let mut set = soroban_sdk::Vec::new(&f.env);
            set.push_back(Address::generate(&f.env));
            set.push_back(Address::generate(&f.env));
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_governance_bootstrap(
                    &f.governor,
                    &set,
                    &(crate::MIN_VETO_WINDOW_SECONDS - 1),
                )))
        }
        Branch::GovernanceAlreadyVetoed => {
            let g = Governed::new();
            let id = g.propose_fee(&g.a, 100);
            g.f.admin.mock_all_auths().governance_veto(&g.b, &id);
            Some(rejected!(g
                .f
                .admin
                .mock_all_auths()
                .try_governance_execute(&Address::generate(&g.f.env), &id)))
        }
        Branch::GovernanceAlreadyExecuted => {
            let g = Governed::new();
            let id = g.propose_fee(&g.a, 100);
            g.f.admin.mock_all_auths().governance_sign(&g.a, &id);
            g.f.admin.mock_all_auths().governance_sign(&g.b, &id);
            g.mature();
            let executor = Address::generate(&g.f.env);
            g.f.admin
                .mock_all_auths()
                .governance_execute(&executor, &id);
            Some(rejected!(g
                .f
                .admin
                .mock_all_auths()
                .try_governance_execute(&executor, &id)))
        }
        Branch::GovernanceDuplicateSignature => {
            let g = Governed::new();
            let id = g.propose_fee(&g.a, 100);
            g.f.admin.mock_all_auths().governance_sign(&g.a, &id);
            Some(rejected!(g
                .f
                .admin
                .mock_all_auths()
                .try_governance_sign(&g.a, &id)))
        }
        Branch::GovernanceSignaturesInsufficient => {
            let g = Governed::new();
            let id = g.propose_fee(&g.a, 100);
            g.f.admin.mock_all_auths().governance_sign(&g.a, &id);
            g.mature();
            Some(rejected!(g
                .f
                .admin
                .mock_all_auths()
                .try_governance_execute(&Address::generate(&g.f.env), &id)))
        }
        Branch::GovernanceTimelockRequired => {
            let g = Governed::new();
            Some(rejected!(g
                .f
                .admin
                .mock_all_auths()
                .try_set_fee_bps(&g.f.governor, &100)))
        }
        Branch::ScheduleDepositBelowMinimum => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.admin.mock_all_auths().try_schedule_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &(MIN_STREAM_DEPOSIT - 1),
                &(now + 2 * DAY),
                &(now + 3 * DAY),
                &false,
                &0,
                &1,
                &0,
                &(now + DAY),
                &(now + 2 * DAY),
            )))
        }
        Branch::ScheduleInvalidParameters => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.admin.mock_all_auths().try_schedule_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &(now + 2 * DAY),
                &(now + 3 * DAY),
                &false,
                &0,
                &0,
                &0,
                &now,
                &(now + DAY),
            )))
        }
        Branch::IntentNotFound => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.admin.try_get_intent(&999)))
        }
        Branch::CapacityOverflow => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.admin.mock_all_auths().try_schedule_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &i128::MAX,
                &(now + 2 * DAY),
                &(now + 2 * DAY + 2 * 365 * DAY),
                &false,
                &0,
                &1,
                &0,
                &now,
                &(now + DAY),
            )))
        }
        Branch::IntentNotPending => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now, now + DAY);
            let _ = f
                .admin
                .mock_all_auths()
                .execute_scheduled(&id, &f.recipient);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_execute_scheduled(&id, &f.recipient,)))
        }
        Branch::IntentNotExpired => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now, now + DAY);
            Some(rejected!(f.admin.try_reclaim_expired(&id)))
        }
        // ---------------------------------------------- token interactions
        //
        // These branches fire when the *token* refuses a movement. The probes
        // use [`RefusingFixture`]: a minimal SEP-41 contract whose error code
        // deliberately equals 13 (`NothingToWithdraw`), so receiving StreamPay's
        // own code proves the raw token error did not leak.
        Branch::SponsorNotFound => {
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(sponsored_claim(&f, &sponsor, id, 1, 1, {
                f.env.ledger().timestamp() + DAY
            })))
        }
        Branch::RegisterLimitNonPositive => {
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            let op_key = BytesN::from_array(&f.env, &[1u8; 32]);
            Some(rejected!(f.admin.mock_all_auths().try_register_sponsor(
                &sponsor, &f.token, &0, &100, &DAY, &op_key,
            )))
        }
        Branch::SponsoredWithdrawAmountNonPositive => {
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            register_sponsor(&f, &sponsor, 10_000, 10_000);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(sponsored_claim(&f, &sponsor, id, 0, 1, {
                f.env.ledger().timestamp() + DAY
            })))
        }
        Branch::SponsorInactive => {
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            register_sponsor(&f, &sponsor, 10_000, 10_000);
            f.admin
                .mock_all_auths()
                .set_sponsor_active(&sponsor, &false);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(sponsored_claim(&f, &sponsor, id, 1, 1, {
                f.env.ledger().timestamp() + DAY
            })))
        }
        Branch::SponsorBudgetPeriodExceeded => {
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            register_sponsor(&f, &sponsor, 1, 1_000_000);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY);
            enroll(&f, &f.recipient);
            Some(rejected!(sponsored_claim(&f, &sponsor, id, 100, 1, {
                f.env.ledger().timestamp() + DAY
            })))
        }
        Branch::SponsorBudgetBeneficiaryExceeded => {
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            register_sponsor(&f, &sponsor, 1_000_000, 1);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY);
            enroll(&f, &f.recipient);
            Some(rejected!(sponsored_claim(&f, &sponsor, id, 100, 1, {
                f.env.ledger().timestamp() + DAY
            })))
        }
        // ------------------------------------------------ scheduled intents
        Branch::ClaimNonceReplay => {
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            register_sponsor(&f, &sponsor, 10_000, 10_000);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY);
            enroll(&f, &f.recipient);
            f.env.as_contract(&f.admin_id, || {
                crate::sponsor::mark_nonce(&f.env, &sponsor, &f.recipient, 5);
            });
            Some(rejected!(sponsored_claim(&f, &sponsor, id, 1, 5, {
                f.env.ledger().timestamp() + DAY
            })))
        }
        Branch::ClaimExpired => {
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            register_sponsor(&f, &sponsor, 10_000, 10_000);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY);
            enroll(&f, &f.recipient);
            // deadline is far in the past relative to the advanced clock.
            Some(rejected!(sponsored_claim(&f, &sponsor, id, 1, 1, 0)))
        }
        Branch::BeneficiaryNotEnrolled => {
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            register_sponsor(&f, &sponsor, 10_000, 10_000);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY); // accrue so the amount checks pass
                                     // Deliberately skip `enroll_beneficiary`.
            Some(rejected!(sponsored_claim(&f, &sponsor, id, 1, 1, {
                f.env.ledger().timestamp() + DAY
            })))
        }
        Branch::PolicyNotInitialized => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_policy_execute_asset(&f.token)))
        }
        Branch::PolicyNoQueuedChange => {
            let f = Fixture::setup_quiet();
            let admin = soroban_sdk::Address::generate(&f.env);
            f.admin.mock_all_auths().policy_init(&f.governor, &admin);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_policy_execute_asset(&f.token)))
        }
        Branch::PolicyTimelockNotElapsed => {
            let f = Fixture::setup_quiet();
            let admin = soroban_sdk::Address::generate(&f.env);
            f.admin.mock_all_auths().policy_init(&f.governor, &admin);
            f.admin
                .mock_all_auths()
                .policy_propose_asset(&f.token, &false);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_policy_execute_asset(&f.token)))
        }
        Branch::PolicyNoPendingHandoff => {
            let f = Fixture::setup_quiet();
            let admin = soroban_sdk::Address::generate(&f.env);
            f.admin.mock_all_auths().policy_init(&f.governor, &admin);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_policy_accept_handoff()))
        }
        // ------------------------------------------------ create_streams_batch
        Branch::ResolveCallerNotSender => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.raise_dispute(id);
            // The recipient is not the sender: only senders resolve.
            Some(rejected!(f.admin.mock_all_auths().try_resolve_dispute(
                &f.recipient,
                &id,
                &false
            )))
        }
        // --------------------------------------------- shared storage / math
        Branch::StreamNotActive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.core.mock_all_auths().cancel_stream(&f.sender, &id);
            Some(rejected!(f.admin.mock_all_auths().try_raise_dispute(&id)))
        }
        Branch::RaiseDisputeAlreadyActive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.raise_dispute(id);
            Some(rejected!(f.admin.mock_all_auths().try_raise_dispute(&id)))
        }
        Branch::ExpireDisputeTooEarly => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.raise_dispute(id);
            Some(rejected!(f.admin.mock_all_auths().try_expire_dispute(&id)))
        }
        Branch::NoPendingOwnership => {
            let f = Fixture::setup_quiet();
            let target = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_accept_ownership_transfer(&target, &999)))
        }
        Branch::AcceptNotTarget => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let target = soroban_sdk::Address::generate(&f.env);
            let stranger = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths()
                .propose_ownership_transfer(&f.sender, &id, &target);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_accept_ownership_transfer(&stranger, &id)))
        }
        Branch::OwnershipProposalExpired => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let target = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths()
                .propose_ownership_transfer(&f.sender, &id, &target);
            f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_accept_ownership_transfer(&target, &id)))
        }
        Branch::CancelProposalNotProposer => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
            let target = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths()
                .propose_ownership_transfer(&f.sender, &id, &target);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_cancel_ownership_transfer(&f.recipient, &id)))
        }
        // --------------------------------------------- rate renegotiation
        Branch::ProposeNotAuthorized => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stranger = soroban_sdk::Address::generate(&f.env);
            let target = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_propose_ownership_transfer(&stranger, &id, &target)))
        }
        Branch::ProposeInvalidTarget => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_propose_ownership_transfer(&f.sender, &id, &f.sender)))
        }
        Branch::ProposeAlreadyPending => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let first = soroban_sdk::Address::generate(&f.env);
            let second = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths()
                .propose_ownership_transfer(&f.sender, &id, &first);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_propose_ownership_transfer(&f.sender, &id, &second)))
        }
        Branch::SenderTransferNotFound => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_accept_sender_transfer(&f.recipient, &id, &1)))
        }
        Branch::SenderTransferNotConsenter => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let new_sender = soroban_sdk::Address::generate(&f.env);
            f.admin.mock_all_auths().propose_sender_transfer(
                &f.sender,
                &id,
                &new_sender,
                &1,
                &false,
            );
            // The incoming sender is not the party whose consent executes it.
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_accept_sender_transfer(&new_sender, &id, &1)))
        }
        // ------------------------------------------------ refund routing
        Branch::SenderTransferNonceMismatch => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let new_sender = soroban_sdk::Address::generate(&f.env);
            f.admin.mock_all_auths().propose_sender_transfer(
                &f.sender,
                &id,
                &new_sender,
                &1,
                &false,
            );
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_accept_sender_transfer(&f.recipient, &id, &2)))
        }
        Branch::SenderTransferExpired => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let new_sender = soroban_sdk::Address::generate(&f.env);
            f.admin.mock_all_auths().propose_sender_transfer(
                &f.sender,
                &id,
                &new_sender,
                &1,
                &false,
            );
            f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_accept_sender_transfer(&f.recipient, &id, &1)))
        }
        Branch::SenderTransferPending => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let first = soroban_sdk::Address::generate(&f.env);
            let second = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths()
                .propose_sender_transfer(&f.sender, &id, &first, &1, &false);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_propose_sender_transfer(
                    &f.sender, &id, &second, &2, &false
                )))
        }
        Branch::SenderTransferNotExpired => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let new_sender = soroban_sdk::Address::generate(&f.env);
            f.admin.mock_all_auths().propose_sender_transfer(
                &f.sender,
                &id,
                &new_sender,
                &1,
                &false,
            );
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_expire_sender_transfer(&id)))
        }
        Branch::IntentParamsMismatch => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now, now + DAY);
            f.env.as_contract(&f.admin_id, || {
                let mut intent: streampay_types::ScheduledIntent = f
                    .env
                    .storage()
                    .persistent()
                    .get(&crate::schedule::ScheduleDataKey::Intent(id))
                    .unwrap();
                intent.deposit += 1;
                f.env
                    .storage()
                    .persistent()
                    .set(&crate::schedule::ScheduleDataKey::Intent(id), &intent);
            });
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_execute_scheduled(&id, &f.recipient)))
        }
        Branch::IntentExpired => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now, now + DAY);
            f.advance_time(DAY);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_execute_scheduled(&id, &f.recipient,)))
        }
        Branch::IntentNotYetExecutable => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now + DAY, now + 3 * DAY);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_execute_scheduled(&id, &f.recipient,)))
        }
        Branch::IntentNotCancellable => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now, now + DAY);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_cancel_scheduled(&f.sender, &id,)))
        }
        Branch::RateProposeNotAuthorized => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stranger = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.admin.mock_all_auths().try_propose_rate_change(
                &stranger,
                &id,
                &(DEPOSIT / (10 * DAY) as i128)
            )))
        }
        Branch::RateProposalAmountNonPositive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_propose_rate_change(&f.sender, &id, &0)))
        }
        Branch::RateProposalWindowElapsed => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, DAY, false);
            // The window closed while the stream stayed Active (nothing was
            // withdrawn), so there is no remaining window to re-rate.
            f.advance_time(2 * DAY);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_propose_rate_change(&f.sender, &id, &1)))
        }
        Branch::RateProposalPending => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let rate = (DEPOSIT / (10 * DAY) as i128) + 1;
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &rate);
            Some(rejected!(f.admin.mock_all_auths().try_propose_rate_change(
                &f.recipient,
                &id,
                &rate
            )))
        }
        Branch::RateAcceptNotTarget => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stranger = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &1);
            Some(rejected!(f
                .admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&stranger, &id)))
        }
        Branch::RateProposalExpired => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &1);
            f.advance_time(RATE_PROPOSAL_TTL_SECONDS);
            Some(rejected!(f
                .admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::NoPendingRateChange => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f
                .admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RateCancelNotProposer => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &1);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_cancel_rate_change(&f.recipient, &id)))
        }
        Branch::RateProductOverflow => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            let mut s = f.core.get_stream(&id);
            s.deposit = i128::MAX;
            f.env.as_contract(&f.core_id, || {
                streampay_contract::stream::put_stream(&f.env, &s);
            });
            f.advance_time(3);
            let mut ids = soroban_sdk::Vec::new(&f.env);
            ids.push_back(id);
            Some(skipped!(f.admin.mock_all_auths().try_withdraw_many(
                &f.recipient,
                &ids,
                &false
            )))
        }
        Branch::RateSegmentSumOverflow => None,
        Branch::LineageConservationViolated => None,
        Branch::LineageWindowElapsed => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let end = f.core.get_stream(&id).end_time;
            f.advance_time(12 * DAY);
            Some(rejected!(f.admin.mock_all_auths().try_split_stream(
                &id,
                &(DEPOSIT / 2),
                &end,
                &end
            )))
        }
        Branch::SplitEndBeforeParent => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let end = f.core.get_stream(&id).end_time;
            Some(rejected!(f.admin.mock_all_auths().try_split_stream(
                &id,
                &(DEPOSIT / 2),
                &(end - 1),
                &end
            )))
        }
        Branch::SplitDurationTooLong => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let s = f.core.get_stream(&id);
            Some(rejected!(f.admin.mock_all_auths().try_split_stream(
                &id,
                &(DEPOSIT / 2),
                &s.end_time,
                &(s.start_time + MAX_DURATION_SECONDS + 1)
            )))
        }
        Branch::SplitAllocationOutOfRange => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let end = f.core.get_stream(&id).end_time;
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_split_stream(&id, &0, &end, &end)))
        }
        Branch::RateSegmentLimitReached => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            // One accepted change adds one window; the cap refuses the next.
            fill_rate_segments(&f, id, MAX_RATE_SEGMENTS - 1);
            f.advance_time(1);
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &RATE_PER_SECOND);
            Some(rejected!(f
                .admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::MergeSameStream => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_merge_streams(&id, &id)))
        }
        Branch::MergeIncompatible => {
            let f = Fixture::setup_quiet();
            let a = f.create_stream(DEPOSIT / 2, DAY, 10 * DAY, false);
            let b = f.create_stream(DEPOSIT / 2, DAY, 10 * DAY, true);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_merge_streams(&a, &b)))
        }
        Branch::InvalidConditionThreshold => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1);
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.admin.mock_all_auths().try_register_condition(
                &f.sender,
                &id,
                &streampay_types::ConditionPredicate::Boolean(true),
                &publishers,
                &0,
                &(now + 5 * DAY),
            )))
        }
        Branch::ConditionAlreadyRegistered => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1.clone());
            let now = f.env.ledger().timestamp();
            f.admin.mock_all_auths().register_condition(
                &f.sender,
                &id,
                &streampay_types::ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            Some(rejected!(f.admin.mock_all_auths().try_register_condition(
                &f.sender,
                &id,
                &streampay_types::ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            )))
        }
        Branch::ConditionNotFound => {
            let f = Fixture::setup_quiet();
            let pub1 = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.admin.mock_all_auths().try_attest_condition(
                &pub1,
                &999,
                &streampay_types::ConditionPredicate::Boolean(true),
            )))
        }
        Branch::ConditionAlreadySatisfied => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1.clone());
            let now = f.env.ledger().timestamp();
            f.admin.mock_all_auths().register_condition(
                &f.sender,
                &id,
                &streampay_types::ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            f.admin.mock_all_auths().attest_condition(
                &pub1,
                &id,
                &streampay_types::ConditionPredicate::Boolean(true),
            );
            Some(rejected!(f.admin.mock_all_auths().try_attest_condition(
                &pub1,
                &id,
                &streampay_types::ConditionPredicate::Boolean(true),
            )))
        }
        Branch::NotConditionPublisher => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let rogue = soroban_sdk::Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1);
            let now = f.env.ledger().timestamp();
            f.admin.mock_all_auths().register_condition(
                &f.sender,
                &id,
                &streampay_types::ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            Some(rejected!(f.admin.mock_all_auths().try_attest_condition(
                &rogue,
                &id,
                &streampay_types::ConditionPredicate::Boolean(true),
            )))
        }
        Branch::ConditionAttestationStale => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1.clone());
            let now = f.env.ledger().timestamp();
            f.admin.mock_all_auths().register_condition(
                &f.sender,
                &id,
                &streampay_types::ConditionPredicate::TimeWindow(now, now + 10),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            f.advance_time(20);
            Some(rejected!(f.admin.mock_all_auths().try_attest_condition(
                &pub1,
                &id,
                &streampay_types::ConditionPredicate::TimeWindow(now, now + 10),
            )))
        }
        // ------------------------------------------------------ stream templates
        Branch::ConditionExpired => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1);
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.admin.mock_all_auths().try_register_condition(
                &f.sender,
                &id,
                &streampay_types::ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &now,
            )))
        }
        Branch::ConditionRegisterNotAuthorized => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stranger = Address::generate(&f.env);
            let pub1 = Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1);
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.admin.mock_all_auths().try_register_condition(
                &stranger,
                &id,
                &streampay_types::ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            )))
        }
        Branch::ContractFrozen => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.admin.mock_all_auths().set_frozen(&f.governor, &true);
            let target = Address::generate(&f.env);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_propose_ownership_transfer(&f.sender, &id, &target)))
        }
        Branch::WithdrawManyEmpty => {
            let f = Fixture::setup_quiet();
            let ids = soroban_sdk::Vec::new(&f.env);
            Some(rejected!(f.admin.mock_all_auths().try_withdraw_many(
                &f.recipient,
                &ids,
                &false
            )))
        }
        Branch::WithdrawManyTooLarge => {
            let f = Fixture::setup_quiet();
            let mut ids = soroban_sdk::Vec::new(&f.env);
            for id in 1u64..=(MAX_WITHDRAW_BATCH as u64 + 1) {
                ids.push_back(id);
            }
            Some(rejected!(f.admin.mock_all_auths().try_withdraw_many(
                &f.recipient,
                &ids,
                &false
            )))
        }
        Branch::WithdrawManyDuplicateIds => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            let mut ids = soroban_sdk::Vec::new(&f.env);
            ids.push_back(id);
            ids.push_back(id);
            Some(rejected!(f.admin.mock_all_auths().try_withdraw_many(
                &f.recipient,
                &ids,
                &false
            )))
        }
        Branch::WithdrawManyTotalOverflow => None,
        Branch::DisputeNotOpen => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.admin.mock_all_auths().try_get_dispute(&id)))
        }
        Branch::SetFeeRateTooHigh => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_set_fee_bps(&f.governor, &(MAX_FEE_BPS + 1),)))
        }
        Branch::AcceptGovernorNoPending => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_accept_governor(&f.sender)))
        }
        Branch::AcceptGovernorNotNominee => {
            let f = Fixture::setup_quiet();
            f.admin
                .mock_all_auths()
                .nominate_governor(&f.governor, &f.recipient);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_accept_governor(&f.sender)))
        }
        Branch::WithdrawTreasuryAmountNonPositive => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.admin.mock_all_auths().try_withdraw_treasury(
                &f.governor,
                &f.token,
                &f.recipient,
                &0,
            )))
        }
        Branch::WithdrawTreasuryExceedsBalance => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.admin.mock_all_auths().try_withdraw_treasury(
                &f.governor,
                &f.token,
                &f.recipient,
                &1,
            )))
        }
        // ------------------------------------------------------- sponsorship
        Branch::TreasuryPayoutFailed => {
            let f = RefusingFixture::setup_quiet();
            f.admin.mock_all_auths().set_fee_bps(&f.governor, &100);
            // Charges a fee into the treasury ledger (1 % of the deposit).
            let _id = f.create(DEPOSIT, 0, 10 * DAY);
            f.refuse(true, false);
            Some(rejected!(f.admin.mock_all_auths().try_withdraw_treasury(
                &f.governor,
                &f.token,
                &f.recipient,
                &1,
            )))
        }
        // ------------------------------------------------------------ policy
        Branch::ExecuteUpgradeNoPending => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_execute_upgrade(&f.governor)))
        }
        Branch::TimelockNotExpired => {
            let f = Fixture::setup_quiet();
            let dummy_wasm_hash = soroban_sdk::BytesN::from_array(&f.env, &[0x42; 32]);
            f.admin.mock_all_auths().propose_upgrade(
                &f.governor,
                &dummy_wasm_hash,
                &streampay_contract::MIN_UPGRADE_DELAY_SECONDS,
            );
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_execute_upgrade(&f.governor)))
        }
        Branch::CancelUpgradeNoPending => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_cancel_upgrade(&f.governor)))
        }
        Branch::UpgradeDelayTooShort => {
            let f = Fixture::setup_quiet();
            let dummy_wasm_hash = soroban_sdk::BytesN::from_array(&f.env, &[0x42; 32]);
            Some(rejected!(f.admin.mock_all_auths().try_propose_upgrade(
                &f.governor,
                &dummy_wasm_hash,
                &0,
            )))
        }
        Branch::SponsoredWithdrawAmountExceedsAvailable => {
            // This branch fires after signature verification, so the probe
            // needs real ed25519 signatures (dummy ones abort).
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            let op = crate::sponsor_test::test_signer(&f.env, 11);
            let ben = crate::sponsor_test::test_signer(&f.env, 22);
            crate::sponsor_test::register_op(&f, &sponsor, &op, 10_000, 10_000, DAY);
            f.admin
                .mock_all_auths()
                .enroll_beneficiary(&f.recipient, &ben.public_key);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            // Stream has not started, so nothing is accrued: any positive
            // amount exceeds the (zero) available balance.
            Some(rejected!(crate::sponsor_test::relay_claim_for(
                &f,
                &sponsor,
                &f.recipient.clone(),
                &op,
                &ben,
                id,
                1,
                1,
                f.env.ledger().timestamp() + DAY,
            )))
        }
        Branch::InvalidOracleThreshold => {
            let f = Fixture::setup_quiet();
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let mut pubs = soroban_sdk::Vec::new(&f.env);
            pubs.push_back(pub1);
            Some(rejected!(f.admin.mock_all_auths().try_set_oracle_config(
                &f.governor,
                &pubs,
                &2, // threshold 2 > 1 publisher
                &3600,
            )))
        }
        Branch::OraclePublishersNotConfigured => {
            let f = Fixture::setup_quiet();
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let now = f.env.ledger().timestamp();
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_submit_oracle_time(&pub1, &now)))
        }
        Branch::OracleReportTooOld => {
            let f = Fixture::setup_quiet();
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let mut pubs = soroban_sdk::Vec::new(&f.env);
            pubs.push_back(pub1.clone());
            f.admin
                .mock_all_auths()
                .set_oracle_config(&f.governor, &pubs, &1, &3600);
            let now = f.env.ledger().timestamp();
            // Future timestamp exceeding now + max_stale_seconds triggers OracleReportTooOld
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_submit_oracle_time(&pub1, &(now + 4000))))
        }
        // --------------------------------------------- ownership transfer
        Branch::NotOraclePublisher => {
            let f = Fixture::setup_quiet();
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let unauthorized = soroban_sdk::Address::generate(&f.env);
            let mut pubs = soroban_sdk::Vec::new(&f.env);
            pubs.push_back(pub1);
            f.admin
                .mock_all_auths()
                .set_oracle_config(&f.governor, &pubs, &1, &3600);
            let now = f.env.ledger().timestamp();
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_submit_oracle_time(&unauthorized, &now)))
        }
        Branch::RateAcceptStaleParties => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &1);
            // The accepting recipient hands their role over before accepting:
            // the offer was negotiated with them, not with their successor.
            let heir = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths()
                .propose_ownership_transfer(&f.recipient, &id, &heir);
            f.admin
                .mock_all_auths()
                .accept_ownership_transfer(&heir, &id);
            Some(rejected!(f
                .admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RateReserveOverflow => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            // The proposal itself only stores a rate; the overflow shows when
            // acceptance prices it over the remaining window.
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &i128::MAX);
            f.advance_time(2 * DAY);
            Some(rejected!(f
                .admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RateHeadroomUnderflow => None,
        Branch::RatePolicyBelowFloor => {
            let f = Fixture::setup_quiet();
            set_rate_policy(&f, 1_000, 0);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &5);
            f.advance_time(2 * DAY);
            Some(rejected!(f
                .admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RatePolicyAboveCeiling => {
            let f = Fixture::setup_quiet();
            set_rate_policy(&f, 0, 1_000);
            // Deposited below the ceiling (its derived rate is 11 units/s), so
            // the stream exists and the ceiling is what the *proposal* breaks.
            let id = f.create_stream(MIN_STREAM_DEPOSIT, DAY, 10 * DAY, false);
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &2_000);
            f.advance_time(2 * DAY);
            Some(rejected!(f
                .admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RateTopUpTransferFailed => {
            let f = RefusingFixture::setup_quiet();
            let id = f.create(DEPOSIT, 0, 10 * DAY);
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &(RATE_PER_SECOND * 2));
            f.advance_time(DAY);
            f.refuse(false, true); // the asset stops accepting the shortfall pull
            Some(rejected!(f
                .admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RateRefundFailed => {
            let f = RefusingFixture::setup_quiet();
            let id = f.create(DEPOSIT, 0, 10 * DAY);
            f.admin
                .mock_all_auths()
                .propose_rate_change(&f.sender, &id, &1);
            f.advance_time(DAY);
            f.refuse(true, false); // the asset stops paying out the freed escrow
            Some(rejected!(f
                .admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&f.recipient, &id)))
        }
        // ------------------------------------------------------ migration
        Branch::LineageStreamEncumbered => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.core.mock_all_auths().pause_stream(&f.sender, &id);
            let end = f.core.get_stream(&id).end_time;
            Some(rejected!(f.admin.mock_all_auths().try_split_stream(
                &id,
                &(DEPOSIT / 2),
                &end,
                &end
            )))
        }
        Branch::AvailableBalanceOverflow => None,
        Branch::GovernorNotAllowed => {
            let f = Fixture::setup_quiet();
            let stranger = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_set_fee_bps(&stranger, &0)))
        }
        Branch::PayoutOverflow => None,
        Branch::RecipientPayoutFailed => {
            let f = RefusingFixture::setup_quiet();
            let id = f.create(DEPOSIT, 0, 10 * DAY);
            f.advance_time(DAY);
            f.refuse(true, false);
            let mut ids = soroban_sdk::Vec::new(&f.env);
            ids.push_back(id);
            Some(rejected!(f.admin.mock_all_auths().try_withdraw_many(
                &f.recipient,
                &ids,
                &false
            )))
        }
        Branch::SchemaVersionUnsupported => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stream = f.core.get_stream(&id);
            let future = streampay_contract::stream::VersionedStream {
                version: streampay_contract::stream::CURRENT_STREAM_RECORD_VERSION + 1,
                stream,
            };
            f.env.as_contract(&f.core_id, || {
                f.env
                    .storage()
                    .persistent()
                    .set(&streampay_contract::stream::DataKey::Stream(id), &future);
            });
            let mut ids = soroban_sdk::Vec::new(&f.env);
            ids.push_back(id);
            Some(skipped!(f.admin.mock_all_auths().try_withdraw_many(
                &f.recipient,
                &ids,
                &false
            )))
        }
        Branch::StreamNotFound => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.admin.mock_all_auths().try_raise_dispute(&999)))
        }
        Branch::WithdrawManyNotStreamRecipient => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            let mut ids = soroban_sdk::Vec::new(&f.env);
            ids.push_back(id);
            // A stranger batching a known id cannot claim someone else's
            // accrual; the entry is reported, not paid.
            let other = soroban_sdk::Address::generate(&f.env);
            Some(skipped!(f
                .admin
                .mock_all_auths()
                .try_withdraw_many(&other, &ids, &false)))
        }
        Branch::WithdrawMaxNothingToWithdraw => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let mut ids = soroban_sdk::Vec::new(&f.env);
            ids.push_back(id);
            Some(skipped!(f.admin.mock_all_auths().try_withdraw_many(
                &f.recipient,
                &ids,
                &false
            )))
        }
        Branch::TemplateRegistryInvalid => {
            let f = Fixture::setup_quiet();
            // Registering the same template version twice.
            f.admin
                .mock_all_auths()
                .register_template(&f.governor, &999, &1);
            Some(rejected!(f.admin.mock_all_auths().try_register_template(
                &f.governor,
                &999,
                &1
            )))
        }
        Branch::CreateBatchEmpty => {
            let f = Fixture::setup_quiet();
            let entries = soroban_sdk::Vec::new(&f.env);
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_create_streams_batch(&entries)))
        }
        Branch::CreateBatchTooLarge => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let mut entries = soroban_sdk::Vec::new(&f.env);
            for _ in 0..=(streampay_types::MAX_BATCH) {
                entries.push_back(streampay_types::BatchEntry {
                    sender: f.sender.clone(),
                    recipient: f.recipient.clone(),
                    token: f.token.clone(),
                    deposit: DEPOSIT,
                    start_time: now + DAY,
                    end_time: now + 2 * DAY,
                    cancelable: false,
                });
            }
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_create_streams_batch(&entries)))
        }
        Branch::TemplateNotFound => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_instantiate_template(
                    &999,
                    &1,
                    &f.sender,
                    &f.recipient,
                    &DEPOSIT,
                    &0,
                )))
        }
        Branch::TemplateAlreadyApproved => {
            let f = Fixture::setup_quiet();
            let t = streampay_types::StreamTemplate {
                id: 1,
                version: 1,
                token: f.token.clone(),
                duration: 100,
                cancelable: true,
                use_oracle: false,
                min_deposit: 10_000,
                max_deposit: 20_000,
                created_at: 0,
            };
            f.admin
                .mock_all_auths()
                .approve_template(&f.governor, &1, &1, &t);
            Some(rejected!(f.admin.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t,
            )))
        }
        Branch::TemplateVersionMismatch => {
            let f = Fixture::setup_quiet();
            let t = streampay_types::StreamTemplate {
                id: 1,
                version: 2,
                token: f.token.clone(),
                duration: 100,
                cancelable: true,
                use_oracle: false,
                min_deposit: 10_000,
                max_deposit: 20_000,
                created_at: 0,
            };
            Some(rejected!(f.admin.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &2,
                &t,
            )))
        }
        Branch::TemplateValidationFailed => {
            let f = Fixture::setup_quiet();
            let t = streampay_types::StreamTemplate {
                id: 1,
                version: 1,
                token: f.token.clone(),
                duration: 0,
                cancelable: true,
                use_oracle: false,
                min_deposit: 10_000,
                max_deposit: 20_000,
                created_at: 0,
            };
            Some(rejected!(f.admin.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t,
            )))
        }
        Branch::TemplateRateInvalid => {
            let f = Fixture::setup_quiet();
            let t = streampay_types::StreamTemplate {
                id: 1,
                version: 1,
                token: f.token.clone(),
                duration: 10_000,
                cancelable: true,
                use_oracle: false,
                min_deposit: 100,
                max_deposit: 20_000,
                created_at: 0,
            };
            Some(rejected!(f.admin.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t,
            )))
        }
        // ------------------------------------------------------ integrator hooks
        Branch::CreateDurationTooLong => {
            let f = Fixture::setup_quiet();
            let t = template(&f, 100_000, 50_000_000, 60_000_000);
            f.admin
                .mock_all_auths()
                .approve_template(&f.governor, &1, &1, &t);
            // start + duration overflows u64.
            Some(rejected!(f
                .admin
                .mock_all_auths()
                .try_instantiate_template(
                    &1,
                    &1,
                    &f.sender,
                    &f.recipient,
                    &50_000_000,
                    &(u64::MAX - 10),
                )))
        }
        Branch::HookAlreadyRegistered => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let callback = soroban_sdk::Address::generate(&f.env);
            let sel = soroban_sdk::Symbol::new(&f.env, "on_wd");
            f.admin.mock_all_auths().register_hook(
                &f.sender,
                &id,
                &streampay_types::HookEventClass::Withdraw,
                &callback,
                &sel,
                &streampay_types::HookFailurePolicy::EmitAndContinue,
            );
            Some(rejected!(f.admin.mock_all_auths().try_register_hook(
                &f.sender,
                &id,
                &streampay_types::HookEventClass::Withdraw,
                &callback,
                &sel,
                &streampay_types::HookFailurePolicy::EmitAndContinue,
            )))
        }
        Branch::HookNotFound => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.admin.mock_all_auths().try_unregister_hook(
                &f.sender,
                &id,
                &streampay_types::HookEventClass::Withdraw,
            )))
        }
        Branch::InvalidHookSelector => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let callback = soroban_sdk::Address::generate(&f.env);
            let empty_sel = soroban_sdk::Symbol::new(&f.env, "");
            Some(rejected!(f.admin.mock_all_auths().try_register_hook(
                &f.sender,
                &id,
                &streampay_types::HookEventClass::Withdraw,
                &callback,
                &empty_sel,
                &streampay_types::HookFailurePolicy::EmitAndContinue,
            )))
        }
        // ------------------------------------------- dust economics (#78)
        Branch::PolicyDepositBelowFloor => {
            let f = Fixture::setup_quiet();
            set_stream_policy(
                &f,
                streampay_types::StreamPolicy {
                    min_deposit: 100_000_000,
                    min_duration: 0,
                    max_duration: 0,
                    min_rate: 0,
                    max_rate: 0,
                },
            );
            let t = template(&f, 100_000, 50_000_000, 60_000_000);
            Some(rejected!(f.admin.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t
            )))
        }
        Branch::PolicyDurationBelowFloor => {
            let f = Fixture::setup_quiet();
            set_stream_policy(
                &f,
                streampay_types::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 2 * DAY,
                    max_duration: 0,
                    min_rate: 0,
                    max_rate: 0,
                },
            );
            let t = template(&f, DAY, 50_000_000, 60_000_000);
            Some(rejected!(f.admin.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t
            )))
        }
        Branch::PolicyDurationAboveCeiling => {
            let f = Fixture::setup_quiet();
            set_stream_policy(
                &f,
                streampay_types::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 0,
                    max_duration: DAY,
                    min_rate: 0,
                    max_rate: 0,
                },
            );
            let t = template(&f, 3 * DAY, 50_000_000, 60_000_000);
            Some(rejected!(f.admin.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t
            )))
        }
        Branch::PolicyRateBelowFloor => {
            let f = Fixture::setup_quiet();
            set_stream_policy(
                &f,
                streampay_types::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 0,
                    max_duration: 0,
                    min_rate: 1_000_000,
                    max_rate: 0,
                },
            );
            let t = template(&f, 100_000, 50_000_000, 60_000_000);
            Some(rejected!(f.admin.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t
            )))
        }
        Branch::PolicyRateAboveCeiling => {
            let f = Fixture::setup_quiet();
            set_stream_policy(
                &f,
                streampay_types::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 0,
                    max_duration: 0,
                    min_rate: 0,
                    max_rate: 10,
                },
            );
            let t = template(&f, 100_000, 50_000_000, 60_000_000);
            Some(rejected!(f.admin.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t
            )))
        }
    }
}

/// The matrix: every reachable admin branch fires its declared code
/// through a real admin entrypoint (transitively through a core setter
/// where documented), and every defensive one never fires.
#[test]
fn error_surface_matrix_proves_every_admin_branch_is_reachable() {
    for &branch in Branch::ALL.iter() {
        trace::clear();
        core_trace::clear();
        let got = probe(branch);
        let hits = trace::drain();
        let core_hits = core_trace::drain();
        let fired = hits.contains(&branch)
            || core_hits
                .iter()
                .any(|b| std::format!("{b:?}") == std::format!("{branch:?}"));
        match branch.reachability() {
            Reachability::Reachable => {
                let error = got.unwrap_or_else(|| {
                    panic!("branch {branch:?} produced no rejection but is marked Reachable")
                });
                assert_eq!(error, branch.error(), "branch {branch:?} wrong error");
                assert_eq!(
                    error.code(),
                    branch.error().code(),
                    "branch {branch:?} returned the wrong code"
                );
                assert!(
                    fired,
                    "branch {branch:?} was classified reachable but never fired (admin trace: {hits:?}, core trace: {core_hits:?})"
                );
            }
            Reachability::Defensive => {
                assert!(
                    got.is_none() && !fired,
                    "defensive branch {branch:?} unexpectedly fired"
                );
            }
        }
    }
}

fn branch_name_core(branch: CoreBranch) -> &'static str {
    std::boxed::Box::leak(std::format!("{branch:?}").into_boxed_str())
}

fn branch_name_admin(branch: Branch) -> &'static str {
    std::boxed::Box::leak(std::format!("{branch:?}").into_boxed_str())
}

#[test]
fn defensive_branches_are_exactly_documented() {
    let admin_defensive: Vec<Branch> = Branch::ALL
        .iter()
        .copied()
        .filter(|b| b.reachability() == Reachability::Defensive)
        .collect();
    assert_eq!(
        admin_defensive,
        std::vec![
            Branch::RateSegmentSumOverflow,
            Branch::LineageConservationViolated,
            Branch::WithdrawManyTotalOverflow,
            Branch::RateHeadroomUnderflow,
            Branch::AvailableBalanceOverflow,
            Branch::PayoutOverflow,
        ],
        "admin defensive set changed; update the matrix and docs/ERROR_SURFACE.md"
    );
    let core_defensive = CoreBranch::ALL
        .iter()
        .filter(|b| b.reachability() == CoreReachability::Defensive)
        .count();
    assert_eq!(core_defensive, 7, "core defensive set changed");
}

/// One merged-matrix row: `(entrypoint, condition, branch, contract)`.
type MatrixRow = (&'static str, &'static str, &'static str, &'static str);

/// The merged core+admin matrix exactly as `docs/ERROR_SURFACE.md`
/// attributes it: core branches filtered to core-owned entrypoints, plus
/// every admin branch.
fn merged_matrix_rows() -> Vec<MatrixRow> {
    let mut admin_eps: Vec<&'static str> = Vec::new();
    for branch in Branch::ALL.iter() {
        for ep in branch.entrypoints() {
            if !admin_eps.contains(ep) {
                admin_eps.push(ep);
            }
        }
    }
    let mut rows = Vec::new();
    for branch in CoreBranch::ALL.iter() {
        for ep in branch.entrypoints() {
            if !admin_eps.contains(ep) {
                rows.push((*ep, branch.condition(), branch_name_core(*branch), "core"));
            }
        }
    }
    for branch in Branch::ALL.iter() {
        for ep in branch.entrypoints() {
            rows.push((*ep, branch.condition(), branch_name_admin(*branch), "admin"));
        }
    }
    rows
}

/// Fails if two rows claim the same `(entrypoint, condition)` decision.
fn validate_no_duplicate_rows(rows: &[MatrixRow]) -> Result<(), std::string::String> {
    for (i, a) in rows.iter().enumerate() {
        for b in &rows[i + 1..] {
            if a.0 == b.0 && a.1 == b.1 {
                return Err(std::format!(
                    "duplicate (entrypoint, condition) row: {} / {:?} claimed by {} ({}) and {} ({})",
                    a.0, a.1, a.2, a.3, b.2, b.3
                ));
            }
        }
    }
    Ok(())
}

/// Fails if an attributed branch has no probe.
fn validate_probe_coverage(
    attributed: &[&'static str],
    probed: &[&'static str],
) -> Result<(), std::string::String> {
    for name in attributed {
        if !probed.contains(name) {
            return Err(std::format!("branch {name} is attributed but has no probe"));
        }
    }
    Ok(())
}

#[test]
fn cross_crate_matrix_has_no_duplicate_entrypoint_condition() {
    let rows = merged_matrix_rows();
    assert!(!rows.is_empty());
    validate_no_duplicate_rows(&rows).expect("merged matrix must not duplicate a decision");
}

#[test]
fn seeded_branch_negative_demo_is_rejected() {
    // Seeded duplicate: a second branch claiming an existing
    // (entrypoint, condition) decision must fail validation.
    let mut rows = merged_matrix_rows();
    let first = rows[0];
    rows.push((first.0, first.1, "SeededDuplicateBranch", "admin"));
    let err = validate_no_duplicate_rows(&rows).expect_err("seeded duplicate must fail");
    assert!(err.contains("SeededDuplicateBranch"), "{err}");

    // Seeded unprobed branch: an attributed branch with no probe must
    // fail coverage validation.
    let err = validate_probe_coverage(&["SeededUnprobedBranch"], &[])
        .expect_err("seeded unprobed branch must fail");
    assert!(err.contains("SeededUnprobedBranch"), "{err}");
}

#[test]
fn retired_codes_are_unreachable_from_both_registries() {
    // Exact retired set, pinned: 2/3 (reserved role checks) plus the
    // withdrawn session-key codes 126-129.
    let codes: Vec<u32> = RETIRED_CODES.iter().map(|c| c.code()).collect();
    assert_eq!(codes, std::vec![2, 3, 126, 127, 128, 129]);
    for &code in RETIRED_CODES.iter() {
        assert!(
            !CoreBranch::ALL.iter().any(|b| b.error() == code),
            "retired code {code:?} is produced by a core branch"
        );
        assert!(
            !Branch::ALL.iter().any(|b| b.error() == code),
            "retired code {code:?} is produced by an admin branch"
        );
    }
}

#[test]
fn every_error_code_is_produced_or_retired() {
    for &code in StreamError::ALL.iter() {
        let produced = CoreBranch::ALL
            .iter()
            .any(|b| b.error() == code && b.reachability() == CoreReachability::Reachable)
            || Branch::ALL
                .iter()
                .any(|b| b.error() == code && b.reachability() == Reachability::Reachable);
        let retired = RETIRED_CODES.contains(&code);
        assert!(
            produced || retired,
            "dead error code {code:?} (#{})",
            code.code()
        );
        assert!(
            !(produced && retired),
            "code {code:?} is both reachable and retired"
        );
    }
}

#[test]
fn branch_registries_have_no_duplicates_and_partition() {
    assert_eq!(CoreBranch::ALL.len(), 182);
    assert_eq!(Branch::ALL.len(), 136);
    for (i, a) in CoreBranch::ALL.iter().enumerate() {
        assert!(
            !CoreBranch::ALL[i + 1..].contains(a),
            "core branch {a:?} duplicated"
        );
    }
    for (i, a) in Branch::ALL.iter().enumerate() {
        assert!(
            !Branch::ALL[i + 1..].contains(a),
            "admin branch {a:?} duplicated"
        );
    }
    // Partition: every core-registry branch is either core-attributed
    // (probed in the core crate) or an admin-attributed mirror whose
    // same-named admin branch returns the same code (probed in the
    // admin crate). No branch is accounted for twice or not at all.
    let mut admin_eps: Vec<&'static str> = Vec::new();
    for branch in Branch::ALL.iter() {
        for ep in branch.entrypoints() {
            if !admin_eps.contains(ep) {
                admin_eps.push(ep);
            }
        }
    }
    let mut core_attributed = 0usize;
    for branch in CoreBranch::ALL.iter() {
        if branch
            .entrypoints()
            .iter()
            .any(|ep| !admin_eps.contains(ep))
        {
            core_attributed += 1;
        } else {
            let name = branch_name_core(*branch);
            let mirror = Branch::ALL
                .iter()
                .find(|b| branch_name_admin(**b) == name)
                .unwrap_or_else(|| panic!("core mirror branch {name} has no admin branch"));
            assert_eq!(
                mirror.error(),
                branch.error(),
                "mirror branch {name} returns different codes per registry"
            );
        }
    }
    assert_eq!(core_attributed, 88, "core-attributed branch count drifted");
}
