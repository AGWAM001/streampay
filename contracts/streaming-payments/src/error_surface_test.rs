//! Error-surface firing matrix, core contract (issue #830).
//!
//! Restores the per-branch firing matrix deleted in the #441 split
//! (`error_surface_test.rs`, 3,047 lines pre-`50b10cfd`), split-aware:
//!
//! * Every **core-attributed** branch — a core-registry branch with at least
//!   one entrypoint the core contract owns, exactly the core rows of the
//!   generated `docs/ERROR_SURFACE.md` — is probed here through a real
//!   entrypoint (cross-contract through the wired stream-admin where the
//!   setup lives there), asserting the exact `StreamError` code and that
//!   this exact branch fired (the test-only branch trace).
//! * The remaining core-registry branches are admin-attributed mirrors:
//!   their entrypoints live on stream-admin, they fire there, and the
//!   stream-admin crate's matrix probes them. The partition test below
//!   proves every core-registry branch is accounted for on exactly one
//!   side, with the same error code on both.
//! * Defensive branches are pinned to the exact documented set and never
//!   probed; retired codes (2, 3, and the session-key codes) are proven
//!   unreachable from both registries; the merged core+admin matrix is
//!   proven free of duplicate `(entrypoint, condition)` rows, with a
//!   seeded-duplicate negative demo.
//!
//! The probe dispatch is exhaustive over `Branch`, so a new branch is a
//! compile error until it is classified and probed. The error catalog
//! (`docs/errors.md`, issue #81 scope) documents codes; it does not prove
//! firing — this matrix and its stream-admin counterpart do.

#![cfg(test)]

use std::vec::Vec;

use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, BytesN};

use crate::stream::DataKey;
use crate::surface::{trace, Branch, Reachability, RETIRED_CODES};
use crate::test::{Fixture, RefusingFixture};
use crate::{
    StreamError, MAX_DURATION_SECONDS, MIN_CLAIM_AMOUNT, MIN_STREAM_DEPOSIT, SWEEP_GRACE_SECONDS,
};
use stream_admin::surface::{Branch as AdminBranch, Reachability as AdminReachability};

const DAY: u64 = 24 * 60 * 60;
const DEPOSIT: i128 = 10_000_000_000;

/// Unwraps the contract's rejection into its `StreamError`.
macro_rules! rejected {
    ($call:expr) => {
        $call
            .expect_err("expected the contract to reject the call")
            .unwrap()
    };
}

/// Raises a dispute on `id` through the admin contract (disputes live
/// there since the split), funding the recipient's bond first.
fn raise_dispute(f: &Fixture, id: u64) {
    let bond = f.admin_client.required_dispute_bond(&id);
    f.fund_recipient(bond);
    f.admin_client.mock_all_auths().raise_dispute(&id);
}

/// A fixture with governance bootstrapped on the admin contract, for the
/// core branches only an executed proposal can reach (`migrate_storage`).
struct Governed {
    f: Fixture,
    a: Address,
    b: Address,
}

impl Governed {
    fn new() -> Self {
        let f = Fixture::setup_quiet();
        let a = Address::generate(&f.env);
        let b = Address::generate(&f.env);
        let mut set = soroban_sdk::Vec::new(&f.env);
        set.push_back(a.clone());
        set.push_back(b.clone());
        f.admin_client.mock_all_auths().governance_bootstrap(
            &f.governor,
            &set,
            &stream_admin::DEFAULT_VETO_WINDOW_SECONDS,
        );
        Governed { f, a, b }
    }

    /// Proposes, signs (two distinct keys), matures, and executes `action`,
    /// returning the rejection if execution was refused.
    fn execute(&self, action: stream_admin::GovernanceAction) -> Result<(), StreamError> {
        let id = self
            .f
            .admin_client
            .mock_all_auths()
            .governance_propose(&self.a, &action);
        self.f
            .admin_client
            .mock_all_auths()
            .governance_sign(&self.a, &id);
        self.f
            .admin_client
            .mock_all_auths()
            .governance_sign(&self.b, &id);
        self.f
            .advance_time(stream_admin::DEFAULT_VETO_WINDOW_SECONDS + 1);
        match self
            .f
            .admin_client
            .mock_all_auths()
            .try_governance_execute(&self.f.governor, &id)
        {
            Ok(Ok(())) => Ok(()),
            Err(Ok(e)) => Err(e),
            other => panic!("governance_execute host failure: {other:?}"),
        }
    }
}

// ------------------------------------------------------- migration probes --
//
// Two unwired core instances (source/target): the direct governor path
// for migration begins. The governed path through stream-admin is proven
// by the migration suite in the admin crate (issue #832).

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
        let env = soroban_sdk::Env::default();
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
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_withdraw(&id, &(DEPOSIT / 10 + 1))))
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
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_cancel_stream(&f.recipient, &id)))
        }
        Branch::CancelStreamNotAuthorized => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
            let stranger = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_cancel_stream(&stranger, &id)))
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
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_top_up(&id, &i128::MAX)))
        }
        // ------------------------------------------------------------ disputes
        Branch::CancelDuringDispute => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
            raise_dispute(&f, id);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_cancel_stream(&f.sender, &id)))
        }
        Branch::TopUpDuringDispute => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            raise_dispute(&f, id);
            Some(rejected!(f.client.mock_all_auths().try_top_up(&id, &1)))
        }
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
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            // Corrupt the stored deposit past the capacity invariant creation
            // enforces, then read accrual through a real entrypoint.
            let mut s = f.client.get_stream(&id);
            s.deposit = i128::MAX;
            f.env.as_contract(&f.client.address, || {
                crate::stream::put_stream(&f.env, &s);
            });
            f.advance_time(3);
            Some(rejected!(f.client.try_available(&id)))
        }
        Branch::AvailableBalanceOverflow => None,
        Branch::CancelSplitOverflow => None,
        Branch::PayoutOverflow => None,
        Branch::GovernorNotAllowed => {
            let f = Fixture::setup_quiet();
            let stranger = Address::generate(&f.env);
            // migrate_storage checks the governor before the direct-call gate.
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_migrate_storage(&stranger, &0, &50)))
        }
        Branch::IntentNotFound => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_admin_consume_legacy_intent(&f.admin, &999)))
        }
        Branch::IntentNotPending => {
            let f = Fixture::setup_quiet();
            // Seed a terminal legacy intent in core storage, as a pre-split
            // instance would hold it; consuming it must refuse.
            let now = f.env.ledger().timestamp();
            let intent = streampay_types::ScheduledIntent {
                id: 7,
                sender: f.sender.clone(),
                recipient: f.recipient.clone(),
                token: f.token.clone(),
                deposit: DEPOSIT,
                start_time: now + DAY,
                end_time: now + 2 * DAY,
                cancelable: false,
                interval: 0,
                occurrences_total: 1,
                occurrences_remaining: 0,
                fee_budget: 0,
                execute_after: now,
                expires_at: now + DAY,
                params_hash: BytesN::from_array(&f.env, &[0u8; 32]),
                status: streampay_types::IntentStatus::Executed,
            };
            f.env.as_contract(&f.client.address, || {
                f.env
                    .storage()
                    .persistent()
                    .set(&crate::stream::DataKey::Intent(7), &intent);
            });
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_admin_consume_legacy_intent(&f.admin, &7)))
        }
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
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_top_up(&id, &DEPOSIT)))
        }
        Branch::RecipientPayoutFailed => {
            let f = RefusingFixture::setup_quiet();
            let id = f.create(DEPOSIT, 0, 10 * DAY);
            f.advance_time(DAY); // 1 of 10 days accrued
            f.refuse(true, false); // asset stops paying out
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_withdraw(&id, &(DEPOSIT / 10))))
        }
        Branch::SenderRefundFailed => {
            let f = RefusingFixture::setup_quiet();
            // Not started: recipient_amount is 0, so only the refund leg runs.
            let id = f.create(DEPOSIT, DAY, 10 * DAY);
            f.refuse(true, false);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_cancel_stream(&f.sender, &id)))
        }
        Branch::PolicyAssetNotAllowed => {
            let f = Fixture::setup_quiet();
            let admin = soroban_sdk::Address::generate(&f.env);
            f.admin_client
                .mock_all_auths()
                .policy_init(&f.governor, &admin);
            f.admin_client
                .mock_all_auths()
                .policy_set_timelock_delay(&0);
            f.admin_client
                .mock_all_auths()
                .policy_propose_asset(&f.token, &false);
            f.admin_client
                .mock_all_auths()
                .policy_execute_asset(&f.token);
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
        Branch::ContractFrozen => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            f.admin_client
                .mock_all_auths()
                .set_frozen(&f.governor, &true);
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
            // Via an executed governance proposal: the direct entrypoint is
            // closed once the admin is wired (GovernanceTimelockRequired).
            let g = Governed::new();
            Some(
                g.execute(stream_admin::GovernanceAction::MigrateStorage(0, 50))
                    .expect_err("governed execute must reject"),
            )
        }
        Branch::AlreadyMigrated => {
            let g = Governed::new();
            g.f.admin_client
                .mock_all_auths()
                .set_frozen(&g.f.governor, &true);
            g.execute(stream_admin::GovernanceAction::MigrateStorage(0, 50))
                .expect("first storage migration succeeds");
            Some(
                g.execute(stream_admin::GovernanceAction::MigrateStorage(0, 50))
                    .expect_err("governed execute must reject"),
            )
        }
        Branch::MigrationBeginSessionActive => {
            let p = MigPair::new();
            p.source_client
                .mock_all_auths()
                .migration_begin_export(&p.governor);
            Some(rejected!(p
                .source_client
                .mock_all_auths()
                .try_migration_begin_export(&p.governor)))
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
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_migration_export_page(&records)))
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
            let p = MigPair::new();
            let mut records = p.records();
            if let crate::MigrationRecord::Stream(s) = &mut records[0] {
                s.deposit += 1;
            }
            p.source_client
                .mock_all_auths()
                .migration_begin_export(&p.governor);
            let mut page = soroban_sdk::Vec::new(&p.env);
            page.push_back(records[0].clone());
            Some(rejected!(p
                .source_client
                .mock_all_auths()
                .try_migration_export_page(&page)))
        }
        Branch::MigrationExportPageOutOfOrder => {
            let p = MigPair::new();
            let records = p.records();
            p.source_client
                .mock_all_auths()
                .migration_begin_export(&p.governor);
            let mut page = soroban_sdk::Vec::new(&p.env);
            page.push_back(records[1].clone());
            page.push_back(records[0].clone());
            Some(rejected!(p
                .source_client
                .mock_all_auths()
                .try_migration_export_page(&page)))
        }
        Branch::MigrationPageTooLarge => {
            let p = MigPair::new();
            p.source_client
                .mock_all_auths()
                .migration_begin_export(&p.governor);
            let mut page = soroban_sdk::Vec::new(&p.env);
            for _ in 0..(crate::MAX_MIGRATION_PAGE_RECORDS + 1) {
                page.push_back(crate::MigrationRecord::Treasury(
                    p.token.clone(),
                    crate::treasury::Treasury {
                        charged_total: 0,
                        withdrawn_total: 0,
                    },
                ));
            }
            Some(rejected!(p
                .source_client
                .mock_all_auths()
                .try_migration_export_page(&page)))
        }
        Branch::PolicyRateBelowFloor => {
            let f = Fixture::setup_quiet();
            let now = f.env.ledger().timestamp();
            f.admin_client.mock_all_auths().set_stream_policy(
                &f.governor,
                &Some(f.token.clone()),
                &crate::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 0,
                    max_duration: 0,
                    min_rate: 1_000_000,
                    max_rate: 0,
                },
            );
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
            f.admin_client.mock_all_auths().set_stream_policy(
                &f.governor,
                &Some(f.token.clone()),
                &crate::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 0,
                    max_duration: 0,
                    min_rate: 0,
                    max_rate: 10,
                },
            );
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
            f.admin_client.mock_all_auths().set_stream_policy(
                &f.governor,
                &Some(f.token.clone()),
                &crate::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 2 * DAY,
                    max_duration: 0,
                    min_rate: 0,
                    max_rate: 0,
                },
            );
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
            f.admin_client.mock_all_auths().set_stream_policy(
                &f.governor,
                &Some(f.token.clone()),
                &crate::StreamPolicy {
                    min_deposit: 0,
                    min_duration: 0,
                    max_duration: DAY,
                    min_rate: 0,
                    max_rate: 0,
                },
            );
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
            f.admin_client.mock_all_auths().set_stream_policy(
                &f.governor,
                &Some(f.token.clone()),
                &crate::StreamPolicy {
                    min_deposit: 100_000_000,
                    min_duration: 0,
                    max_duration: 0,
                    min_rate: 0,
                    max_rate: 0,
                },
            );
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
        Branch::GovernanceAlreadyInitialized => {
            let f = Fixture::setup_quiet();
            // The fixture already wired the admin; wiring is one-shot.
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_set_admin_contract(&f.governor, &f.admin)))
        }
        Branch::GovernanceTimelockRequired => {
            let f = Fixture::setup_quiet();
            // Admin wired: the direct migration entrypoint is closed.
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_migration_begin_export(&f.governor)))
        }
        Branch::AdminApplyNotAdmin => {
            let f = Fixture::setup_quiet();
            let stranger = Address::generate(&f.env);
            Some(rejected!(f.client.mock_all_auths().try_admin_apply(
                &stranger,
                &stranger,
                &streampay_types::AdminAction::SetFeeBps(1),
            )))
        }
        Branch::RateSegmentSumOverflow => None,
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
        Branch::RefundTargetNotSender => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let stranger = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_set_refund_target(&stranger, &id, &stranger)))
        }
        Branch::RefundTargetUnchanged => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            // The sender already holds the claim, so routing to them is the
            // no-op this branch exists to refuse.
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_set_refund_target(&f.sender, &id, &f.sender)))
        }
        // ------------------------------------------------ batch withdraw
        Branch::PauseNotAuthorized => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_pause_stream(&f.recipient, &id)))
        }
        Branch::PauseAlreadyPaused => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.client.mock_all_auths().pause_stream(&f.sender, &id);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_pause_stream(&f.sender, &id)))
        }
        Branch::ResumeNotPaused => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_resume_stream(&f.sender, &id)))
        }
        // ----------------------------------------------------------- receivables
        Branch::AdvanceExceedsMaxLtv => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let lender = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_draw_advance(&id, &lender, &DEPOSIT, &5_000)))
        }
        Branch::AdvanceAmountNonPositive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let lender = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_draw_advance(&id, &lender, &0, &5_000)))
        }
        Branch::AdvanceAlreadyActive => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let lender = soroban_sdk::Address::generate(&f.env);
            soroban_sdk::token::StellarAssetClient::new(&f.env, &f.token).mint(&lender, &DEPOSIT);
            f.client
                .mock_all_auths()
                .draw_advance(&id, &lender, &100, &5_000);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_draw_advance(&id, &lender, &100, &5_000)))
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
            f.client
                .mock_all_auths()
                .draw_advance(&id, &lender, &100, &5_000);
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
            f.client
                .mock_all_auths()
                .draw_advance(&id, &lender, &100, &5_000);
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
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_draw_advance(&id, &lender, &100, &0)))
        }
        Branch::StreamNotEligibleForAdvance => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.client.mock_all_auths().cancel_stream(&f.sender, &id);
            let lender = soroban_sdk::Address::generate(&f.env);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_draw_advance(&id, &lender, &100, &5_000)))
        }
        // --------------------------------------------------- conditional streams
        Branch::ConditionNotMet => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let pub1 = soroban_sdk::Address::generate(&f.env);
            let mut publishers = soroban_sdk::Vec::new(&f.env);
            publishers.push_back(pub1);
            let now = f.env.ledger().timestamp();
            f.admin_client.mock_all_auths().register_condition(
                &f.sender,
                &id,
                &crate::ConditionPredicate::Boolean(true),
                &publishers,
                &1,
                &(now + 5 * DAY),
            );
            f.advance_time(2 * DAY);
            Some(rejected!(f.client.mock_all_auths().try_withdraw(&id, &100)))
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
            f.admin_client.mock_all_auths().register_hook(
                &f.sender,
                &id,
                &crate::HookEventClass::Withdraw,
                &callback,
                &sel,
                &crate::HookFailurePolicy::Revert,
            );
            f.advance_time(2 * DAY);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_withdraw(&id, &MIN_CLAIM_AMOUNT)))
        }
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
        Branch::WithdrawBelowMinimum => {
            let f = Fixture::setup_quiet();
            let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
            f.advance_time(DAY);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_withdraw(&id, &(MIN_CLAIM_AMOUNT - 1))))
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
            f.admin_client.mock_all_auths().register_hook(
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
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_create_stream_with_nft(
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
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_create_stream_with_nft(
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
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_create_stream_with_nft(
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
        Branch::SwapNotFound => {
            let f = Fixture::setup_quiet();
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_accept_swap(&f.sender, &999)))
        }
        Branch::SwapAlreadyActive => {
            let f = Fixture::setup_quiet();
            let a = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let b = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            f.client.mock_all_auths().propose_swap(&f.sender, &a, &b);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_propose_swap(&f.sender, &a, &b)))
        }
        Branch::SwapIncompatibleStreams => {
            let f = Fixture::setup_quiet();
            let a = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let _b = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_propose_swap(&f.sender, &a, &a)))
        }
        Branch::SwapNotProposed => {
            let f = Fixture::setup_quiet();
            let a = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let b = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let swap = f.client.mock_all_auths().propose_swap(&f.sender, &a, &b);
            f.client
                .mock_all_auths()
                .cancel_swap_proposal(&f.sender, &swap);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_accept_swap(&f.sender, &swap)))
        }
        Branch::SwapProposalExpired => {
            let f = Fixture::setup_quiet();
            let a = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let b = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let swap = f.client.mock_all_auths().propose_swap(&f.sender, &a, &b);
            f.advance_time(streampay_types::SWAP_PROPOSAL_TTL_SECONDS);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_accept_swap(&f.sender, &swap)))
        }
        Branch::SwapNotCounterparty => {
            let f = Fixture::setup_quiet();
            let a = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let b = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let swap = f.client.mock_all_auths().propose_swap(&f.sender, &a, &b);
            let stranger = Address::generate(&f.env);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_accept_swap(&stranger, &swap)))
        }
        Branch::SwapAlreadyUnwound => {
            let f = Fixture::setup_quiet();
            let a = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let b = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let swap = f.client.mock_all_auths().propose_swap(&f.sender, &a, &b);
            f.client
                .mock_all_auths()
                .cancel_swap_proposal(&f.sender, &swap);
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_unwind_swap(&f.sender, &swap)))
        }
        Branch::SwapInvariantViolation => {
            let f = Fixture::setup_quiet();
            let a = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            let b = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
            // Corrupt leg A's withdrawn past its deposit: the pair
            // conservation check must refuse to link the streams.
            let mut s = f.client.get_stream(&a);
            s.withdrawn = s.deposit + 1;
            f.env.as_contract(&f.client.address, || {
                crate::stream::put_stream(&f.env, &s);
            });
            Some(rejected!(f
                .client
                .mock_all_auths()
                .try_propose_swap(&f.sender, &a, &b)))
        }
        // Admin-attributed mirrors: these core-registry branches are
        // fired by admin entrypoints and probed in the stream-admin
        // crate matrix (see the partition test below).
        Branch::RaiseDisputeAlreadyActive
        | Branch::DisputeNotOpen
        | Branch::ExpireDisputeTooEarly
        | Branch::ResolveCallerNotSender
        | Branch::SetFeeRateTooHigh
        | Branch::AcceptGovernorNoPending
        | Branch::AcceptGovernorNotNominee
        | Branch::WithdrawTreasuryAmountNonPositive
        | Branch::WithdrawTreasuryExceedsBalance
        | Branch::RegisterLimitNonPositive
        | Branch::SponsoredWithdrawAmountNonPositive
        | Branch::SponsoredWithdrawAmountExceedsAvailable
        | Branch::SponsorNotFound
        | Branch::SponsorInactive
        | Branch::BeneficiaryNotEnrolled
        | Branch::ClaimExpired
        | Branch::ClaimNonceReplay
        | Branch::SponsorBudgetPeriodExceeded
        | Branch::SponsorBudgetBeneficiaryExceeded
        | Branch::IntentNotYetExecutable
        | Branch::IntentExpired
        | Branch::IntentNotCancellable
        | Branch::ScheduleInvalidParameters
        | Branch::IntentParamsMismatch
        | Branch::IntentNotExpired
        | Branch::TreasuryPayoutFailed
        | Branch::CreateBatchEmpty
        | Branch::CreateBatchTooLarge
        | Branch::ExecuteUpgradeNoPending
        | Branch::CancelUpgradeNoPending
        | Branch::TimelockNotExpired
        | Branch::UpgradeDelayTooShort
        | Branch::InvalidOracleThreshold
        | Branch::OraclePublishersNotConfigured
        | Branch::OracleReportTooOld
        | Branch::NotOraclePublisher
        | Branch::ProposeNotAuthorized
        | Branch::ProposeInvalidTarget
        | Branch::ProposeAlreadyPending
        | Branch::AcceptNotTarget
        | Branch::OwnershipProposalExpired
        | Branch::NoPendingOwnership
        | Branch::CancelProposalNotProposer
        | Branch::RateProposeNotAuthorized
        | Branch::RateProposalAmountNonPositive
        | Branch::RateProposalWindowElapsed
        | Branch::RateProposalPending
        | Branch::RateAcceptNotTarget
        | Branch::RateAcceptStaleParties
        | Branch::RateProposalExpired
        | Branch::NoPendingRateChange
        | Branch::RateCancelNotProposer
        | Branch::RateReserveOverflow
        | Branch::RateHeadroomUnderflow
        | Branch::RateSegmentLimitReached
        | Branch::RatePolicyBelowFloor
        | Branch::RatePolicyAboveCeiling
        | Branch::RateTopUpTransferFailed
        | Branch::RateRefundFailed
        | Branch::SenderTransferNotFound
        | Branch::SenderTransferExpired
        | Branch::SenderTransferNotExpired
        | Branch::SenderTransferNonceMismatch
        | Branch::SenderTransferPending
        | Branch::SenderTransferNotConsenter
        | Branch::WithdrawManyEmpty
        | Branch::WithdrawManyTooLarge
        | Branch::WithdrawManyDuplicateIds
        | Branch::WithdrawManyNotStreamRecipient
        | Branch::WithdrawManyTotalOverflow
        | Branch::ConditionExpired
        | Branch::ConditionAlreadyRegistered
        | Branch::ConditionNotFound
        | Branch::ConditionAlreadySatisfied
        | Branch::InvalidConditionThreshold
        | Branch::NotConditionPublisher
        | Branch::ConditionAttestationStale
        | Branch::TemplateNotFound
        | Branch::TemplateAlreadyApproved
        | Branch::TemplateVersionMismatch
        | Branch::TemplateValidationFailed
        | Branch::TemplateRateInvalid
        | Branch::HookAlreadyRegistered
        | Branch::HookNotFound
        | Branch::InvalidHookSelector
        | Branch::ScheduleDepositBelowMinimum
        | Branch::LineageStreamEncumbered
        | Branch::SplitAllocationOutOfRange
        | Branch::SplitEndBeforeParent
        | Branch::SplitDurationTooLong
        | Branch::LineageWindowElapsed
        | Branch::MergeSameStream
        | Branch::MergeIncompatible
        | Branch::LineageConservationViolated => None,
    }
}

/// Core-attributed branches: the core rows of `docs/ERROR_SURFACE.md`.
const CORE_ATTRIBUTED: [Branch; 88] = [
    Branch::CreateDepositNonPositive,
    Branch::CreateStartTimeInPast,
    Branch::CreateInvalidTimeRange,
    Branch::CreateDurationTooLong,
    Branch::WithdrawAmountNonPositive,
    Branch::WithdrawAmountExceedsAvailable,
    Branch::WithdrawMaxNothingToWithdraw,
    Branch::CancelStreamNotCancellable,
    Branch::CancelStreamNotAuthorized,
    Branch::TopUpAmountNonPositive,
    Branch::TopUpDepositOverflow,
    Branch::CancelDuringDispute,
    Branch::TopUpDuringDispute,
    Branch::StreamNotFound,
    Branch::StreamNotActive,
    Branch::CapacityOverflow,
    Branch::RateProductOverflow,
    Branch::AvailableBalanceOverflow,
    Branch::CancelSplitOverflow,
    Branch::PayoutOverflow,
    Branch::GovernorNotAllowed,
    Branch::IntentNotFound,
    Branch::IntentNotPending,
    Branch::CreateDepositTransferFailed,
    Branch::TopUpTransferFailed,
    Branch::RecipientPayoutFailed,
    Branch::SenderRefundFailed,
    Branch::PolicyAssetNotAllowed,
    Branch::ContractFrozen,
    Branch::MigrationNotFrozen,
    Branch::AlreadyMigrated,
    Branch::MigrationBeginSessionActive,
    Branch::MigrationNoSession,
    Branch::MigrationImportProofInvalid,
    Branch::MigrationImportRootMismatch,
    Branch::MigrationImportRootConsumed,
    Branch::MigrationImportTargetNotFresh,
    Branch::MigrationFinalizeImportIncomplete,
    Branch::MigrationConservationTotalMismatch,
    Branch::MigrationImportPageReplay,
    Branch::MigrationImportPageOutOfRange,
    Branch::MigrationSourceExportNotFinal,
    Branch::MigrationExportRecordMismatch,
    Branch::MigrationExportPageOutOfOrder,
    Branch::MigrationPageTooLarge,
    Branch::PolicyRateBelowFloor,
    Branch::PolicyRateAboveCeiling,
    Branch::PolicyDurationBelowFloor,
    Branch::PolicyDurationAboveCeiling,
    Branch::PolicyDepositBelowFloor,
    Branch::GovernanceAlreadyInitialized,
    Branch::GovernanceTimelockRequired,
    Branch::AdminApplyNotAdmin,
    Branch::RateSegmentSumOverflow,
    Branch::SchemaVersionUnsupported,
    Branch::RefundTargetNotSender,
    Branch::RefundTargetUnchanged,
    Branch::PauseNotAuthorized,
    Branch::PauseAlreadyPaused,
    Branch::ResumeNotPaused,
    Branch::AdvanceExceedsMaxLtv,
    Branch::AdvanceAmountNonPositive,
    Branch::AdvanceAlreadyActive,
    Branch::AdvanceNotFound,
    Branch::AdvanceRepaymentNonPositive,
    Branch::AdvanceRepaymentExceedsBalance,
    Branch::InvalidLtvBps,
    Branch::StreamNotEligibleForAdvance,
    Branch::ConditionNotMet,
    Branch::HookReentrancyBlocked,
    Branch::HookExecutionFailed,
    Branch::CreateDepositBelowMinimum,
    Branch::WithdrawBelowMinimum,
    Branch::WithdrawMaxBelowMinimum,
    Branch::SweepStreamActive,
    Branch::SweepGraceNotElapsed,
    Branch::SweepStreamEncumbered,
    Branch::CreateWithNftMintFailed,
    Branch::CreateWithNftLinkMismatch,
    Branch::CreateWithNftReentrancyBlocked,
    Branch::SwapNotFound,
    Branch::SwapAlreadyActive,
    Branch::SwapIncompatibleStreams,
    Branch::SwapNotProposed,
    Branch::SwapProposalExpired,
    Branch::SwapNotCounterparty,
    Branch::SwapAlreadyUnwound,
    Branch::SwapInvariantViolation,
];

/// The matrix: every reachable core-attributed branch fires its declared
/// code through a real entrypoint, and every defensive one never fires.
#[test]
fn error_surface_matrix_proves_every_core_branch_is_reachable() {
    for &branch in CORE_ATTRIBUTED.iter() {
        trace::clear();
        stream_admin::surface::trace::clear();
        let got = probe(branch);
        let hits = trace::drain();
        let _admin_hits = stream_admin::surface::trace::drain();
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
                    hits.contains(&branch),
                    "branch {branch:?} was classified reachable but never fired (core trace: {hits:?})"
                );
            }
            Reachability::Defensive => {
                assert!(
                    got.is_none() && hits.is_empty(),
                    "defensive branch {branch:?} unexpectedly fired"
                );
            }
        }
    }
}

fn branch_name_core(branch: Branch) -> &'static str {
    // Debug names are the variant names; leak is test-only and bounded
    // by the registry size. Simpler: match through a static table would
    // duplicate the registry, so format once per call in tests only.
    std::boxed::Box::leak(std::format!("{branch:?}").into_boxed_str())
}

fn branch_name_admin(branch: AdminBranch) -> &'static str {
    std::boxed::Box::leak(std::format!("{branch:?}").into_boxed_str())
}

#[test]
fn defensive_branches_are_exactly_documented() {
    let core_defensive: Vec<Branch> = Branch::ALL
        .iter()
        .copied()
        .filter(|b| b.reachability() == Reachability::Defensive)
        .collect();
    assert_eq!(
        core_defensive,
        std::vec![
            Branch::AvailableBalanceOverflow,
            Branch::CancelSplitOverflow,
            Branch::PayoutOverflow,
            Branch::RateSegmentSumOverflow,
            Branch::RateHeadroomUnderflow,
            Branch::WithdrawManyTotalOverflow,
            Branch::LineageConservationViolated,
        ],
        "core defensive set changed; update the matrix and docs/ERROR_SURFACE.md"
    );
    let admin_defensive: Vec<AdminBranch> = AdminBranch::ALL
        .iter()
        .copied()
        .filter(|b| b.reachability() == AdminReachability::Defensive)
        .collect();
    assert_eq!(admin_defensive.len(), 6, "admin defensive set changed");
}

/// One merged-matrix row: `(entrypoint, condition, branch, contract)`.
type MatrixRow = (&'static str, &'static str, &'static str, &'static str);

/// The merged core+admin matrix exactly as `docs/ERROR_SURFACE.md`
/// attributes it: core branches filtered to core-owned entrypoints, plus
/// every admin branch.
fn merged_matrix_rows() -> Vec<MatrixRow> {
    let mut admin_eps: Vec<&'static str> = Vec::new();
    for branch in AdminBranch::ALL.iter() {
        for ep in branch.entrypoints() {
            if !admin_eps.contains(ep) {
                admin_eps.push(ep);
            }
        }
    }
    let mut rows = Vec::new();
    for branch in Branch::ALL.iter() {
        for ep in branch.entrypoints() {
            if !admin_eps.contains(ep) {
                rows.push((*ep, branch.condition(), branch_name_core(*branch), "core"));
            }
        }
    }
    for branch in AdminBranch::ALL.iter() {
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
            !Branch::ALL.iter().any(|b| b.error() == code),
            "retired code {code:?} is produced by a core branch"
        );
        assert!(
            !AdminBranch::ALL.iter().any(|b| b.error() == code),
            "retired code {code:?} is produced by an admin branch"
        );
    }
}

#[test]
fn every_error_code_is_produced_or_retired() {
    for &code in StreamError::ALL.iter() {
        let produced = Branch::ALL
            .iter()
            .any(|b| b.error() == code && b.reachability() == Reachability::Reachable)
            || AdminBranch::ALL
                .iter()
                .any(|b| b.error() == code && b.reachability() == AdminReachability::Reachable);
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
    assert_eq!(Branch::ALL.len(), 182);
    assert_eq!(AdminBranch::ALL.len(), 136);
    for (i, a) in Branch::ALL.iter().enumerate() {
        assert!(
            !Branch::ALL[i + 1..].contains(a),
            "core branch {a:?} duplicated"
        );
    }
    for (i, a) in AdminBranch::ALL.iter().enumerate() {
        assert!(
            !AdminBranch::ALL[i + 1..].contains(a),
            "admin branch {a:?} duplicated"
        );
    }
    // Partition: every core-registry branch is either core-attributed
    // (probed in the core crate) or an admin-attributed mirror whose
    // same-named admin branch returns the same code (probed in the
    // admin crate). No branch is accounted for twice or not at all.
    let mut admin_eps: Vec<&'static str> = Vec::new();
    for branch in AdminBranch::ALL.iter() {
        for ep in branch.entrypoints() {
            if !admin_eps.contains(ep) {
                admin_eps.push(ep);
            }
        }
    }
    let mut core_attributed = 0usize;
    for branch in Branch::ALL.iter() {
        if branch
            .entrypoints()
            .iter()
            .any(|ep| !admin_eps.contains(ep))
        {
            core_attributed += 1;
        } else {
            let name = branch_name_core(*branch);
            let mirror = AdminBranch::ALL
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

/// Compile-time guard: adding a `StreamError` variant breaks this
/// exhaustive match, forcing the author to acknowledge it in the matrix.
#[test]
fn stream_error_variant_list_is_exhaustive() {
    fn listed(e: StreamError) -> bool {
        match e {
            StreamError::StreamNotFound => StreamError::ALL.contains(&e),
            StreamError::NotStreamSender => StreamError::ALL.contains(&e),
            StreamError::NotStreamRecipient => StreamError::ALL.contains(&e),
            StreamError::StreamNotCancellable => StreamError::ALL.contains(&e),
            StreamError::StreamNotActive => StreamError::ALL.contains(&e),
            StreamError::StartTimeInPast => StreamError::ALL.contains(&e),
            StreamError::InvalidTimeRange => StreamError::ALL.contains(&e),
            StreamError::DurationTooLong => StreamError::ALL.contains(&e),
            StreamError::ZeroAmount => StreamError::ALL.contains(&e),
            StreamError::AmountExceedsAvailable => StreamError::ALL.contains(&e),
            StreamError::MathOverflow => StreamError::ALL.contains(&e),
            StreamError::NotAuthorized => StreamError::ALL.contains(&e),
            StreamError::NothingToWithdraw => StreamError::ALL.contains(&e),
            StreamError::FeeRateTooHigh => StreamError::ALL.contains(&e),
            StreamError::NotGovernor => StreamError::ALL.contains(&e),
            StreamError::NoPendingGovernor => StreamError::ALL.contains(&e),
            StreamError::InsufficientTreasuryBalance => StreamError::ALL.contains(&e),
            StreamError::SponsorNotFound => StreamError::ALL.contains(&e),
            StreamError::SponsorInactive => StreamError::ALL.contains(&e),
            StreamError::BeneficiaryNotEnrolled => StreamError::ALL.contains(&e),
            StreamError::ClaimExpired => StreamError::ALL.contains(&e),
            StreamError::ClaimNonceReplay => StreamError::ALL.contains(&e),
            StreamError::SponsorBudgetExceeded => StreamError::ALL.contains(&e),
            StreamError::BeneficiaryBudgetExceeded => StreamError::ALL.contains(&e),
            StreamError::IntentNotFound => StreamError::ALL.contains(&e),
            StreamError::IntentNotPending => StreamError::ALL.contains(&e),
            StreamError::IntentNotYetExecutable => StreamError::ALL.contains(&e),
            StreamError::IntentExpired => StreamError::ALL.contains(&e),
            StreamError::IntentNotCancellable => StreamError::ALL.contains(&e),
            StreamError::InvalidScheduleParameters => StreamError::ALL.contains(&e),
            StreamError::IntentParamsMismatch => StreamError::ALL.contains(&e),
            StreamError::IntentNotExpired => StreamError::ALL.contains(&e),
            StreamError::DepositTransferFailed => StreamError::ALL.contains(&e),
            StreamError::TopUpTransferFailed => StreamError::ALL.contains(&e),
            StreamError::RecipientPayoutFailed => StreamError::ALL.contains(&e),
            StreamError::SenderRefundFailed => StreamError::ALL.contains(&e),
            StreamError::TreasuryPayoutFailed => StreamError::ALL.contains(&e),
            StreamError::PolicyAssetNotAllowed => StreamError::ALL.contains(&e),
            StreamError::PolicyTimelockNotElapsed => StreamError::ALL.contains(&e),
            StreamError::PolicyNoQueuedChange => StreamError::ALL.contains(&e),
            StreamError::PolicyNotInitialized => StreamError::ALL.contains(&e),
            StreamError::PolicyNoPendingHandoff => StreamError::ALL.contains(&e),
            StreamError::ContractFrozen => StreamError::ALL.contains(&e),
            StreamError::ContractNotFrozen => StreamError::ALL.contains(&e),
            StreamError::NoPendingUpgrade => StreamError::ALL.contains(&e),
            StreamError::TimelockNotExpired => StreamError::ALL.contains(&e),
            StreamError::UpgradeDelayTooShort => StreamError::ALL.contains(&e),
            StreamError::AlreadyMigrated => StreamError::ALL.contains(&e),
            StreamError::PolicyRateBelowFloor => StreamError::ALL.contains(&e),
            StreamError::PolicyRateAboveCeiling => StreamError::ALL.contains(&e),
            StreamError::PolicyDurationBelowFloor => StreamError::ALL.contains(&e),
            StreamError::PolicyDurationAboveCeiling => StreamError::ALL.contains(&e),
            StreamError::PolicyDepositBelowFloor => StreamError::ALL.contains(&e),
            StreamError::BatchEmpty => StreamError::ALL.contains(&e),
            StreamError::BatchTooLarge => StreamError::ALL.contains(&e),
            StreamError::InvalidOracleThreshold => StreamError::ALL.contains(&e),
            StreamError::OraclePublishersNotConfigured => StreamError::ALL.contains(&e),
            StreamError::OracleReportTooOld => StreamError::ALL.contains(&e),
            StreamError::NotOraclePublisher => StreamError::ALL.contains(&e),
            StreamError::NoPendingOwnership => StreamError::ALL.contains(&e),
            StreamError::OwnershipProposalExpired => StreamError::ALL.contains(&e),
            StreamError::InvalidTransferTarget => StreamError::ALL.contains(&e),
            StreamError::OwnershipProposalPending => StreamError::ALL.contains(&e),
            StreamError::GovernanceNotInitialized => StreamError::ALL.contains(&e),
            StreamError::GovernanceAlreadyInitialized => StreamError::ALL.contains(&e),
            StreamError::NotGovernanceSigner => StreamError::ALL.contains(&e),
            StreamError::GovernanceDuplicateSigner => StreamError::ALL.contains(&e),
            StreamError::GovernanceSignerSetEmpty => StreamError::ALL.contains(&e),
            StreamError::GovernanceTooManySigners => StreamError::ALL.contains(&e),
            StreamError::GovernanceSignersNotDistinct => StreamError::ALL.contains(&e),
            StreamError::GovernanceProposalNotFound => StreamError::ALL.contains(&e),
            StreamError::GovernanceVetoWindowOpen => StreamError::ALL.contains(&e),
            StreamError::GovernanceVetoWindowClosed => StreamError::ALL.contains(&e),
            StreamError::GovernanceVetoWindowTooShort => StreamError::ALL.contains(&e),
            StreamError::GovernanceAlreadyVetoed => StreamError::ALL.contains(&e),
            StreamError::GovernanceAlreadyExecuted => StreamError::ALL.contains(&e),
            StreamError::GovernanceDuplicateSignature => StreamError::ALL.contains(&e),
            StreamError::GovernanceSignaturesInsufficient => StreamError::ALL.contains(&e),
            StreamError::GovernanceTimelockRequired => StreamError::ALL.contains(&e),
            StreamError::DisputeActive => StreamError::ALL.contains(&e),
            StreamError::DisputeNotFound => StreamError::ALL.contains(&e),
            StreamError::DisputeNotExpired => StreamError::ALL.contains(&e),
            StreamError::NoPendingRateChange => StreamError::ALL.contains(&e),
            StreamError::RateProposalExpired => StreamError::ALL.contains(&e),
            StreamError::RateProposalPending => StreamError::ALL.contains(&e),
            StreamError::TooManyRateSegments => StreamError::ALL.contains(&e),
            StreamError::SchemaVersionUnsupported => StreamError::ALL.contains(&e),
            StreamError::SenderTransferNotFound => StreamError::ALL.contains(&e),
            StreamError::SenderTransferExpired => StreamError::ALL.contains(&e),
            StreamError::SenderTransferNotExpired => StreamError::ALL.contains(&e),
            StreamError::SenderTransferNonceMismatch => StreamError::ALL.contains(&e),
            StreamError::SenderTransferPending => StreamError::ALL.contains(&e),
            StreamError::SenderTransferNotConsenter => StreamError::ALL.contains(&e),
            StreamError::RefundTargetNotSender => StreamError::ALL.contains(&e),
            StreamError::RefundTargetUnchanged => StreamError::ALL.contains(&e),
            StreamError::WithdrawBatchEmpty => StreamError::ALL.contains(&e),
            StreamError::WithdrawBatchTooLarge => StreamError::ALL.contains(&e),
            StreamError::WithdrawDuplicateStreamIds => StreamError::ALL.contains(&e),
            StreamError::InvalidPauseTransition => StreamError::ALL.contains(&e),
            StreamError::AdvanceExceedsMaxLtv => StreamError::ALL.contains(&e),
            StreamError::AdvanceAmountNonPositive => StreamError::ALL.contains(&e),
            StreamError::AdvanceAlreadyActive => StreamError::ALL.contains(&e),
            StreamError::AdvanceNotFound => StreamError::ALL.contains(&e),
            StreamError::AdvanceRepaymentNonPositive => StreamError::ALL.contains(&e),
            StreamError::AdvanceRepaymentExceedsBalance => StreamError::ALL.contains(&e),
            StreamError::InvalidLtvBps => StreamError::ALL.contains(&e),
            StreamError::StreamNotEligibleForAdvance => StreamError::ALL.contains(&e),
            StreamError::ConditionNotMet => StreamError::ALL.contains(&e),
            StreamError::ConditionExpired => StreamError::ALL.contains(&e),
            StreamError::ConditionAlreadyRegistered => StreamError::ALL.contains(&e),
            StreamError::ConditionNotFound => StreamError::ALL.contains(&e),
            StreamError::ConditionAlreadySatisfied => StreamError::ALL.contains(&e),
            StreamError::InvalidConditionThreshold => StreamError::ALL.contains(&e),
            StreamError::NotConditionPublisher => StreamError::ALL.contains(&e),
            StreamError::ConditionAttestationStale => StreamError::ALL.contains(&e),
            StreamError::TemplateNotFound => StreamError::ALL.contains(&e),
            StreamError::TemplateAlreadyApproved => StreamError::ALL.contains(&e),
            StreamError::TemplateVersionMismatch => StreamError::ALL.contains(&e),
            StreamError::TemplateValidationFailed => StreamError::ALL.contains(&e),
            StreamError::TemplateRateInvalid => StreamError::ALL.contains(&e),
            StreamError::HookAlreadyRegistered => StreamError::ALL.contains(&e),
            StreamError::HookNotFound => StreamError::ALL.contains(&e),
            StreamError::HookReentrancyBlocked => StreamError::ALL.contains(&e),
            StreamError::HookExecutionFailed => StreamError::ALL.contains(&e),
            StreamError::InvalidHookSelector => StreamError::ALL.contains(&e),
            StreamError::AgentNotAuthorized => StreamError::ALL.contains(&e),
            StreamError::AgentExpired => StreamError::ALL.contains(&e),
            StreamError::CapExceededPeriod => StreamError::ALL.contains(&e),
            StreamError::CapExceededStream => StreamError::ALL.contains(&e),
            StreamError::DepositBelowMinimum => StreamError::ALL.contains(&e),
            StreamError::ClaimBelowMinimum => StreamError::ALL.contains(&e),
            StreamError::StreamNotSweepable => StreamError::ALL.contains(&e),
            StreamError::StreamEncumbered => StreamError::ALL.contains(&e),
            StreamError::InvalidSplitAllocation => StreamError::ALL.contains(&e),
            StreamError::InvalidLineageEndTime => StreamError::ALL.contains(&e),
            StreamError::LineageWindowElapsed => StreamError::ALL.contains(&e),
            StreamError::MergeSameStream => StreamError::ALL.contains(&e),
            StreamError::MergeIncompatibleStreams => StreamError::ALL.contains(&e),
            StreamError::NftMintFailed => StreamError::ALL.contains(&e),
            StreamError::NftLinkMismatch => StreamError::ALL.contains(&e),
            StreamError::AtomicMintReentrancyBlocked => StreamError::ALL.contains(&e),
            StreamError::MigrationSessionActive => StreamError::ALL.contains(&e),
            StreamError::MigrationSessionNotFound => StreamError::ALL.contains(&e),
            StreamError::MigrationProofInvalid => StreamError::ALL.contains(&e),
            StreamError::MigrationRootMismatch => StreamError::ALL.contains(&e),
            StreamError::MigrationRootConsumed => StreamError::ALL.contains(&e),
            StreamError::MigrationTargetNotFresh => StreamError::ALL.contains(&e),
            StreamError::MigrationImportIncomplete => StreamError::ALL.contains(&e),
            StreamError::MigrationConservationMismatch => StreamError::ALL.contains(&e),
            StreamError::MigrationPageAlreadyImported => StreamError::ALL.contains(&e),
            StreamError::MigrationPageOutOfRange => StreamError::ALL.contains(&e),
            StreamError::MigrationSourceNotFinalized => StreamError::ALL.contains(&e),
            StreamError::MigrationRecordMismatch => StreamError::ALL.contains(&e),
            StreamError::MigrationExportOrderViolation => StreamError::ALL.contains(&e),
            StreamError::MigrationPageTooLarge => StreamError::ALL.contains(&e),
            StreamError::SwapNotFound => StreamError::ALL.contains(&e),
            StreamError::SwapAlreadyActive => StreamError::ALL.contains(&e),
            StreamError::SwapIncompatibleStreams => StreamError::ALL.contains(&e),
            StreamError::SwapNotProposed => StreamError::ALL.contains(&e),
            StreamError::SwapProposalExpired => StreamError::ALL.contains(&e),
            StreamError::SwapNotCounterparty => StreamError::ALL.contains(&e),
            StreamError::SwapAlreadyUnwound => StreamError::ALL.contains(&e),
            StreamError::SwapInvariantViolation => StreamError::ALL.contains(&e),
        }
    }
    for &e in StreamError::ALL.iter() {
        assert!(listed(e), "variant {e:?} missing from StreamError::ALL");
    }
    assert_eq!(StreamError::ALL.len(), 163);
}
