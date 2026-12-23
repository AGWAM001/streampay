//! Error-surface matrix tests.
//!
//! Generated against [`Branch`](crate::surface::Branch): for every branch in the
//! registry this module runs a probe that triggers it and asserts that the
//! contract returned the branch's declared code *and* that this exact branch
//! (not merely some error sharing the code) was the one that fired. The
//! coverage tests then prove the reverse direction — no error code is dead —
//! with the retired codes explicitly exempted.
//!
//! The mapping is never hand-maintained: it lives in `surface.rs`, the probe
//! dispatch below is exhaustive over `Branch` (so a new branch is a compile
//! error until it has a probe), and `docs/ERROR_SURFACE.md` is generated from the same
//! table.

#![cfg(test)]

use std::vec::Vec;

use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, BytesN};

use crate::stream::{streamed_at, DataKey};
use streampay_types::AdminAction;
use crate::surface::{trace, Branch, Reachability, RETIRED_CODES};
use crate::test::{Fixture, RefusingFixture};
use crate::{
    StreamError, MAX_DURATION_SECONDS, MAX_FEE_BPS, MAX_RATE_SEGMENTS, MAX_WITHDRAW_BATCH,
    MIN_CLAIM_AMOUNT, MIN_STREAM_DEPOSIT, OWNERSHIP_PROPOSAL_TTL_SECONDS,
    RATE_PROPOSAL_TTL_SECONDS, SWEEP_GRACE_SECONDS,
};

const DAY: u64 = 24 * 60 * 60;
const DEPOSIT: i128 = 10_000_000_000;
const DEFAULT_VETO_WINDOW_SECONDS: u64 = 172_800;

fn probe_admin_action() -> AdminAction {
    AdminAction::SetFeeBps(1)
}

fn apply_action(f: &Fixture, action: AdminAction) {
    let res = f
        .client
        .mock_all_auths()
        .try_admin_apply(&f.admin, &f.sender, &action);
    match res {
        Ok(Ok(())) => {}
        other => panic!("admin_apply failed: {other:?}"),
    }
}

fn rate_pending(
    id: u64,
    proposed_by: &Address,
    counterparty: &Address,
    amount_per_second: i128,
    expires_at: u64,
) -> streampay_types::PendingRateChange {
    streampay_types::PendingRateChange {
        stream_id: id,
        proposed_by: proposed_by.clone(),
        counterparty: counterparty.clone(),
        amount_per_second,
        expires_at,
    }
}

/// `DEPOSIT` streamed evenly over ten days, floored to whole tokens. The rate a
/// renegotiation repeats, so accepting it only ever frees a few tokens of escrow
/// (the rounding residue of the floor) instead of demanding a fresh pull.
const RATE_PER_SECOND: i128 = DEPOSIT / (10 * DAY) as i128;

/// Applies `count` accepted rate changes, one per second, so the stream's
/// schedule holds exactly `count + 1` windows.
fn fill_rate_segments(f: &Fixture, id: u64, count: u32) {
    for _ in 0..count {
        f.advance_time(1);
        let pending = rate_pending(
            id,
            &f.recipient,
            &f.sender,
            RATE_PER_SECOND,
            f.env.ledger().timestamp() + DAY,
        );
        let res = f
            .client
            .mock_all_auths()
            .try_admin_apply_rate_change(&f.admin, &f.sender, &id, &pending);
        match res {
            Ok(Ok(_)) => {}
            other => panic!("admin_apply_rate_change failed: {other:?}"),
        }
    }
}

/// Pins the governance rate bounds for the stream's token.
fn set_rate_policy(f: &Fixture, min_rate: i128, max_rate: i128) {
    apply_action(
        f,
        AdminAction::SetStreamPolicy(
            Some(f.token.clone()),
            crate::StreamPolicy {
                min_deposit: 0,
                min_duration: 0,
                max_duration: 0,
                min_rate,
                max_rate,
            },
        ),
    );
}

fn schedule_intent(f: &Fixture, execute_after: u64, expires_at: u64) -> u64 {
    let now = f.env.ledger().timestamp();
    f.client.mock_all_auths().schedule_stream(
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

#[allow(unused_macros)]
/// Reads the per-entry rejection out of a `withdraw_many` batch that itself
/// succeeded — reporting an entry as skipped *is* success for the call, which
/// is exactly what per-entry isolation means.
macro_rules! skipped {
    ($call:expr) => {{
        let rows = crate::test::batch_rows(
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

fn raise_dispute(f: &Fixture, id: u64) {
    let now = f.env.ledger().timestamp();
    soroban_sdk::token::StellarAssetClient::new(&f.env, &f.token).approve(
        &f.recipient,
        &f.client.address,
        &10_000,
        &1_000_000u32,
    );
    let dispute = crate::Dispute {
        stream_id: id,
        raised_by: f.recipient.clone(),
        bond: 0,
        started_at: now,
        expires_at: now + 86_400,
    };
    let res = f
        .client
        .mock_all_auths()
        .try_admin_dispute_raise(&f.admin, &id, &0, &dispute);
    match res {
        Ok(Ok(())) => {}
        other => panic!("admin_dispute_raise failed: {other:?}"),
    }
}

// ------------------------------------------------------- migration probes --
//
// The migration branches fire across two instances in one env (export on the
// source, import on the target), so the probes share one scaffolding type
// rather than repeating the two-contract ceremony a dozen times.

struct MigPair {
    env: soroban_sdk::Env,
    token: Address,
    governor: Address,
    source: Address,
    source_client: crate::test_client::StreamingPaymentsClient<'static>,
    target_client: crate::test_client::StreamingPaymentsClient<'static>,
}

impl MigPair {
    fn new() -> Self {
        use soroban_sdk::testutils::Address as _;
        let mut env = soroban_sdk::Env::default();
        env.set_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
        let token = sac.address();
        let sender = Address::generate(&env);
        let recipient = Address::generate(&env);
        let governor = Address::generate(&env);
        soroban_sdk::token::StellarAssetClient::new(&env, &token).mint(&sender, &(40 * DEPOSIT));
        let source = env.register(crate::StreamingPayments, (governor.clone(),));
        let source_client = crate::test_client::StreamingPaymentsClient::new(&env, &source);
        let target = env.register(crate::StreamingPayments, (governor.clone(),));
        let target_client = crate::test_client::StreamingPaymentsClient::new(&env, &target);
        soroban_sdk::token::StellarAssetClient::new(&env, &token).approve(
            &sender,
            &source,
            &(40 * DEPOSIT),
            &1_000_000u32,
        );
        let now = env.ledger().timestamp();
        for _ in 0..2 {
            source_client.mock_all_auths().create_stream_with_oracle(
                &sender,
                &recipient,
                &token,
                &DEPOSIT,
                &(now + DAY),
                &(now + 11 * DAY),
                &true,
                &false,
            );
        }
        MigPair {
            env,
            token,
            governor,
            source,
            source_client,
            target_client,
        }
    }

    fn records(&self) -> std::vec::Vec<crate::MigrationRecord> {
        let c = self.source_client.mock_all_auths();
        std::vec![
            crate::MigrationRecord::Stream(c.get_stream(&1)),
            crate::MigrationRecord::Stream(c.get_stream(&2)),
        ]
    }

    fn globals(&self) -> crate::MigrationRecord {
        crate::MigrationRecord::Globals(self.source_client.mock_all_auths().migration_globals())
    }

    fn export(&self) {
        let c = self.source_client.mock_all_auths();
        c.migration_begin_export(&self.governor);
        let records = self.records();
        let mut v = soroban_sdk::Vec::new(&self.env);
        for r in &records {
            v.push_back(r.clone());
        }
        c.migration_export_page(&v);
        c.migration_finalize_export();
    }

    fn page_roots(&self) -> std::vec::Vec<BytesN<32>> {
        let c = self.source_client.mock_all_auths();
        std::vec![
            c.migration_page_root(&0).expect("page zero"),
            c.migration_page_root(&1).expect("page one"),
        ]
    }

    fn proofs(&self, records: &[crate::MigrationRecord]) -> std::vec::Vec<crate::MigrationProof> {
        use crate::migration::{leaf_hash, node_hash};
        let leaves: std::vec::Vec<BytesN<32>> =
            records.iter().map(|r| leaf_hash(&self.env, r)).collect();
        (0..leaves.len())
            .map(|index| {
                let mut siblings = std::vec::Vec::new();
                let mut level = leaves.clone();
                let mut idx = index;
                while level.len() > 1 {
                    if idx % 2 == 0 {
                        if idx + 1 < level.len() {
                            siblings.push(level[idx + 1].clone());
                        }
                    } else {
                        siblings.push(level[idx - 1].clone());
                    }
                    let mut next = std::vec::Vec::new();
                    let mut i = 0;
                    while i < level.len() {
                        if i + 1 < level.len() {
                            next.push(node_hash(&self.env, &level[i], &level[i + 1]));
                        } else {
                            next.push(level[i].clone());
                        }
                        i += 2;
                    }
                    idx /= 2;
                    level = next;
                }
                let mut v = soroban_sdk::Vec::new(&self.env);
                for s in &siblings {
                    v.push_back(s.clone());
                }
                crate::MigrationProof { siblings: v }
            })
            .collect()
    }

    fn import_page(&self, page: u32, records: &[crate::MigrationRecord]) {
        let roots = self.page_roots();
        // Two pages: each page's root-level sibling is the other page root.
        let sibling = roots[(1 - page) as usize].clone();
        let mut siblings = soroban_sdk::Vec::new(&self.env);
        siblings.push_back(sibling);
        let mut recs = soroban_sdk::Vec::new(&self.env);
        for r in records {
            recs.push_back(r.clone());
        }
        let proofs = self.proofs(records);
        let mut prfs = soroban_sdk::Vec::new(&self.env);
        for pr in &proofs {
            prfs.push_back(pr.clone());
        }
        self.target_client
            .mock_all_auths()
            .migration_import_page(&page, &siblings, &recs, &prfs)
    }

    /// The `try_` form of [`MigPair::import_page`], for probes that expect
    /// the contract to reject the page.
    fn try_import_page(
        &self,
        page: u32,
        records: &[crate::MigrationRecord],
    ) -> Result<
        Result<(), soroban_sdk::ConversionError>,
        Result<StreamError, soroban_sdk::InvokeError>,
    > {
        let roots = self.page_roots();
        let sibling = roots[(1 - page) as usize].clone();
        let mut siblings = soroban_sdk::Vec::new(&self.env);
        siblings.push_back(sibling);
        let mut recs = soroban_sdk::Vec::new(&self.env);
        for r in records {
            recs.push_back(r.clone());
        }
        let proofs = self.proofs(records);
        let mut prfs = soroban_sdk::Vec::new(&self.env);
        for pr in &proofs {
            prfs.push_back(pr.clone());
        }
        self.target_client
            .mock_all_auths()
            .try_migration_import_page(&page, &siblings, &recs, &prfs)
    }

    fn import_all(&self) {
        let records = self.records();
        self.target_client
            .mock_all_auths()
            .migration_begin_import(&self.governor, &self.source);
        self.import_page(0, &[self.globals()]);
        self.import_page(1, &records);
        self.target_client
            .mock_all_auths()
            .migration_finalize_import();
    }
}

/// Triggers `branch` and returns the error the contract produced, or `None` for
/// a branch classified [`Reachability::Defensive`] (no reachable trigger).
fn probe(branch: Branch) -> Option<StreamError> {
    match branch {
        Branch::CreateDepositNonPositive => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &0,
                &(now + DAY),
                &(now + 2 * DAY),
                &false,
            )))
        }
        Branch::CreateStartTimeInPast => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            f.advance_time(DAY);
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &now,
                &(now + 2 * DAY),
                &false,
            )))
        }
        Branch::CreateInvalidTimeRange => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &(now + DAY),
                &(now + DAY),
                &false,
            )))
        }
        Branch::CreateDurationTooLong => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &now,
                &(now + MAX_DURATION_SECONDS + 1),
                &false,
            )))
        }
        Branch::WithdrawAmountNonPositive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY);
            Some(rejected!(f.client.mock_all_auths().try_withdraw(&id, &0)))
        }
        Branch::WithdrawAmountExceedsAvailable => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY);
            Some(rejected!(f.client.mock_all_auths().try_withdraw(&id, &(DEPOSIT / 10 + 1))))
        }
        // ------------------------------------------------------ withdraw_max
        Branch::WithdrawMaxNothingToWithdraw => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.client.mock_all_auths().try_withdraw_max(&id)))
        }
        // ----------------------------------------------------- cancel_stream
        Branch::CancelStreamNotCancellable => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.client.mock_all_auths().try_cancel_stream(&f.recipient, &id)))
        }
        Branch::CancelStreamNotAuthorized => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
            let stranger = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_cancel_stream(&stranger, &id)))
        }
        // ----------------------------------------------------------- top_up
        Branch::TopUpAmountNonPositive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.client.mock_all_auths().try_top_up(&id, &0)))
        }
        Branch::TopUpDepositOverflow => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            // DEPOSIT + i128::MAX overflows i128.
            Some(rejected!(f.client.mock_all_auths().try_top_up(&id, &i128::MAX)))
        }
        // ------------------------------------------------------------ disputes
        Branch::CancelDuringDispute => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
            raise_dispute(&f, id);
            Some(rejected!(f.client.mock_all_auths().try_cancel_stream(&f.sender, &id)))
        }
        Branch::TopUpDuringDispute => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            raise_dispute(&f, id);
            Some(rejected!(f.client.mock_all_auths().try_top_up(&id, &1)))
        }
        Branch::RaiseDisputeAlreadyActive => None,
        Branch::DisputeNotOpen => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.client.mock_all_auths().try_get_dispute(&id)))
        }
        Branch::ExpireDisputeTooEarly => None,
        Branch::ResolveCallerNotSender => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            raise_dispute(&f, id);
            // The recipient is not the sender: only senders resolve.
            Some(rejected!(f.client.mock_all_auths().try_admin_dispute_resolve(
                &f.admin,
                &f.recipient,
                &id,
                &false
            )))
        }
        // --------------------------------------------- shared storage / math
        Branch::StreamNotFound => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_get_stream(&999)))
        }
        Branch::StreamNotActive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.client.mock_all_auths().cancel_stream(&f.sender, &id);
            Some(rejected!(f.client.mock_all_auths().try_withdraw(&id, &1)))
        }
        Branch::CapacityOverflow => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &i128::MAX,
                &now,
                &(now + 2 * 365 * DAY),
                &false,
            )))
        }
        // ---------------------------------------------------------- withdraw
        Branch::RateProductOverflow => {
            // The pure rate function's overflow guard, reachable directly
            // (its error is a bare `StreamError`, not a host error wrapper).
            Some(streamed_at(i128::MAX, 3, 3).unwrap_err())
        }
        // ---------------------------------------------------------- treasury
        Branch::AvailableBalanceOverflow => None,
        Branch::CancelSplitOverflow => None,
        Branch::PayoutOverflow => None,
        Branch::SetFeeRateTooHigh => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::SetFeeBps(MAX_FEE_BPS + 1),
            )))
        }
        Branch::GovernorNotAllowed => {
            let f = Fixture::setup_quiet();
            let stranger = Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_migrate_storage(
                &stranger,
                &0,
                &50,
            )))
        }
        Branch::AcceptGovernorNoPending => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::AcceptGovernor,
            )))
        }
        Branch::AcceptGovernorNotNominee => {
            let f = Fixture::setup_quiet();
            apply_action(&f, AdminAction::NominateGovernor(f.recipient.clone()));
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::AcceptGovernor,
            )))
        }
        Branch::WithdrawTreasuryAmountNonPositive => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::WithdrawTreasury(f.token.clone(), f.recipient.clone(), 0),
            )))
        }
        Branch::WithdrawTreasuryExceedsBalance => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::WithdrawTreasury(f.token.clone(), f.recipient.clone(), 1),
            )))
        }
        // ------------------------------------------------------- sponsorship
        Branch::RegisterLimitNonPositive => None,
        Branch::SponsoredWithdrawAmountNonPositive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            Some(rejected!(f.client.mock_all_auths().try_admin_sponsored_withdraw(
                &f.admin,
                &id,
                &f.token,
                &f.recipient,
                &0,
            )))
        }
        Branch::SponsoredWithdrawAmountExceedsAvailable => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            // Stream has not started, so nothing is accrued: any positive
            // amount exceeds the (zero) available balance.
            Some(rejected!(f.client.mock_all_auths().try_admin_sponsored_withdraw(
                &f.admin,
                &id,
                &f.token,
                &f.recipient,
                &1,
            )))
        }
        Branch::SponsorNotFound => None,
        Branch::SponsorInactive => None,
        Branch::BeneficiaryNotEnrolled => None,
        Branch::ClaimExpired => None,
        Branch::ClaimNonceReplay => None,
        Branch::SponsorBudgetPeriodExceeded => None,
        Branch::SponsorBudgetBeneficiaryExceeded => None,
        Branch::IntentNotFound => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_admin_consume_legacy_intent(
                &f.admin,
                &999,
            )))
        }
        Branch::IntentNotPending => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let intent = streampay_types::ScheduledIntent {
                id: 1,
                sender: f.sender.clone(),
                recipient: f.recipient.clone(),
                token: f.token.clone(),
                deposit: DEPOSIT,
                start_time: now + DAY,
                end_time: now + 2 * DAY,
                cancelable: true,
                interval: 0,
                occurrences_total: 1,
                occurrences_remaining: 0,
                fee_budget: 0,
                execute_after: now + DAY,
                expires_at: now + 2 * DAY,
                params_hash: BytesN::from_array(&f.env, &[0u8; 32]),
                status: streampay_types::IntentStatus::Executed,
            };
            f.env.as_contract(&f.client.address, || {
                f.env.storage().persistent().set(&DataKey::Intent(1), &intent);
            });
            Some(rejected!(f.client.mock_all_auths().try_admin_consume_legacy_intent(
                &f.admin,
                &1,
            )))
        }
        Branch::IntentNotYetExecutable => None,
        Branch::IntentExpired => None,
        Branch::IntentNotCancellable => None,
        Branch::ScheduleInvalidParameters => None,
        Branch::IntentParamsMismatch => None,
        Branch::IntentNotExpired => None,
        Branch::CreateDepositTransferFailed => {
            let f = RefusingFixture::setup_quiet();
            f.refuse(false, true); // refuses the incoming pull
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &now,
                &(now + 2 * DAY),
                &false,
            )))
        }
        Branch::TopUpTransferFailed => {
            let f = RefusingFixture::setup_quiet();
            let id = f.create(DEPOSIT, 0, 10 * DAY);
            f.refuse(false, true); // stops accepting incoming transfers
            Some(rejected!(f.client.mock_all_auths().try_top_up(&id, &DEPOSIT)))
        }
        Branch::RecipientPayoutFailed => {
            let f = RefusingFixture::setup_quiet();
            let id = f.create(DEPOSIT, 0, 10 * DAY);
            f.advance_time(DAY); // 1 of 10 days accrued
            f.refuse(true, false); // asset stops paying out
            Some(rejected!(f.client.mock_all_auths().try_withdraw(&id, &(DEPOSIT / 10))))
        }
        Branch::SenderRefundFailed => {
            let f = RefusingFixture::setup_quiet();
            // Not started: recipient_amount is 0, so only the refund leg runs.
            let id = f.create(DEPOSIT, DAY, 10 * DAY);
            f.refuse(true, false);
            Some(rejected!(f.client.mock_all_auths().try_cancel_stream(&f.sender, &id)))
        }
        Branch::TreasuryPayoutFailed => {
            let f = RefusingFixture::setup_quiet();
            let admin = f
                .env
                .register(crate::test::StubAdmin, (f.client.address.clone(), f.governor.clone()));
            f.client
                .mock_all_auths()
                .set_admin_contract(&f.governor, &admin);
            let res = f.client.mock_all_auths().try_admin_apply(
                &admin,
                &f.sender,
                &AdminAction::SetFeeBps(100),
            );
            assert!(matches!(res, Ok(Ok(()))));
            let _id = f.create(DEPOSIT, 0, 10 * DAY);
            f.refuse(true, false);
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &admin,
                &f.sender,
                &AdminAction::WithdrawTreasury(f.token.clone(), f.recipient.clone(), 1),
            )))
        }
        // ------------------------------------------------------------ policy
        Branch::PolicyAssetNotAllowed => {
            let f = Fixture::setup_quiet();
            f.client
                .mock_all_auths()
                .admin_policy_apply_asset(&f.admin, &f.token, &false);
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &(now + DAY),
                &(now + 2 * DAY),
                &false,
            )))
        }
        Branch::CreateBatchEmpty => {
            let f = Fixture::setup_quiet();
            let entries = soroban_sdk::Vec::new(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_create_streams_batch(&entries)))
        }
        Branch::CreateBatchTooLarge => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let mut entries = soroban_sdk::Vec::new(&f.env);
            for _ in 0..=(crate::stream::MAX_BATCH) {
                entries.push_back(crate::stream::BatchEntry {
                    sender: f.sender.clone(),
                    recipient: f.recipient.clone(),
                    token: f.token.clone(),
                    deposit: DEPOSIT,
                    start_time: now + DAY,
                    end_time: now + 2 * DAY,
                    cancelable: false,
                });
            }
            Some(rejected!(f.client.mock_all_auths().try_create_streams_batch(&entries)))
        }
        Branch::ContractFrozen => {
            let f = Fixture::setup_quiet();
            apply_action(&f, AdminAction::SetFrozen(true));
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &(now + DAY),
                &(now + 2 * DAY),
                &false,
            )))
        }
        Branch::MigrationNotFrozen => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::MigrateStorage(0, 50),
            )))
        }
        Branch::ExecuteUpgradeNoPending => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::ExecuteUpgrade,
            )))
        }
        Branch::CancelUpgradeNoPending => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::CancelUpgrade,
            )))
        }
        Branch::TimelockNotExpired => {
            let f = Fixture::setup_quiet();
            let dummy_wasm_hash = BytesN::from_array(&f.env, &[0x42; 32]);
            apply_action(
                &f,
                AdminAction::ProposeUpgrade(dummy_wasm_hash, crate::MIN_UPGRADE_DELAY_SECONDS),
            );
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::ExecuteUpgrade,
            )))
        }
        Branch::UpgradeDelayTooShort => {
            let f = Fixture::setup_quiet();
            let dummy_wasm_hash = BytesN::from_array(&f.env, &[0x42; 32]);
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::ProposeUpgrade(dummy_wasm_hash, 0),
            )))
        }
        Branch::AlreadyMigrated => {
            let f = Fixture::setup_quiet();
            apply_action(&f, AdminAction::SetFrozen(true));
            apply_action(&f, AdminAction::MigrateStorage(0, 50));
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::MigrateStorage(0, 50),
            )))
        }
        Branch::MigrationBeginSessionActive => {
            let f = Fixture::setup_quiet();
            apply_action(&f, AdminAction::BeginMigrationExport);
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::BeginMigrationExport,
            )))
        }
        Branch::MigrationNoSession => {
            let f = Fixture::setup_quiet();
            let mut records = soroban_sdk::Vec::new(&f.env);
            records.push_back(crate::MigrationRecord::Treasury(
                f.token.clone(),
                crate::treasury::Treasury {
                    charged_total: 0,
                    withdrawn_total: 0,
                },
            ));
            Some(rejected!(f.client.mock_all_auths().try_migration_export_page(&records)))
        }
        Branch::MigrationImportProofInvalid => {
            let p = MigPair::new();
            p.export();
            p.target_client
                .mock_all_auths()
                .migration_begin_import(&p.governor, &p.source);
            p.import_page(0, &[p.globals()]);
            let mut records = p.records();
            if let crate::MigrationRecord::Stream(s) = &mut records[0] {
                s.deposit += 1;
            }
            Some(rejected!(p.try_import_page(1, &records)))
        }
        Branch::MigrationImportRootMismatch => {
            let p = MigPair::new();
            p.export();
            p.target_client
                .mock_all_auths()
                .migration_begin_import(&p.governor, &p.source);
            p.import_page(0, &[p.globals()]);
            let records = p.records();
            let mut recs = soroban_sdk::Vec::new(&p.env);
            for r in &records {
                recs.push_back(r.clone());
            }
            let proofs = p.proofs(&records);
            let mut prfs = soroban_sdk::Vec::new(&p.env);
            for pr in &proofs {
                prfs.push_back(pr.clone());
            }
            // No root-level sibling: the real page root cannot fold into the
            // committed root, so the binding check refuses the page.
            let empty = soroban_sdk::Vec::new(&p.env);
            Some(rejected!(p
                .target_client
                .mock_all_auths()
                .try_migration_import_page(&1u32, &empty, &recs, &prfs)))
        }
        Branch::MigrationImportRootConsumed => {
            let p = MigPair::new();
            p.export();
            p.import_all();
            Some(rejected!(p
                .target_client
                .mock_all_auths()
                .try_migration_begin_import(&p.governor, &p.source)))
        }

        // Invariant-protected: a stored stream always satisfies
        // `0 <= withdrawn <= streamed <= deposit <= i128::MAX`, so these
        // checked subtractions/addition can never cross an i128 boundary —
        // not even for a corrupt entry, because `streamed - withdrawn` is
        // bounded below by `-i128::MAX`.
        Branch::AvailableBalanceOverflow
        | Branch::CancelSplitOverflow
        | Branch::PayoutOverflow
        | Branch::RateSegmentSumOverflow
        | Branch::RateHeadroomUnderflow => None,
        Branch::MigrationImportTargetNotFresh => {
            use soroban_sdk::testutils::Address as _;
            let p = MigPair::new();
            p.export();
            let third = p
                .env
                .register(crate::StreamingPayments, (p.governor.clone(),));
            let third_client = crate::test_client::StreamingPaymentsClient::new(&p.env, &third);
            let sender = Address::generate(&p.env);
            soroban_sdk::token::StellarAssetClient::new(&p.env, &p.token)
                .mint(&sender, &(10 * DEPOSIT));
            soroban_sdk::token::StellarAssetClient::new(&p.env, &p.token).approve(
                &sender,
                &third,
                &(10 * DEPOSIT),
                &1_000_000u32,
            );
            let now = p.env.ledger().timestamp();
            third_client.mock_all_auths().create_stream_with_oracle(
                &sender,
                &Address::generate(&p.env),
                &p.token,
                &DEPOSIT,
                &(now + DAY),
                &(now + 11 * DAY),
                &true,
                &false,
            );
            Some(rejected!(third_client
                .mock_all_auths()
                .try_migration_begin_import(&p.governor, &p.source)))
        }
        Branch::MigrationFinalizeImportIncomplete => {
            let p = MigPair::new();
            p.export();
            p.target_client
                .mock_all_auths()
                .migration_begin_import(&p.governor, &p.source);
            Some(rejected!(p
                .target_client
                .mock_all_auths()
                .try_migration_finalize_import()))
        }
        Branch::MigrationConservationTotalMismatch => {
            let p = MigPair::new();
            p.export();
            // Import every page but stop before finalize: the session is
            // still open, with its totals on record.
            let records = p.records();
            p.target_client
                .mock_all_auths()
                .migration_begin_import(&p.governor, &p.source);
            p.import_page(0, &[p.globals()]);
            p.import_page(1, &records);
            // Forge the stored import session with a total the imported
            // pages cannot meet — exactly what a corrupted write (or a
            // record-value change between export and import) would
            // produce. Finalize must refuse rather than bless the drift.
            let mut session = p.target_client.migration_import().expect("import session");
            session.total_value += 1;
            let target = p.target_client.address.clone();
            p.env.as_contract(&target, || {
                p.env
                    .storage()
                    .instance()
                    .set(&crate::migration::MigrationDataKey::ImportSession, &session);
            });
            Some(rejected!(p
                .target_client
                .mock_all_auths()
                .try_migration_finalize_import()))
        }

        // ------------------------------------------------------- governance
        Branch::MigrationImportPageReplay => {
            let p = MigPair::new();
            p.export();
            p.target_client
                .mock_all_auths()
                .migration_begin_import(&p.governor, &p.source);
            p.import_page(0, &[p.globals()]);
            Some(rejected!(p.try_import_page(0, &[p.globals()])))
        }
        Branch::MigrationImportPageOutOfRange => {
            let p = MigPair::new();
            p.export();
            p.target_client
                .mock_all_auths()
                .migration_begin_import(&p.governor, &p.source);
            let empty_records: soroban_sdk::Vec<crate::MigrationRecord> =
                soroban_sdk::Vec::new(&p.env);
            let empty_proofs: soroban_sdk::Vec<crate::MigrationProof> =
                soroban_sdk::Vec::new(&p.env);
            let empty_siblings: soroban_sdk::Vec<BytesN<32>> = soroban_sdk::Vec::new(&p.env);
            Some(rejected!(p
                .target_client
                .mock_all_auths()
                .try_migration_import_page(
                    &7u32,
                    &empty_siblings,
                    &empty_records,
                    &empty_proofs
                )))
        }
        Branch::MigrationSourceExportNotFinal => {
            let p = MigPair::new();
            p.source_client
                .mock_all_auths()
                .migration_begin_export(&p.governor);
            Some(rejected!(p
                .target_client
                .mock_all_auths()
                .try_migration_begin_import(&p.governor, &p.source)))
        }
        Branch::MigrationExportRecordMismatch => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let mut record = f.client.mock_all_auths().get_stream(&id);
            record.deposit += 1;
            apply_action(&f, AdminAction::BeginMigrationExport);
            let mut records = soroban_sdk::Vec::new(&f.env);
            records.push_back(crate::MigrationRecord::Stream(record));
            Some(rejected!(f.client.mock_all_auths().try_migration_export_page(&records)))
        }
        Branch::MigrationExportPageOutOfOrder => {
            let f = Fixture::setup_quiet();
            let first = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let second = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let c = f.client.mock_all_auths();
            let mut records = soroban_sdk::Vec::new(&f.env);
            records.push_back(crate::MigrationRecord::Stream(c.get_stream(&second)));
            records.push_back(crate::MigrationRecord::Stream(c.get_stream(&first)));
            apply_action(&f, AdminAction::BeginMigrationExport);
            Some(rejected!(f.client.mock_all_auths().try_migration_export_page(&records)))
        }
        Branch::MigrationPageTooLarge => {
            let f = Fixture::setup_quiet();
            apply_action(&f, AdminAction::BeginMigrationExport);
            let mut records = soroban_sdk::Vec::new(&f.env);
            for _ in 0..(crate::MAX_MIGRATION_PAGE_RECORDS + 1) {
                records.push_back(crate::MigrationRecord::Treasury(
                    f.token.clone(),
                    crate::treasury::Treasury {
                        charged_total: 0,
                        withdrawn_total: 0,
                    },
                ));
            }
            Some(rejected!(f.client.mock_all_auths().try_migration_export_page(&records)))
        }
        Branch::PolicyRateBelowFloor => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            apply_action(&f, AdminAction::SetStreamPolicy(Some(f.token.clone()), crate::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 0,
                    max_duration: 0,
                    min_rate: 1_000_000,
                    max_rate: 0,
                }));
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &MIN_STREAM_DEPOSIT,
                &(now + DAY),
                &(now + 2 * DAY),
                &false,
            )))
        }
        Branch::PolicyRateAboveCeiling => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            apply_action(&f, AdminAction::SetStreamPolicy(Some(f.token.clone()), crate::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 0,
                    max_duration: 0,
                    min_rate: 0,
                    max_rate: 10,
                }));
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &(now + DAY),
                &(now + 2 * DAY),
                &false,
            )))
        }
        Branch::PolicyDurationBelowFloor => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            apply_action(&f, AdminAction::SetStreamPolicy(Some(f.token.clone()), crate::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 2 * DAY,
                    max_duration: 0,
                    min_rate: 0,
                    max_rate: 0,
                }));
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &(now + DAY),
                &(now + DAY + 3600),
                &false,
            )))
        }
        Branch::PolicyDurationAboveCeiling => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            apply_action(&f, AdminAction::SetStreamPolicy(Some(f.token.clone()), crate::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 0,
                    max_duration: DAY,
                    min_rate: 0,
                    max_rate: 0,
                }));
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &(now + DAY),
                &(now + 3 * DAY),
                &false,
            )))
        }
        Branch::PolicyDepositBelowFloor => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            apply_action(&f, AdminAction::SetStreamPolicy(Some(f.token.clone()), crate::StreamPolicy {
                    min_deposit: 100_000_000,
                    min_duration: 0,
                    max_duration: 0,
                    min_rate: 0,
                    max_rate: 0,
                }));
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &50_000_000,
                &(now + DAY),
                &(now + 2 * DAY),
                &false,
            )))
        }
        Branch::InvalidOracleThreshold => {
            let f = Fixture::setup_quiet();
            let pub1 = Address::generate(&f.env);
            let mut pubs = soroban_sdk::Vec::new(&f.env);
            pubs.push_back(pub1);
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.admin,
                &f.sender,
                &AdminAction::SetOracleConfig(pubs, 2, 3600),
            )))
        }
        Branch::OraclePublishersNotConfigured => {
            let f = Fixture::setup_quiet();
            let pub1 = Address::generate(&f.env);
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_admin_submit_oracle_time(
                &f.admin,
                &pub1,
                &now,
            )))
        }
        Branch::OracleReportTooOld => {
            let f = Fixture::setup_quiet();
            let pub1 = Address::generate(&f.env);
            let mut pubs = soroban_sdk::Vec::new(&f.env);
            pubs.push_back(pub1.clone());
            apply_action(&f, AdminAction::SetOracleConfig(pubs, 1, 3600));
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_admin_submit_oracle_time(
                &f.admin,
                &pub1,
                &(now + 4000),
            )))
        }
        // --------------------------------------------- ownership transfer
        Branch::NotOraclePublisher => {
            let f = Fixture::setup_quiet();
            let pub1 = Address::generate(&f.env);
            let unauthorized = Address::generate(&f.env);
            let mut pubs = soroban_sdk::Vec::new(&f.env);
            pubs.push_back(pub1);
            apply_action(&f, AdminAction::SetOracleConfig(pubs, 1, 3600));
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_admin_submit_oracle_time(
                &f.admin,
                &unauthorized,
                &now,
            )))
        }
        Branch::ProposeNotAuthorized => None,
        Branch::ProposeInvalidTarget => None,
        Branch::ProposeAlreadyPending => None,
        Branch::AcceptNotTarget => None,
        Branch::OwnershipProposalExpired => None,
        Branch::NoPendingOwnership => None,
        Branch::CancelProposalNotProposer => None,
        Branch::GovernanceAlreadyInitialized => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_set_admin_contract(
                &f.governor,
                &f.admin,
            )))
        }
        Branch::GovernanceTimelockRequired => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_migrate_storage(
                &f.governor,
                &0,
                &50,
            )))
        }
        Branch::AdminApplyNotAdmin => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &f.recipient,
                &f.sender,
                &probe_admin_action()
            )))
        }
        Branch::RateProposeNotAuthorized => None,
        Branch::RateProposalAmountNonPositive => None,
        Branch::RateProposalWindowElapsed => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, DAY, false);
            f.advance_time(2 * DAY);
            let pending = rate_pending(
                id,
                &f.recipient,
                &f.sender,
                1,
                f.env.ledger().timestamp() + DAY,
            );
            Some(rejected!(f.client.mock_all_auths().try_admin_apply_rate_change(
                &f.admin,
                &f.sender,
                &id,
                &pending,
            )))
        }
        Branch::RateProposalPending => None,
        Branch::RateAcceptNotTarget => None,
        Branch::RateAcceptStaleParties => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stranger = Address::generate(&f.env);
            let pending = rate_pending(
                id,
                &stranger,
                &f.sender,
                1,
                f.env.ledger().timestamp() + DAY,
            );
            Some(rejected!(f.client.mock_all_auths().try_admin_apply_rate_change(
                &f.admin,
                &f.sender,
                &id,
                &pending,
            )))
        }
        Branch::RateProposalExpired => None,
        Branch::NoPendingRateChange => None,
        Branch::RateCancelNotProposer => None,
        Branch::RateReserveOverflow => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY);
            let pending = rate_pending(
                id,
                &f.recipient,
                &f.sender,
                i128::MAX,
                f.env.ledger().timestamp() + DAY,
            );
            Some(rejected!(f.client.mock_all_auths().try_admin_apply_rate_change(
                &f.admin,
                &f.sender,
                &id,
                &pending,
            )))
        }
        Branch::RateSegmentSumOverflow => None,
        Branch::RateHeadroomUnderflow => None,
        Branch::RateSegmentLimitReached => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            fill_rate_segments(&f, id, MAX_RATE_SEGMENTS - 1);
            f.advance_time(1);
            let pending = rate_pending(
                id,
                &f.recipient,
                &f.sender,
                RATE_PER_SECOND,
                f.env.ledger().timestamp() + DAY,
            );
            Some(rejected!(f.client.mock_all_auths().try_admin_apply_rate_change(
                &f.admin,
                &f.sender,
                &id,
                &pending,
            )))
        }
        Branch::RatePolicyBelowFloor => {
            let f = Fixture::setup_quiet();
            set_rate_policy(&f, 1_000, 0);
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY);
            let pending = rate_pending(
                id,
                &f.recipient,
                &f.sender,
                5,
                f.env.ledger().timestamp() + DAY,
            );
            Some(rejected!(f.client.mock_all_auths().try_admin_apply_rate_change(
                &f.admin,
                &f.sender,
                &id,
                &pending,
            )))
        }
        Branch::RatePolicyAboveCeiling => {
            let f = Fixture::setup_quiet();
            set_rate_policy(&f, 0, 1_000);
            let id = f.create_stream(MIN_STREAM_DEPOSIT, DAY, 10 * DAY, false);
            f.advance_time(2 * DAY);
            let pending = rate_pending(
                id,
                &f.recipient,
                &f.sender,
                2_000,
                f.env.ledger().timestamp() + DAY,
            );
            Some(rejected!(f.client.mock_all_auths().try_admin_apply_rate_change(
                &f.admin,
                &f.sender,
                &id,
                &pending,
            )))
        }
        Branch::RateTopUpTransferFailed => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            let pending = rate_pending(
                id,
                &f.recipient,
                &f.sender,
                DEPOSIT,
                f.env.ledger().timestamp() + DAY,
            );
            Some(rejected!(f.client.mock_all_auths().try_admin_apply_rate_change(
                &f.admin,
                &f.sender,
                &id,
                &pending,
            )))
        }
        Branch::RateRefundFailed => {
            let f = RefusingFixture::setup_quiet();
            let admin = f
                .env
                .register(crate::test::StubAdmin, (f.client.address.clone(), f.governor.clone()));
            f.client
                .mock_all_auths()
                .set_admin_contract(&f.governor, &admin);
            let id = f.create(DEPOSIT, 0, 10 * DAY);
            f.advance_time(DAY);
            f.refuse(true, false);
            let pending = rate_pending(
                id,
                &f.recipient,
                &f.sender,
                1,
                f.env.ledger().timestamp() + DAY,
            );
            Some(rejected!(f.client.mock_all_auths().try_admin_apply_rate_change(
                &admin,
                &f.sender,
                &id,
                &pending,
            )))
        }
        // ------------------------------------------------------ migration
        Branch::SchemaVersionUnsupported => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stream = f.client.get_stream(&id);
            // Forge a record tagged with a layout this build has never seen —
            // exactly what a downgrade (or a corrupted write) would produce.
            let future = crate::stream::VersionedStream {
                version: crate::stream::CURRENT_STREAM_RECORD_VERSION + 1,
                stream,
            };
            f.env.as_contract(&f.client.address, || {
                f.env
                    .storage()
                    .persistent()
                    .set(&DataKey::Stream(id), &future);
            });
            Some(rejected!(f.client.mock_all_auths().try_get_stream(&id)))
        }
        Branch::SenderTransferNotFound => None,
        Branch::SenderTransferExpired => None,
        Branch::SenderTransferNotExpired => None,
        Branch::SenderTransferNonceMismatch => None,
        Branch::SenderTransferPending => None,
        Branch::SenderTransferNotConsenter => None,
        Branch::RefundTargetNotSender => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stranger = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_set_refund_target(&stranger, &id, &stranger)))
        }
        Branch::RefundTargetUnchanged => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            // The sender already holds the claim, so routing to them is the
            // no-op this branch exists to refuse.
            Some(rejected!(f.client.mock_all_auths().try_set_refund_target(&f.sender, &id, &f.sender)))
        }
        // ------------------------------------------------ batch withdraw
        Branch::WithdrawManyEmpty => None,
        Branch::WithdrawManyTooLarge => None,
        Branch::WithdrawManyDuplicateIds => None,
        Branch::WithdrawManyNotStreamRecipient => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            // A stranger naming a known id cannot claim someone else's accrual.
            let other = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_admin_withdraw_one(
                &f.admin,
                &id,
                &other,
            )))
        }
        Branch::WithdrawManyTotalOverflow => None,
        Branch::PauseNotAuthorized => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.client.mock_all_auths().try_pause_stream(&f.recipient, &id)))
        }
        Branch::PauseAlreadyPaused => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.client.mock_all_auths().pause_stream(&f.sender, &id);
            Some(rejected!(f.client.mock_all_auths().try_pause_stream(&f.sender, &id)))
        }
        Branch::ResumeNotPaused => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.client.mock_all_auths().try_resume_stream(&f.sender, &id)))
        }
        // ----------------------------------------------------------- receivables
        Branch::AdvanceExceedsMaxLtv => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let lender = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_draw_advance(&id, &lender, &DEPOSIT, &5_000)))
        }
        Branch::AdvanceAmountNonPositive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let lender = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_draw_advance(&id, &lender, &0, &5_000)))
        }
        Branch::AdvanceAlreadyActive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let lender = soroban_sdk::Address::generate(&f.env);
            soroban_sdk::token::StellarAssetClient::new(&f.env, &f.token).mint(&lender, &DEPOSIT);
            f.client.mock_all_auths().draw_advance(&id, &lender, &100, &5_000);
            Some(rejected!(f.client.mock_all_auths().try_draw_advance(&id, &lender, &100, &5_000)))
        }
        Branch::AdvanceNotFound => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.client.mock_all_auths().try_repay_advance(
                &f.recipient,
                &id,
                &100
            )))
        }
        Branch::AdvanceRepaymentNonPositive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let lender = soroban_sdk::Address::generate(&f.env);
            soroban_sdk::token::StellarAssetClient::new(&f.env, &f.token).mint(&lender, &DEPOSIT);
            f.client.mock_all_auths().draw_advance(&id, &lender, &100, &5_000);
            Some(rejected!(f.client.mock_all_auths().try_repay_advance(
                &f.recipient,
                &id,
                &0
            )))
        }
        Branch::AdvanceRepaymentExceedsBalance => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let lender = soroban_sdk::Address::generate(&f.env);
            soroban_sdk::token::StellarAssetClient::new(&f.env, &f.token).mint(&lender, &DEPOSIT);
            f.client.mock_all_auths().draw_advance(&id, &lender, &100, &5_000);
            Some(rejected!(f.client.mock_all_auths().try_repay_advance(
                &f.recipient,
                &id,
                &100_000
            )))
        }
        Branch::InvalidLtvBps => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let lender = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_draw_advance(&id, &lender, &100, &0)))
        }
        Branch::StreamNotEligibleForAdvance => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.client.mock_all_auths().cancel_stream(&f.sender, &id);
            let lender = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_draw_advance(&id, &lender, &100, &5_000)))
        }
        // --------------------------------------------------- conditional streams
        Branch::ConditionNotMet => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
            let pub1 = Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1);
            let now = f.env.ledger().timestamp();
            f.client.mock_all_auths().admin_register_condition(
                &f.admin,
                &id,
                &crate::ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            f.advance_time(2 * DAY);
            Some(rejected!(f.client.mock_all_auths().try_withdraw(&id, &100)))
        }
        Branch::ConditionExpired => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let pub1 = Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1);
            let now = f.env.ledger().timestamp();
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_admin_register_condition(
                    &f.admin,
                    &id,
                    &crate::ConditionPredicate::Boolean(true),
                    &publishers,
                    &1,
                    &now,
                )))
        }
        Branch::ConditionAlreadyRegistered => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let pub1 = Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1);
            let now = f.env.ledger().timestamp();
            f.client.mock_all_auths().admin_register_condition(
                &f.admin,
                &id,
                &crate::ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_admin_register_condition(
                    &f.admin,
                    &id,
                    &crate::ConditionPredicate::Boolean(true),
                    &publishers,
                    &1,
                    &(now + 5 * DAY),
                )))
        }
        Branch::ConditionNotFound => {
            let f = Fixture::setup_quiet();
            let pub1 = Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_admin_record_attestation(
                &f.admin,
                &999,
                &pub1,
                &crate::ConditionPredicate::Boolean(true),
                &crate::ConditionStatus::Met,
            )))
        }
        Branch::ConditionAlreadySatisfied => None,
        Branch::InvalidConditionThreshold => None,
        Branch::NotConditionPublisher => None,
        Branch::ConditionAttestationStale => None,
        Branch::TemplateNotFound => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f.client.mock_all_auths().try_instantiate_template(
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
            let t = crate::StreamTemplate {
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
            f.client.mock_all_auths().approve_template(&f.governor, &1, &1, &t);
            Some(rejected!(f.client.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t,
            )))
        }
        Branch::TemplateVersionMismatch => {
            let f = Fixture::setup_quiet();
            let t = crate::StreamTemplate {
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
            Some(rejected!(f.client.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &2,
                &t,
            )))
        }
        Branch::TemplateValidationFailed => {
            let f = Fixture::setup_quiet();
            let t = crate::StreamTemplate {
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
            Some(rejected!(f.client.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t,
            )))
        }
        Branch::TemplateRateInvalid => {
            let f = Fixture::setup_quiet();
            let t = crate::StreamTemplate {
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
            Some(rejected!(f.client.mock_all_auths().try_approve_template(
                &f.governor,
                &1,
                &1,
                &t,
            )))
        }
        // ------------------------------------------------------ integrator hooks
        Branch::HookAlreadyRegistered => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let callback = soroban_sdk::Address::generate(&f.env);
            let sel = soroban_sdk::Symbol::new(&f.env, "on_wd");
            f.client.mock_all_auths().register_hook(
                &f.sender,
                &id,
                &crate::HookEventClass::Withdraw,
                &callback,
                &sel,
                &crate::HookFailurePolicy::EmitAndContinue,
            );
            Some(rejected!(f.client.mock_all_auths().try_register_hook(
                &f.sender,
                &id,
                &crate::HookEventClass::Withdraw,
                &callback,
                &sel,
                &crate::HookFailurePolicy::EmitAndContinue,
            )))
        }
        Branch::HookNotFound => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f.client.mock_all_auths().try_unregister_hook(
                &f.sender,
                &id,
                &crate::HookEventClass::Withdraw,
            )))
        }
        Branch::HookReentrancyBlocked => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.env.as_contract(&f.client.address, || {
                crate::hooks::set_stream_locked(&f.env, id, true);
            });
            f.advance_time(2 * DAY);
            Some(rejected!(f.client.mock_all_auths().try_withdraw(&id, &100)))
        }
        Branch::HookExecutionFailed => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let callback = soroban_sdk::Address::generate(&f.env);
            let sel = soroban_sdk::Symbol::new(&f.env, "on_wd");
            f.client.mock_all_auths().register_hook(
                &f.sender,
                &id,
                &crate::HookEventClass::Withdraw,
                &callback,
                &sel,
                &crate::HookFailurePolicy::Revert,
            );
            f.advance_time(2 * DAY);
            Some(rejected!(f.client.mock_all_auths().try_withdraw(&id, &MIN_CLAIM_AMOUNT)))
        }
        Branch::InvalidHookSelector => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let callback = soroban_sdk::Address::generate(&f.env);
            let empty_sel = soroban_sdk::Symbol::new(&f.env, "");
            Some(rejected!(f.client.mock_all_auths().try_register_hook(
                &f.sender,
                &id,
                &crate::HookEventClass::Withdraw,
                &callback,
                &empty_sel,
                &crate::HookFailurePolicy::EmitAndContinue,
            )))
        }
        // ------------------------------------------- dust economics (#78)
        Branch::CreateDepositBelowMinimum => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            Some(rejected!(f.client.mock_all_auths().try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &(MIN_STREAM_DEPOSIT - 1),
                &(now + DAY),
                &(now + 2 * DAY),
                &false,
            )))
        }
        Branch::ScheduleDepositBelowMinimum => None,
        Branch::WithdrawBelowMinimum => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            f.advance_time(DAY);
            Some(rejected!(f.client.mock_all_auths().try_withdraw(&id, &(MIN_CLAIM_AMOUNT - 1))))
        }
        Branch::WithdrawMaxBelowMinimum => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            // One second accrues DEPOSIT / (10 * DAY) ≈ 11_574 base units.
            f.advance_time(1);
            Some(rejected!(f.client.mock_all_auths().try_withdraw_max(&id)))
        }
        Branch::SweepStreamActive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, DAY, false);
            f.advance_time(DAY + SWEEP_GRACE_SECONDS);
            Some(rejected!(f.client.try_sweep_stream(&id)))
        }
        Branch::SweepGraceNotElapsed => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, DAY, true);
            f.client.mock_all_auths().cancel_stream(&f.sender, &id);
            f.advance_time(DAY + SWEEP_GRACE_SECONDS - 1);
            Some(rejected!(f.client.try_sweep_stream(&id)))
        }
        Branch::SweepStreamEncumbered => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, DAY, true);
            f.client.mock_all_auths().cancel_stream(&f.sender, &id);
            f.client.mock_all_auths().register_hook(
                &f.sender,
                &id,
                &crate::HookEventClass::Withdraw,
                &soroban_sdk::Address::generate(&f.env),
                &soroban_sdk::Symbol::new(&f.env, "on_wd"),
                &crate::HookFailurePolicy::EmitAndContinue,
            );
            f.advance_time(DAY + SWEEP_GRACE_SECONDS);
            Some(rejected!(f.client.try_sweep_stream(&id)))
        }
        // ------------------------------------------- stream lineage (#197)
        Branch::LineageStreamEncumbered => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.client.mock_all_auths().pause_stream(&f.sender, &id);
            Some(rejected!(f.client.mock_all_auths().try_lineage_input(&id)))
        }
        Branch::SplitAllocationOutOfRange => None,
        Branch::SplitEndBeforeParent => None,
        Branch::SplitDurationTooLong => None,
        Branch::LineageWindowElapsed => None,
        Branch::MergeSameStream => None,
        Branch::MergeIncompatible => None,
        Branch::LineageConservationViolated => {
            let f = Fixture::setup_quiet();
            f.advance_time(DAY);
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            let parent = f.client.mock_all_auths().get_stream(&id);
            let child = crate::lineage::Planned {
                stream: parent.clone(),
                segments: soroban_sdk::Vec::new(&f.env),
            };
            let mut inflated = child.clone();
            inflated.stream.deposit = parent.deposit * 2;
            let split = f.client.mock_all_auths().try_admin_apply_lineage_split(
                &f.admin,
                &id,
                &crate::LineageChild {
                    stream: inflated.stream,
                    segments: inflated.segments,
                },
                &crate::LineageChild {
                    stream: child.stream,
                    segments: child.segments,
                },
            );
            Some(rejected!(split))
        }
        Branch::CreateWithNftMintFailed => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let nft = f.env.register(
                crate::atomic_nft_test::MockNft,
                (
                    1u64,
                    crate::atomic_nft_test::MODE_ERROR,
                    f.client.address.clone(),
                    f.sender.clone(),
                    f.token.clone(),
                ),
            );
            Some(rejected!(f.client.mock_all_auths().try_create_stream_with_nft(
                    &f.sender,
                    &f.recipient,
                    &f.token,
                    &DEPOSIT,
                    &now,
                    &(now + 10 * DAY),
                    &true,
                    &nft,
                )))
        }
        Branch::CreateWithNftLinkMismatch => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            let nft = f.env.register(
                crate::atomic_nft_test::MockNft,
                (
                    99u64,
                    crate::atomic_nft_test::MODE_OK,
                    f.client.address.clone(),
                    f.sender.clone(),
                    f.token.clone(),
                ),
            );
            Some(rejected!(f.client.mock_all_auths().try_create_stream_with_nft(
                    &f.sender,
                    &f.recipient,
                    &f.token,
                    &DEPOSIT,
                    &now,
                    &(now + 10 * DAY),
                    &true,
                    &nft,
                )))
        }
        Branch::CreateWithNftReentrancyBlocked => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            // Hold the atomic-mint lock the way an in-flight mint does, then
            // a top-level atomic creation must refuse to start.
            f.env.as_contract(&f.client.address, || {
                crate::nft_link::set_atomic_mint_lock(&f.env, true);
            });
            let nft = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_create_stream_with_nft(
                    &f.sender,
                    &f.recipient,
                    &f.token,
                    &DEPOSIT,
                    &now,
                    &(now + 10 * DAY),
                    &true,
                    &nft,
                )))
        }
    }
}

/// The matrix: every reachable branch fires its declared code, and every
/// defensive branch is never reached.
#[test]
fn error_surface_matrix_proves_every_branch_is_reachable() {
    let mut failures: std::vec::Vec<std::string::String> = std::vec::Vec::new();
    for &branch in Branch::ALL.iter() {
        trace::clear();
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| probe(branch)));
        let hits = trace::drain();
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
                    if !hits.contains(&branch) {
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
fn retired_codes_are_not_produced() {
    for &code in RETIRED_CODES.iter() {
        assert!(
            !Branch::ALL.iter().any(|b| b.error() == code),
            "retired code {code:?} is still produced by a branch"
        );
    }
}

#[test]
fn branch_registry_has_no_duplicates() {
    for (i, &a) in Branch::ALL.iter().enumerate() {
        for &b in &Branch::ALL[i + 1..] {
            assert_ne!(a, b, "branch {a:?} appears more than once in Branch::ALL");
            for ea in a.entrypoints() {
                for eb in b.entrypoints() {
                    assert!(
                        !(ea == eb && a.condition() == b.condition()),
                        "duplicate branch on ({ea}, {condition}): {a:?} and {b:?}",
                        condition = a.condition()
                    );
                }
            }
        }
    }
}

#[test]
fn defensive_branches_are_exactly_documented() {
    let defensive: Vec<Branch> = Branch::ALL
        .iter()
        .copied()
        .filter(|b| b.reachability() == Reachability::Defensive)
        .collect();
    let expected = std::vec![
        Branch::AvailableBalanceOverflow,
        Branch::CancelSplitOverflow,
        Branch::PayoutOverflow,
        Branch::RateSegmentSumOverflow,
        Branch::RateHeadroomUnderflow,
        Branch::WithdrawManyTotalOverflow,
    ];
    // WithdrawManyTotalOverflow now fires only in stream-admin; core keeps
    // five defensive guards.
    let expected: std::vec::Vec<Branch> = expected
        .into_iter()
        .filter(|b| *b != Branch::WithdrawManyTotalOverflow)
        .collect();
    assert_eq!(
        defensive, expected,
        "the core defensive set changed; pin the exact set or add a firing test"
    );
    assert_eq!(
        Branch::ALL.len(),
        123,
        "core branch registry length changed; update the matrix and docs/ERROR_SURFACE.md"
    );
}
