//! Error-surface matrix tests for the stream-admin contract.

#![cfg(test)]

use std::vec::Vec;

use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, BytesN};
use streampay_contract::{
    StreamError, MAX_FEE_BPS, MAX_RATE_SEGMENTS, MIN_STREAM_DEPOSIT, MAX_WITHDRAW_BATCH,
    ConditionPredicate, MAX_DURATION_SECONDS,
    OWNERSHIP_PROPOSAL_TTL_SECONDS, RATE_PROPOSAL_TTL_SECONDS, VersionedStream,
    CURRENT_STREAM_RECORD_VERSION, DataKey,
};
use crate::surface::{trace, Branch, Reachability};
use streampay_contract::surface::{trace as core_trace, Branch as CoreBranch};
use crate::fixture::{Fixture, DEPOSIT};
use crate::refusing_fixture::RefusingFixture;
use crate::sponsor;
use crate::schedule::ScheduleDataKey;

fn addrs(env: &soroban_sdk::Env, set: &[Address]) -> soroban_sdk::Vec<Address> {
    let mut v = soroban_sdk::Vec::new(env);
    for a in set {
        v.push_back(a.clone());
    }
    v
}

const DAY: u64 = 24 * 60 * 60;

/// `DEPOSIT` streamed evenly over ten days, floored to whole tokens. The rate a
/// renegotiation repeats, so accepting it only ever frees a few tokens of escrow
/// (the rounding residue of the floor) instead of demanding a fresh pull.
const RATE_PER_SECOND: i128 = DEPOSIT / (10 * DAY) as i128;

/// Applies `count` accepted rate changes, one per second, so the stream's
/// schedule holds exactly `count + 1` windows.
fn fill_rate_segments(f: &Fixture, id: u64, count: u32) {
    for _ in 0..count {
        f.advance_time(1);
        f.admin
            .mock_all_auths().propose_rate_change(&f.sender, &id, &RATE_PER_SECOND);
        f.admin
            .mock_all_auths().accept_rate_change(&f.recipient, &id);
    }
}

/// Pins the governance rate bounds for the stream's token.
fn set_rate_policy(f: &Fixture, min_rate: i128, max_rate: i128) {
    f.admin.mock_all_auths().set_stream_policy(
        &f.governor,
        &Some(f.token.clone()),
        &streampay_contract::StreamPolicy {
            min_deposit: 0,
            min_duration: 0,
            max_duration: 0,
            min_rate,
            max_rate,
        },
    );
}

fn schedule_intent(f: &Fixture, execute_after: u64, expires_at: u64) -> u64 {
    let now = f.env.ledger().timestamp();
    soroban_sdk::token::StellarAssetClient::new(&f.env, &f.token).approve(
        &f.sender,
        &f.admin_id,
        &(10 * DEPOSIT),
        &1_000_000u32,
    );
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

/// Unwraps the contract's rejection into its `StreamError`.
macro_rules! rejected {
    ($call:expr) => {
        $call
            .expect_err("expected the contract to reject the call")
            .unwrap()
    };
}

/// Reads the per-entry rejection out of a `withdraw_many` batch that itself
/// succeeded — reporting an entry as skipped *is* success for the call, which
/// is exactly what per-entry isolation means.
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

// ------------------------------------------- sponsorship probe scaffolding ---
//
// The rejectable sponsorship branches all fire *before* signature verification
// (see `sponsor.rs`), so these helpers need only arrange budget/stream state —
// dummy signatures never reach verification. A valid-signature happy path is
// exercised separately in `test.rs`.

/// Registers an active sponsor against `f.token` with generous caps.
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

/// Enrolls `b` as a beneficiary with a dummy consent key.
fn enroll(f: &Fixture, b: &Address) {
    let key = BytesN::from_array(&f.env, &[2u8; 32]);
    f.admin.mock_all_auths().enroll_beneficiary(b, &key);
}

/// Builds a claim relayed against `sponsor`/`f.recipient` on `id`.
///
/// Returns the generated client's nested result verbatim: `Ok(...)` when the
/// call succeeded, `Err(Ok(StreamError))` when the contract rejected it.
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
//
// Every governance branch except the bootstrap-time validation errors fires on a
// contract whose signer set already exists, so the probes share one scaffolding
// type rather than repeating the bootstrap ceremony 16 times.

/// A quiet fixture with governance bootstrapped over two distinct signers.
struct Governed {
    f: Fixture,
    a: Address,
    b: Address,
}

impl Governed {
    fn new() -> Self {
        Self::with_window(crate::governance::DEFAULT_VETO_WINDOW_SECONDS)
    }

    /// Bootstrap a quiet fixture over the two default distinct signers.
    fn with_window(window: u64) -> Self {
        let f = Fixture::setup_quiet();
        let a = Address::generate(&f.env);
        let b = Address::generate(&f.env);
        let mut set = soroban_sdk::Vec::new(&f.env);
        set.push_back(a.clone());
        set.push_back(b.clone());
        f.admin
            .mock_all_auths().governance_bootstrap(&f.governor, &set, &window);
        Governed { f, a, b }
    }

    /// Propose a fee change from `caller` and return the proposal id.
    #[allow(dead_code)]
    fn propose_fee(&self, caller: &Address, new_fee_bps: u32) -> u64 {
        self.f.admin
            .mock_all_auths().governance_propose(caller, &crate::GovernanceAction::SetFeeBps(new_fee_bps))
    }

    /// Advance past the veto window.
    #[allow(dead_code)]
    fn mature(&self) {
        self.f.advance_time(crate::governance::DEFAULT_VETO_WINDOW_SECONDS + 1);
    }
}


fn probe(branch: Branch) -> Option<StreamError> {
    match branch {
        Branch::GovernanceNotInitialized => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.admin.mock_all_auths().try_governance_propose(
                &f.sender,
                &crate::GovernanceAction::SetFeeBps(1),
            )))
        }
        Branch::GovernanceAlreadyInitialized => {
            let g = Governed::new();
            let mut set = soroban_sdk::Vec::new(&g.f.env);
            set.push_back(g.a.clone());
            set.push_back(g.b.clone());
            Some(rejected!(g
                .f.admin
                .mock_all_auths().try_governance_bootstrap(
                    &g.f.governor,
                    &set,
                    &crate::governance::DEFAULT_VETO_WINDOW_SECONDS
                )))
        }
        Branch::NotGovernanceSigner => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let b = Address::generate(&f.env);
            let set = addrs(&f.env, &[a, b]);
            f.admin.mock_all_auths().governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            );
            let stranger = Address::generate(&f.env);
            Some(rejected!(f.admin.mock_all_auths().try_governance_propose(
                &stranger,
                &crate::GovernanceAction::SetFeeBps(1),
            )))
        }
        Branch::GovernanceDuplicateSigner => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let set = addrs(&f.env, &[a.clone(), a]);
            Some(rejected!(f.admin.mock_all_auths().try_governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            )))
        }
        Branch::GovernanceSignerSetEmpty => {
            let f = Fixture::setup_quiet();
            let set: soroban_sdk::Vec<Address> = soroban_sdk::Vec::new(&f.env);
            Some(rejected!(f.admin.mock_all_auths().try_governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            )))
        }
        Branch::GovernanceTooManySigners => {
            let f = Fixture::setup_quiet();
            let mut set = soroban_sdk::Vec::new(&f.env);
            for _ in 0..(crate::governance::MAX_SIGNERS + 1) {
                set.push_back(Address::generate(&f.env));
            }
            Some(rejected!(f.admin.mock_all_auths().try_governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            )))
        }
        Branch::GovernanceSignersNotDistinct => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let set = addrs(&f.env, &[a]);
            Some(rejected!(f.admin.mock_all_auths().try_governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            )))
        }
        Branch::GovernanceProposalNotFound => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let b = Address::generate(&f.env);
            let set = addrs(&f.env, &[a.clone(), b]);
            f.admin.mock_all_auths().governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            );
            Some(rejected!(f.admin.mock_all_auths().try_governance_sign(&a, &999)))
        }
        Branch::GovernanceVetoWindowOpen => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let b = Address::generate(&f.env);
            let set = addrs(&f.env, &[a.clone(), b.clone()]);
            f.admin.mock_all_auths().governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            );
            f.admin.mock_all_auths().governance_propose(&a, &crate::GovernanceAction::SetFeeBps(1));
            f.admin.mock_all_auths().governance_sign(&a, &1);
            f.admin.mock_all_auths().governance_sign(&b, &1);
            Some(rejected!(f.admin.mock_all_auths().try_governance_execute(
                &f.sender,
                &1,
            )))
        }
        Branch::GovernanceVetoWindowClosed => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let b = Address::generate(&f.env);
            let set = addrs(&f.env, &[a.clone(), b]);
            f.admin.mock_all_auths().governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            );
            f.admin.mock_all_auths().governance_propose(&a, &crate::GovernanceAction::SetFeeBps(1));
            f.advance_time(crate::governance::DEFAULT_VETO_WINDOW_SECONDS + 1);
            Some(rejected!(f.admin.mock_all_auths().try_governance_veto(&a, &1)))
        }
        Branch::GovernanceVetoWindowTooShort => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let b = Address::generate(&f.env);
            let set = addrs(&f.env, &[a, b]);
            Some(rejected!(f.admin.mock_all_auths().try_governance_bootstrap(
                &f.governor,
                &set,
                &0,
            )))
        }
        Branch::GovernanceAlreadyVetoed => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let b = Address::generate(&f.env);
            let set = addrs(&f.env, &[a.clone(), b.clone()]);
            f.admin.mock_all_auths().governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            );
            f.admin.mock_all_auths().governance_propose(&a, &crate::GovernanceAction::SetFeeBps(1));
            f.admin.mock_all_auths().governance_veto(&a, &1);
            Some(rejected!(f.admin.mock_all_auths().try_governance_veto(&b, &1)))
        }
        Branch::GovernanceAlreadyExecuted => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let b = Address::generate(&f.env);
            let set = addrs(&f.env, &[a.clone(), b.clone()]);
            f.admin.mock_all_auths().governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            );
            f.admin.mock_all_auths().governance_propose(&a, &crate::GovernanceAction::SetFeeBps(1));
            f.admin.mock_all_auths().governance_sign(&a, &1);
            f.admin.mock_all_auths().governance_sign(&b, &1);
            f.advance_time(crate::governance::DEFAULT_VETO_WINDOW_SECONDS + 1);
            f.admin.mock_all_auths().governance_execute(&f.sender, &1);
            Some(rejected!(f.admin.mock_all_auths().try_governance_sign(&a, &1)))
        }
        Branch::GovernanceDuplicateSignature => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let b = Address::generate(&f.env);
            let set = addrs(&f.env, &[a.clone(), b]);
            f.admin.mock_all_auths().governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            );
            f.admin.mock_all_auths().governance_propose(&a, &crate::GovernanceAction::SetFeeBps(1));
            f.admin.mock_all_auths().governance_sign(&a, &1);
            Some(rejected!(f.admin.mock_all_auths().try_governance_sign(&a, &1)))
        }
        Branch::GovernanceSignaturesInsufficient => {
            let f = Fixture::setup_quiet();
            let a = Address::generate(&f.env);
            let b = Address::generate(&f.env);
            let set = addrs(&f.env, &[a.clone(), b]);
            f.admin.mock_all_auths().governance_bootstrap(
                &f.governor,
                &set,
                &crate::governance::DEFAULT_VETO_WINDOW_SECONDS,
            );
            f.admin.mock_all_auths().governance_propose(&a, &crate::GovernanceAction::SetFeeBps(1));
            f.advance_time(crate::governance::DEFAULT_VETO_WINDOW_SECONDS + 1);
            Some(rejected!(f.admin.mock_all_auths().try_governance_execute(
                &f.sender,
                &1,
            )))
        }
        Branch::GovernanceTimelockRequired => {
            let g = Governed::new();
            Some(rejected!(g
                .f.admin
                .mock_all_auths().try_set_fee_bps(&g.f.governor, &100)))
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
                &(now + 3 * DAY),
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
            f.admin.mock_all_auths().execute_scheduled(&id, &f.recipient);
            Some(rejected!(f.admin
                .mock_all_auths().try_execute_scheduled(&id, &f.recipient)))
        }
        Branch::IntentNotExpired => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now, now + DAY);
            Some(rejected!(f.admin.try_reclaim_expired(&id)))
        }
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
                .mock_all_auths().set_sponsor_active(&sponsor, &false);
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
        Branch::ClaimNonceReplay => {
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            register_sponsor(&f, &sponsor, 10_000, 10_000);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY);
            enroll(&f, &f.recipient);
            let admin_contract = f.admin_id.clone();
            f.env.as_contract(&admin_contract, || {
                sponsor::mark_nonce(&f.env, &sponsor, &f.recipient, 5);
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
            Some(rejected!(f.admin.mock_all_auths().try_policy_execute_asset(&f.token)))
        }
        Branch::PolicyNoQueuedChange => {
            let f = Fixture::setup_quiet();
            let admin = Address::generate(&f.env);
            f.admin.mock_all_auths().policy_init(&f.governor, &admin);
            Some(rejected!(f.admin.mock_all_auths().try_policy_execute_asset(&f.token)))
        }
        Branch::PolicyTimelockNotElapsed => {
            let f = Fixture::setup_quiet();
            let admin = Address::generate(&f.env);
            f.admin.mock_all_auths().policy_init(&f.governor, &admin);
            f.admin.mock_all_auths().policy_propose_asset(&f.token, &false);
            Some(rejected!(f.admin.mock_all_auths().try_policy_execute_asset(&f.token)))
        }
        Branch::PolicyNoPendingHandoff => {
            let f = Fixture::setup_quiet();
            let admin = Address::generate(&f.env);
            f.admin.mock_all_auths().policy_init(&f.governor, &admin);
            Some(rejected!(f.admin.mock_all_auths().try_policy_accept_handoff()))
        }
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
        Branch::StreamNotActive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.core.mock_all_auths().cancel_stream(&f.sender, &id);
            Some(rejected!(f.admin
                .mock_all_auths().try_propose_rate_change(&f.sender, &id, &1)))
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
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_ownership_transfer(&target, &999)))
        }
        Branch::AcceptNotTarget => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let target = soroban_sdk::Address::generate(&f.env);
            let stranger = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths().propose_ownership_transfer(&f.sender, &id, &target);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_ownership_transfer(&stranger, &id)))
        }
        Branch::OwnershipProposalExpired => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let target = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths().propose_ownership_transfer(&f.sender, &id, &target);
            f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_ownership_transfer(&target, &id)))
        }
        Branch::CancelProposalNotProposer => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
            let target = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths().propose_ownership_transfer(&f.sender, &id, &target);
            Some(rejected!(f.admin
                .mock_all_auths().try_cancel_ownership_transfer(&f.recipient, &id)))
        }
        Branch::ProposeNotAuthorized => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stranger = soroban_sdk::Address::generate(&f.env);
            let target = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.admin
                .mock_all_auths().try_propose_ownership_transfer(&stranger, &id, &target)))
        }
        Branch::ProposeInvalidTarget => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.admin
                .mock_all_auths().try_propose_ownership_transfer(&f.sender, &id, &f.sender)))
        }
        Branch::ProposeAlreadyPending => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let first = soroban_sdk::Address::generate(&f.env);
            let second = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths().propose_ownership_transfer(&f.sender, &id, &first);
            Some(rejected!(f.admin
                .mock_all_auths().try_propose_ownership_transfer(&f.sender, &id, &second)))
        }
        Branch::SenderTransferNotFound => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_sender_transfer(&f.recipient, &id, &1)))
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
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_sender_transfer(&new_sender, &id, &1)))
        }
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
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_sender_transfer(&f.recipient, &id, &2)))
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
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_sender_transfer(&f.recipient, &id, &1)))
        }
        Branch::SenderTransferPending => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let first = soroban_sdk::Address::generate(&f.env);
            let second = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths().propose_sender_transfer(&f.sender, &id, &first, &1, &false);
            Some(rejected!(f.admin
                .mock_all_auths().try_propose_sender_transfer(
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
            Some(rejected!(f.admin
                .mock_all_auths().try_expire_sender_transfer(&id)))
        }
        Branch::IntentParamsMismatch => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now, now + DAY);
            let contract = f.admin_id.clone();
            f.env.as_contract(&contract, || {
                let mut intent: streampay_types::ScheduledIntent = f
                    .env
                    .storage()
                    .persistent()
                    .get(&ScheduleDataKey::Intent(id))
                    .unwrap();
                intent.deposit += 1;
                f.env
                    .storage()
                    .persistent()
                    .set(&ScheduleDataKey::Intent(id), &intent);
            });
            Some(rejected!(f.admin
                .mock_all_auths().try_execute_scheduled(&id, &f.recipient)))
        }
        Branch::IntentExpired => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now, now + DAY);
            f.advance_time(DAY);
            Some(rejected!(f.admin
                .mock_all_auths().try_execute_scheduled(&id, &f.recipient,)))
        }
        Branch::IntentNotYetExecutable => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now + DAY, now + 3 * DAY);
            Some(rejected!(f.admin
                .mock_all_auths().try_execute_scheduled(&id, &f.recipient,)))
        }
        Branch::IntentNotCancellable => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let id = schedule_intent(&f, now, now + DAY);
            Some(rejected!(f.admin
                .mock_all_auths().try_cancel_scheduled(&f.sender, &id,)))
        }
        Branch::RateProposeNotAuthorized => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stranger = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.admin
                .mock_all_auths().try_propose_rate_change(
                    &stranger,
                    &id,
                    &(DEPOSIT / (10 * DAY) as i128)
                )))
        }
        Branch::RateProposalAmountNonPositive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.admin
                .mock_all_auths().try_propose_rate_change(&f.sender, &id, &0)))
        }
        Branch::RateProposalWindowElapsed => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, DAY, false);
            // The window closed while the stream stayed Active (nothing was
            // withdrawn), so there is no remaining window to re-rate.
            f.advance_time(2 * DAY);
            Some(rejected!(f.admin
                .mock_all_auths().try_propose_rate_change(&f.sender, &id, &1)))
        }
        Branch::RateProposalPending => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let rate = (DEPOSIT / (10 * DAY) as i128) + 1;
            f.admin
                .mock_all_auths().propose_rate_change(&f.sender, &id, &rate);
            Some(rejected!(f.admin
                .mock_all_auths().try_propose_rate_change(&f.recipient, &id, &rate)))
        }
        Branch::RateAcceptNotTarget => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stranger = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths().propose_rate_change(&f.sender, &id, &1);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_rate_change(&stranger, &id)))
        }
        Branch::RateProposalExpired => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.admin
                .mock_all_auths().propose_rate_change(&f.sender, &id, &1);
            f.advance_time(RATE_PROPOSAL_TTL_SECONDS);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::NoPendingRateChange => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RateCancelNotProposer => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
            f.admin
                .mock_all_auths().propose_rate_change(&f.sender, &id, &1);
            Some(rejected!(f.admin
                .mock_all_auths().try_cancel_rate_change(&f.recipient, &id)))
        }
        Branch::RateProductOverflow => {
            Some(crate::lineage::streamed_at(i128::MAX, 3, 3).unwrap_err())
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
            Some(rejected!(f.admin
                .mock_all_auths().try_split_stream(&id, &0, &end, &end)))
        }
        Branch::RateSegmentLimitReached => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            fill_rate_segments(&f, id, MAX_RATE_SEGMENTS - 1);
            f.advance_time(1);
            let s = f.core.get_stream(&id);
            let remaining = s.deposit - f.core.available(&id);
            Some(rejected!(f.admin.mock_all_auths().try_split_stream(
                &id,
                &(remaining / 2),
                &s.end_time,
                &(s.end_time + DAY),
            )))
        }
        Branch::MergeSameStream => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.admin
                .mock_all_auths().try_merge_streams(&id, &id)))
        }
        Branch::MergeIncompatible => {
            let f = Fixture::setup_quiet();
            let a = f.create_stream(DEPOSIT / 2, DAY, 10 * DAY, false);
            let b = f.create_stream(DEPOSIT / 2, DAY, 10 * DAY, true);
            Some(rejected!(f.admin
                .mock_all_auths().try_merge_streams(&a, &b)))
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
                &ConditionPredicate::Boolean(true),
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
                &ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            Some(rejected!(f.admin.mock_all_auths().try_register_condition(
                &f.sender,
                &id,
                &ConditionPredicate::Boolean(true),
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
                &ConditionPredicate::Boolean(true),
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
                &ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            f.admin.mock_all_auths().attest_condition(
                &pub1,
                &id,
                &ConditionPredicate::Boolean(true),
            );
            Some(rejected!(f.admin.mock_all_auths().try_attest_condition(
                &pub1,
                &id,
                &ConditionPredicate::Boolean(true),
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
                &ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            Some(rejected!(f.admin.mock_all_auths().try_attest_condition(
                &rogue,
                &id,
                &ConditionPredicate::Boolean(true),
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
                &ConditionPredicate::TimeWindow(now, now + 10),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            f.advance_time(20);
            Some(rejected!(f.admin.mock_all_auths().try_attest_condition(
                &pub1,
                &id,
                &ConditionPredicate::TimeWindow(now, now + 10),
            )))
        }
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
                &ConditionPredicate::Boolean(true),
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
                &ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            )))
        }
        Branch::ContractFrozen => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            f.admin.mock_all_auths().set_frozen(&f.governor, &true);
            let s = f.core.get_stream(&id);
            Some(rejected!(f.admin.mock_all_auths().try_split_stream(
                &id,
                &(DEPOSIT / 2),
                &s.end_time,
                &(s.end_time + DAY),
            )))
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
            Some(rejected!(f.admin
                .mock_all_auths().try_set_fee_bps(&f.governor, &(MAX_FEE_BPS + 1),)))
        }
        Branch::AcceptGovernorNoPending => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_governor(&f.sender)))
        }
        Branch::AcceptGovernorNotNominee => {
            let f = Fixture::setup_quiet();
            f.admin
                .mock_all_auths().nominate_governor(&f.governor, &f.recipient);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_governor(&f.sender)))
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
        Branch::ExecuteUpgradeNoPending => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.admin
                .mock_all_auths().try_execute_upgrade(&f.governor)))
        }
        Branch::TimelockNotExpired => {
            let f = Fixture::setup_quiet();
            let dummy_wasm_hash = soroban_sdk::BytesN::from_array(&f.env, &[0x42; 32]);
            f.admin.mock_all_auths().propose_upgrade(
                &f.governor,
                &dummy_wasm_hash,
                &streampay_contract::MIN_UPGRADE_DELAY_SECONDS,
            );
            Some(rejected!(f.admin
                .mock_all_auths().try_execute_upgrade(&f.governor)))
        }
        Branch::CancelUpgradeNoPending => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.admin
                .mock_all_auths().try_cancel_upgrade(&f.governor)))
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
            let f = Fixture::setup_quiet();
            let sponsor = Address::generate(&f.env);
            let op = crate::sponsor_test::test_signer(&f.env, 7);
            let ben = crate::sponsor_test::test_signer(&f.env, 8);
            crate::sponsor_test::register_op(&f, &sponsor, &op, 10_000, 10_000, DAY);
            f.admin
                .mock_all_auths()
                .enroll_beneficiary(&f.recipient, &ben.public_key);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(crate::sponsor_test::relay_claim_for(
                &f,
                &sponsor,
                &f.recipient,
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
            Some(rejected!(f.admin
                .mock_all_auths().try_submit_oracle_time(&pub1, &now)))
        }
        Branch::OracleReportTooOld => {
            let f = Fixture::setup_quiet();
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let mut pubs = soroban_sdk::Vec::new(&f.env);
            pubs.push_back(pub1.clone());
            f.admin
                .mock_all_auths().set_oracle_config(&f.governor, &pubs, &1, &3600);
            let now = f.env.ledger().timestamp();
            // Future timestamp exceeding now + max_stale_seconds triggers OracleReportTooOld
            Some(rejected!(f.admin
                .mock_all_auths().try_submit_oracle_time(&pub1, &(now + 4000))))
        }
        Branch::NotOraclePublisher => {
            let f = Fixture::setup_quiet();
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let unauthorized = soroban_sdk::Address::generate(&f.env);
            let mut pubs = soroban_sdk::Vec::new(&f.env);
            pubs.push_back(pub1);
            f.admin
                .mock_all_auths().set_oracle_config(&f.governor, &pubs, &1, &3600);
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.admin
                .mock_all_auths().try_submit_oracle_time(&unauthorized, &now)))
        }
        Branch::RateAcceptStaleParties => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.admin
                .mock_all_auths().propose_rate_change(&f.sender, &id, &1);
            // The accepting recipient hands their role over before accepting:
            // the offer was negotiated with them, not with their successor.
            let heir = soroban_sdk::Address::generate(&f.env);
            f.admin
                .mock_all_auths().propose_ownership_transfer(&f.recipient, &id, &heir);
            f.admin
                .mock_all_auths().accept_ownership_transfer(&heir, &id);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RateReserveOverflow => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            // The proposal itself only stores a rate; the overflow shows when
            // acceptance prices it over the remaining window.
            f.admin
                .mock_all_auths().propose_rate_change(&f.sender, &id, &i128::MAX);
            f.advance_time(2 * DAY);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RateHeadroomUnderflow => None,
        Branch::RatePolicyBelowFloor => {
            let f = Fixture::setup_quiet();
            set_rate_policy(&f, 1_000, 0);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.admin
                .mock_all_auths().propose_rate_change(&f.sender, &id, &5);
            f.advance_time(2 * DAY);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RatePolicyAboveCeiling => {
            let f = Fixture::setup_quiet();
            set_rate_policy(&f, 0, 1_000);
            // Deposited below the ceiling (its derived rate is 11 units/s), so
            // the stream exists and the ceiling is what the *proposal* breaks.
            let id = f.create_stream(MIN_STREAM_DEPOSIT, DAY, 10 * DAY, false);
            f.admin
                .mock_all_auths().propose_rate_change(&f.sender, &id, &2_000);
            f.advance_time(2 * DAY);
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RateTopUpTransferFailed => {
            let f = RefusingFixture::setup_quiet();
            let id = f.create(DEPOSIT, 0, 10 * DAY);
            f.admin
                .mock_all_auths().propose_rate_change(&f.sender, &id, &(RATE_PER_SECOND * 2));
            f.advance_time(DAY);
            f.refuse(false, true); // the asset stops accepting the shortfall pull
            Some(rejected!(f.admin
                .mock_all_auths_allowing_non_root_auth()
                .try_accept_rate_change(&f.recipient, &id)))
        }
        Branch::RateRefundFailed => {
            let f = RefusingFixture::setup_quiet();
            let id = f.create(DEPOSIT, 0, 10 * DAY);
            f.admin
                .mock_all_auths().propose_rate_change(&f.sender, &id, &1);
            f.advance_time(DAY);
            f.refuse(true, false); // the asset stops paying out the freed escrow
            Some(rejected!(f.admin
                .mock_all_auths().try_accept_rate_change(&f.recipient, &id)))
        }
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
            Some(rejected!(f.admin
                .mock_all_auths().try_set_fee_bps(&stranger, &0)))
        }
        Branch::PayoutOverflow => None,
        Branch::RecipientPayoutFailed => {
            let f = RefusingFixture::setup_quiet();
            let id = f.create(DEPOSIT, 0, 10 * DAY);
            f.advance_time(DAY); // 1 of 10 days accrued
            f.refuse(true, false); // asset stops paying out
            let ids = soroban_sdk::vec![&f.env, id];
            Some(rejected!(f.admin
                .mock_all_auths()
                .try_withdraw_many(&f.recipient, &ids, &false)))
        }
        Branch::SchemaVersionUnsupported => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stream = f.core.get_stream(&id);
            // Forge a record tagged with a layout this build has never seen —
            // exactly what a downgrade (or a corrupted write) would produce.
            let future = VersionedStream {
                version: CURRENT_STREAM_RECORD_VERSION + 1,
                stream,
            };
            f.env.as_contract(&f.core_id, || {
                f.env
                    .storage()
                    .persistent()
                    .set(&DataKey::Stream(id), &future);
            });
            Some(rejected!(f.core.mock_all_auths().try_get_stream(&id)))
        }
        Branch::StreamNotFound => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.core.mock_all_auths().try_get_stream(&999)))
        }
        Branch::WithdrawManyNotStreamRecipient => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            let mut ids = soroban_sdk::Vec::new(&f.env);
            ids.push_back(id);
            // A stranger batching a known id cannot claim someone else's
            // accrual; the entry is reported, not paid.
            let other = soroban_sdk::Address::generate(&f.env);
            Some(skipped!(f.admin
                .mock_all_auths().try_withdraw_many(&other, &ids, &false)))
        }
        Branch::WithdrawMaxNothingToWithdraw => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.core.mock_all_auths().try_withdraw_max(&id)))
        }
    }
}


fn is_cross_contract(branch: Branch) -> bool {
    matches!(
        branch,
        Branch::DisputeNotOpen
            | Branch::SetFeeRateTooHigh
            | Branch::AcceptGovernorNoPending
            | Branch::AcceptGovernorNotNominee
            | Branch::WithdrawTreasuryAmountNonPositive
            | Branch::WithdrawTreasuryExceedsBalance
            | Branch::TreasuryPayoutFailed
            | Branch::ExecuteUpgradeNoPending
            | Branch::TimelockNotExpired
            | Branch::CancelUpgradeNoPending
            | Branch::UpgradeDelayTooShort
            | Branch::SponsoredWithdrawAmountExceedsAvailable
            | Branch::InvalidOracleThreshold
            | Branch::OraclePublishersNotConfigured
            | Branch::OracleReportTooOld
            | Branch::NotOraclePublisher
            | Branch::RateAcceptStaleParties
            | Branch::RateReserveOverflow
            | Branch::RatePolicyBelowFloor
            | Branch::RatePolicyAboveCeiling
            | Branch::RateTopUpTransferFailed
            | Branch::RateRefundFailed
            | Branch::LineageStreamEncumbered
            | Branch::SchemaVersionUnsupported
            | Branch::StreamNotFound
            | Branch::WithdrawManyNotStreamRecipient
            | Branch::WithdrawMaxNothingToWithdraw
    )
}

fn core_branch_for(branch: Branch) -> CoreBranch {
    match branch {
        Branch::DisputeNotOpen => CoreBranch::DisputeNotOpen,
        Branch::SetFeeRateTooHigh => CoreBranch::SetFeeRateTooHigh,
        Branch::AcceptGovernorNoPending => CoreBranch::AcceptGovernorNoPending,
        Branch::AcceptGovernorNotNominee => CoreBranch::AcceptGovernorNotNominee,
        Branch::WithdrawTreasuryAmountNonPositive => CoreBranch::WithdrawTreasuryAmountNonPositive,
        Branch::WithdrawTreasuryExceedsBalance => CoreBranch::WithdrawTreasuryExceedsBalance,
        Branch::TreasuryPayoutFailed => CoreBranch::TreasuryPayoutFailed,
        Branch::ExecuteUpgradeNoPending => CoreBranch::ExecuteUpgradeNoPending,
        Branch::TimelockNotExpired => CoreBranch::TimelockNotExpired,
        Branch::CancelUpgradeNoPending => CoreBranch::CancelUpgradeNoPending,
        Branch::UpgradeDelayTooShort => CoreBranch::UpgradeDelayTooShort,
        Branch::SponsoredWithdrawAmountExceedsAvailable => CoreBranch::SponsoredWithdrawAmountExceedsAvailable,
        Branch::InvalidOracleThreshold => CoreBranch::InvalidOracleThreshold,
        Branch::OraclePublishersNotConfigured => CoreBranch::OraclePublishersNotConfigured,
        Branch::OracleReportTooOld => CoreBranch::OracleReportTooOld,
        Branch::NotOraclePublisher => CoreBranch::NotOraclePublisher,
        Branch::RateAcceptStaleParties => CoreBranch::RateAcceptStaleParties,
        Branch::RateReserveOverflow => CoreBranch::RateReserveOverflow,
        Branch::RatePolicyBelowFloor => CoreBranch::RatePolicyBelowFloor,
        Branch::RatePolicyAboveCeiling => CoreBranch::RatePolicyAboveCeiling,
        Branch::RateTopUpTransferFailed => CoreBranch::RateTopUpTransferFailed,
        Branch::RateRefundFailed => CoreBranch::RateRefundFailed,
        Branch::LineageStreamEncumbered => CoreBranch::LineageStreamEncumbered,
        Branch::SchemaVersionUnsupported => CoreBranch::SchemaVersionUnsupported,
        Branch::StreamNotFound => CoreBranch::StreamNotFound,
        Branch::WithdrawManyNotStreamRecipient => CoreBranch::WithdrawManyNotStreamRecipient,
        Branch::WithdrawMaxNothingToWithdraw => CoreBranch::WithdrawMaxNothingToWithdraw,
        other => panic!("not a cross-contract branch: {other:?}"),
    }
}

#[test]
fn error_surface_matrix_proves_every_branch_is_reachable() {
    let mut failures: Vec<std::string::String> = Vec::new();
    for &branch in Branch::ALL.iter() {
        trace::clear();
        core_trace::clear();
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| probe(branch)));
        let hits = trace::drain();
        let core_hits = core_trace::drain();
        let got = match outcome {
            Ok(got) => got,
            Err(_) => {
                failures.push(std::format!("{branch:?}: probe panicked"));
                continue;
            }
        };
        match branch.reachability() {
            Reachability::Reachable => match got {
                None => failures.push(std::format!(
                    "{branch:?}: produced no rejection but is marked Reachable"
                )),
                Some(error) => {
                    if error != branch.error() {
                        failures.push(std::format!(
                            "{branch:?}: returned {error:?}, expected {:?}",
                            branch.error()
                        ));
                    }
                    if is_cross_contract(branch) {
                        let expected = core_branch_for(branch);
                        if !core_hits.contains(&expected) {
                            failures.push(std::format!(
                                "{branch:?}: cross-contract branch did not fire in core (trace: {core_hits:?})"
                            ));
                        }
                    } else if !hits.contains(&branch) {
                        failures.push(std::format!(
                            "{branch:?}: classified reachable but never fired (trace: {hits:?})"
                        ));
                    }
                }
            },
            Reachability::Defensive => {
                if got.is_some() || !hits.is_empty() {
                    failures.push(std::format!(
                        "{branch:?}: defensive branch unexpectedly fired (trace: {hits:?})"
                    ));
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} branch probes failed:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn defensive_branches_are_exactly_documented() {
    let defensive: Vec<Branch> = Branch::ALL
        .iter()
        .copied()
        .filter(|b| b.reachability() == Reachability::Defensive)
        .collect();
    let expected = std::vec![
        Branch::RateSegmentSumOverflow,
        Branch::LineageConservationViolated,
        Branch::WithdrawManyTotalOverflow,
        Branch::RateHeadroomUnderflow,
        Branch::AvailableBalanceOverflow,
        Branch::PayoutOverflow,
    ];
    assert_eq!(
        defensive, expected,
        "the admin defensive set changed; pin the exact set or add a firing test"
    );
    assert_eq!(Branch::ALL.len(), 119, "admin branch registry length changed");
}

#[test]
fn branch_registry_has_no_duplicates() {
    for (i, &a) in Branch::ALL.iter().enumerate() {
        for &b in &Branch::ALL[i + 1..] {
            assert_ne!(a, b, "branch {a:?} appears more than once in Branch::ALL");
        }
    }
}

#[test]
fn retired_codes_are_not_produced_by_either_contract() {
    for &code in streampay_contract::surface::RETIRED_CODES.iter() {
        assert!(
            !CoreBranch::ALL.iter().any(|b| b.error() == code),
            "retired code {code:?} is still produced by a core branch"
        );
        assert!(
            !Branch::ALL.iter().any(|b| b.error() == code),
            "retired code {code:?} is still produced by an admin branch"
        );
    }
}

#[test]
fn branch_registry_has_no_cross_crate_duplicates() {
    // A branch is one `(entrypoint, condition)` validation decision. Two
    // branches with the same pair inside one registry are a duplicate, and a
    // cross-crate duplicate is the same pair under different branch names.
    // Same-named mirrored branches (below) are intentional: the split design
    // keeps a core setter's branch in both registries when the admin entrypoint
    // is the only caller, and docs/ERROR_SURFACE.md attributes each copy to its
    // own contract's entrypoint list.
    let mut duplicates: Vec<std::string::String> = Vec::new();

    for (i, a) in Branch::ALL.iter().enumerate() {
        for ea in a.entrypoints() {
            for b in &Branch::ALL[i + 1..] {
                for eb in b.entrypoints() {
                    if ea == eb && a.condition() == b.condition() {
                        duplicates.push(std::format!(
                            "admin intra-registry duplicate on ({ea}, {condition}): {a:?} and {b:?}",
                            condition = a.condition()
                        ));
                    }
                }
            }
        }
    }
    for (i, a) in CoreBranch::ALL.iter().enumerate() {
        for ea in a.entrypoints() {
            for b in &CoreBranch::ALL[i + 1..] {
                for eb in b.entrypoints() {
                    if ea == eb && a.condition() == b.condition() {
                        duplicates.push(std::format!(
                            "core intra-registry duplicate on ({ea}, {condition}): {a:?} and {b:?}",
                            condition = a.condition()
                        ));
                    }
                }
            }
        }
    }
    for &a in Branch::ALL.iter() {
        for ea in a.entrypoints() {
            for &b in CoreBranch::ALL.iter() {
                // Mirrored shared branches deliberately carry the same name.
                if std::format!("{a:?}") == std::format!("{b:?}") {
                    continue;
                }
                for eb in b.entrypoints() {
                    if ea == eb && a.condition() == b.condition() {
                        duplicates.push(std::format!(
                            "cross-crate duplicate on ({ea}, {condition}): admin {a:?} and core {b:?}",
                            condition = a.condition()
                        ));
                    }
                }
            }
        }
    }
    assert!(
        duplicates.is_empty(),
        "duplicate branches across registries:\n{}",
        duplicates.join("\n")
    );
}

#[test]
fn defensive_sets_are_pinned_in_both_contracts() {
    let core_defensive: Vec<CoreBranch> = CoreBranch::ALL
        .iter()
        .copied()
        .filter(|b| b.reachability() == streampay_contract::surface::Reachability::Defensive)
        .collect();
    let admin_defensive: Vec<Branch> = Branch::ALL
        .iter()
        .copied()
        .filter(|b| b.reachability() == Reachability::Defensive)
        .collect();
    assert_eq!(
        core_defensive,
        std::vec![
            CoreBranch::AvailableBalanceOverflow,
            CoreBranch::CancelSplitOverflow,
            CoreBranch::PayoutOverflow,
            CoreBranch::RateSegmentSumOverflow,
            CoreBranch::RateHeadroomUnderflow,
        ]
    );
    assert_eq!(
        admin_defensive,
        std::vec![
            Branch::RateSegmentSumOverflow,
            Branch::LineageConservationViolated,
            Branch::WithdrawManyTotalOverflow,
            Branch::RateHeadroomUnderflow,
            Branch::AvailableBalanceOverflow,
            Branch::PayoutOverflow,
        ]
    );
    assert_eq!(CoreBranch::ALL.len(), 123);
    assert_eq!(Branch::ALL.len(), 119);
}
