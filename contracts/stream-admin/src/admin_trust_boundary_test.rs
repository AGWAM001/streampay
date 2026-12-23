//! Admin trust-boundary audit (issue #837): every core `admin_apply*`
//! entrypoint (`admin_apply`, `admin_apply_ownership_transfer`,
//! `admin_apply_sender_transfer`, `admin_apply_rate_change`,
//! `admin_apply_lineage_split`, `admin_apply_lineage_merge`) plus the
//! one-time `set_admin_contract` wiring, exercised against the caller
//! matrix — wired admin, unwired admin, admin paired to another core,
//! rogue contract, EOA, the core itself, the token contract — and
//! against payload abuse forwarded by a (simulated buggy) wired admin:
//! replay, after cancel/expiry, wrong stream/recipient, non-conserving
//! lineage, zero/max boundaries. Exact `StreamError` codes are asserted
//! throughout; the matrix these tests prove is documented in
//! `docs/THREAT_MODEL.md` Row 11.
//!
//! Direct core calls go through `crate::CoreClient` (the admin crate's
//! own core interface) with `mock_all_auths`, which plays the invoker
//! auth of whichever address is passed as `admin` — exactly what that
//! contract invoking the setter would present. The one case mock auth
//! cannot play — naming the wired admin without being it — is covered
//! separately with `mock_auths(&[])`.
#![cfg(test)]

use soroban_sdk::testutils::Address as _;
use soroban_sdk::{contract, contractimpl, contracttype, Address, BytesN, Env, InvokeError, Vec};
use streampay_contract::test_client::StreamingPaymentsClient as FixtureCoreClient;
use streampay_contract::{StreamingPayments, MAX_FEE_BPS, MIN_UPGRADE_DELAY_SECONDS};
use streampay_types::{
    AdminAction, LineageChild, OwnershipRole, PendingRateChange, PendingSenderTransfer,
    RateSegment, Stream, StreamError, StreamPolicy, StreamStatus,
};

use crate::fixture::Fixture;
use crate::governance::GovernanceAction;
use crate::test_client::StreamAdminClient;
use crate::{CoreClient as DirectCoreClient, StreamAdmin};

const DAY: u64 = 24 * 60 * 60;
const DEPOSIT: i128 = 1_000_000_000;

/// Unwraps the `try_` client shape down to the exact `StreamError`.
#[track_caller]
fn code<T: std::fmt::Debug, E: std::fmt::Debug>(
    result: Result<Result<T, E>, Result<StreamError, InvokeError>>,
) -> StreamError {
    match result {
        Err(Ok(error)) => error,
        other => panic!("expected a StreamError refusal, got {other:?}"),
    }
}

fn direct(f: &Fixture) -> DirectCoreClient<'static> {
    DirectCoreClient::new(&f.env, &f.core_id)
}

fn pending_sender(f: &Fixture, stream_id: u64, new_sender: &Address) -> PendingSenderTransfer {
    PendingSenderTransfer {
        stream_id,
        sender_from: f.sender.clone(),
        new_sender: new_sender.clone(),
        nonce: 7,
        expires_at: f.ledger_time() + DAY,
        transfer_refund_rights: true,
    }
}

fn pending_rate(f: &Fixture, stream_id: u64, amount_per_second: i128) -> PendingRateChange {
    PendingRateChange {
        stream_id,
        proposed_by: f.sender.clone(),
        counterparty: f.recipient.clone(),
        amount_per_second,
        expires_at: f.ledger_time() + DAY,
    }
}

/// A lineage child carrying `stream`'s identity with the given amounts
/// and no schedule (single-window accrual).
fn bare_child(f: &Fixture, stream: &Stream, deposit: i128, withdrawn: i128) -> LineageChild {
    let mut child = stream.clone();
    child.deposit = deposit;
    child.withdrawn = withdrawn;
    LineageChild {
        stream: child,
        segments: Vec::new(&f.env),
    }
}

/// The split children the admin planner would emit for a plain stream
/// at `boundary`: history (accrued + withdrawn) plus `first_remaining`
/// on the first child, the rest of the remainder on the second, both
/// ending at the parent's end. Used as the valid payload that abuse
/// cases then mutate one field at a time.
fn planned_split(
    f: &Fixture,
    parent: &Stream,
    boundary: u64,
    first_remaining: i128,
) -> (LineageChild, LineageChild) {
    let duration = parent.end_time - parent.start_time;
    let accrued = parent.deposit * ((boundary - parent.start_time) as i128) / (duration as i128);
    let second_remaining = parent.deposit - accrued - first_remaining;
    let tail = |allocation: i128| {
        let mut segments = Vec::new(&f.env);
        segments.push_back(RateSegment {
            start_time: boundary,
            end_time: parent.end_time,
            allocation,
            basis_seconds: parent.end_time - boundary,
        });
        segments
    };
    let mut first_segments = Vec::new(&f.env);
    first_segments.push_back(RateSegment {
        start_time: parent.start_time,
        end_time: boundary,
        allocation: parent.deposit,
        basis_seconds: duration,
    });
    first_segments.push_back(RateSegment {
        start_time: boundary,
        end_time: parent.end_time,
        allocation: first_remaining,
        basis_seconds: parent.end_time - boundary,
    });
    let mut first_stream = parent.clone();
    first_stream.deposit = accrued + first_remaining;
    let mut second_stream = parent.clone();
    second_stream.deposit = second_remaining;
    second_stream.withdrawn = 0;
    (
        LineageChild {
            stream: first_stream,
            segments: first_segments,
        },
        LineageChild {
            stream: second_stream,
            segments: tail(second_remaining),
        },
    )
}

/// A contract that answers the pairing views correctly but is not
/// stream-admin: wiring it is a governor decision, and once wired it
/// holds exactly the wired admin's authority. Unwired, it holds none.
#[contract]
pub struct RogueAdmin;

#[contracttype]
#[derive(Clone)]
enum RogueKey {
    Core,
    Governor,
}

#[contractimpl]
impl RogueAdmin {
    pub fn __constructor(env: Env, core: Address, governor: Address) {
        env.storage().instance().set(&RogueKey::Core, &core);
        env.storage().instance().set(&RogueKey::Governor, &governor);
    }

    pub fn core_contract(env: Env) -> Address {
        env.storage().instance().get(&RogueKey::Core).unwrap()
    }

    pub fn governor(env: Env) -> Address {
        env.storage().instance().get(&RogueKey::Governor).unwrap()
    }

    /// Calls core `admin_apply` as itself, the way a wired admin would.
    pub fn poke(env: Env, core: Address, action: AdminAction) -> Result<(), StreamError> {
        let me = env.current_contract_address();
        match DirectCoreClient::new(&env, &core).try_admin_apply(&me, &me, &action) {
            Ok(Ok(())) => Ok(()),
            Err(Ok(error)) => Err(error),
            _ => panic!("core admin_apply invocation failed"),
        }
    }
}

#[test]
fn non_wired_callers_are_refused_on_every_admin_apply_entrypoint() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let other = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    f.advance_time(3 * DAY);
    let parent = f.core.get_stream(&id);
    let stranger = Address::generate(&f.env);
    let new_sender = Address::generate(&f.env);

    // The caller matrix: a real but unwired admin, an admin paired to
    // another core, a rogue contract answering the pairing views, an
    // EOA, the governor EOA, the core itself, and the token contract.
    let other_core = f.env.register(StreamingPayments, (f.governor.clone(),));
    let unwired_admin = f
        .env
        .register(StreamAdmin, (f.core_id.clone(), f.governor.clone()));
    let wrong_core_admin = f
        .env
        .register(StreamAdmin, (other_core.clone(), f.governor.clone()));
    let rogue = f
        .env
        .register(RogueAdmin, (f.core_id.clone(), f.governor.clone()));
    let callers = [
        unwired_admin,
        wrong_core_admin,
        rogue.clone(),
        stranger.clone(),
        f.governor.clone(),
        f.core_id.clone(),
        f.token.clone(),
    ];

    let before_stream = f.core.get_stream(&id);
    let before_escrow = f.contract_balance();
    let core = direct(&f);
    for caller in &callers {
        // admin_apply: freeze, fee and treasury movement.
        for action in [
            AdminAction::SetFrozen(true),
            AdminAction::SetFeeBps(MAX_FEE_BPS),
            AdminAction::WithdrawTreasury(f.token.clone(), stranger.clone(), 1),
            AdminAction::NominateGovernor(stranger.clone()),
        ] {
            assert_eq!(
                code(
                    core.mock_all_auths()
                        .try_admin_apply(caller, caller, &action)
                ),
                StreamError::NotAuthorized,
                "admin_apply {action:?} from {caller:?}"
            );
        }
        assert_eq!(
            code(core.mock_all_auths().try_admin_apply_ownership_transfer(
                caller,
                &id,
                &OwnershipRole::Recipient,
                &stranger,
            )),
            StreamError::NotAuthorized
        );
        assert_eq!(
            code(core.mock_all_auths().try_admin_apply_sender_transfer(
                caller,
                &id,
                &pending_sender(&f, id, &new_sender),
            )),
            StreamError::NotAuthorized
        );
        assert_eq!(
            code(core.mock_all_auths().try_admin_apply_rate_change(
                caller,
                &f.recipient,
                &id,
                &pending_rate(&f, id, 1),
            )),
            StreamError::NotAuthorized
        );
        let (first, second) = planned_split(&f, &parent, f.ledger_time(), DEPOSIT / 10);
        assert_eq!(
            code(
                core.mock_all_auths()
                    .try_admin_apply_lineage_split(caller, &id, &first, &second)
            ),
            StreamError::NotAuthorized
        );
        let merged = bare_child(&f, &parent, 2 * DEPOSIT, 0);
        assert_eq!(
            code(
                core.mock_all_auths()
                    .try_admin_apply_lineage_merge(caller, &id, &other, &merged)
            ),
            StreamError::NotAuthorized
        );
    }
    // The rogue contract invoking core itself (real invoker auth, not
    // mock) is refused the same way while unwired.
    assert_eq!(
        code(
            RogueAdminClient::new(&f.env, &rogue)
                .mock_all_auths()
                .try_poke(&f.core_id, &AdminAction::SetFrozen(true))
        ),
        StreamError::NotAuthorized
    );

    // Nothing mutated and no funds moved.
    assert_eq!(f.core.get_stream(&id), before_stream);
    assert_eq!(f.core.total_streams(), 2);
    assert_eq!(f.contract_balance(), before_escrow);
    assert!(!f.core.is_frozen());
    assert_eq!(f.core.treasury_status(&f.token).fee_bps, 0);
    assert_eq!(f.core.treasury_status(&f.token).governor, f.governor);

    // Positive control: the wired admin applies the same actions.
    f.admin
        .mock_all_auths()
        .set_fee_bps(&f.governor, &MAX_FEE_BPS);
    assert_eq!(f.core.treasury_status(&f.token).fee_bps, MAX_FEE_BPS);
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    assert!(f.core.is_frozen());
    // While frozen, a non-wired caller still gets the auth refusal, not
    // the freeze refusal: the gate is checked first on every setter.
    assert_eq!(
        code(core.mock_all_auths().try_admin_apply_ownership_transfer(
            &stranger,
            &id,
            &OwnershipRole::Recipient,
            &stranger,
        )),
        StreamError::NotAuthorized
    );
    assert_eq!(
        code(core.mock_all_auths().try_admin_apply_rate_change(
            &stranger,
            &f.recipient,
            &id,
            &pending_rate(&f, id, 1),
        )),
        StreamError::NotAuthorized
    );
    let (first, second) = planned_split(&f, &parent, f.ledger_time(), DEPOSIT / 10);
    assert_eq!(
        code(core.mock_all_auths().try_admin_apply_lineage_split(
            &f.admin_id,
            &id,
            &first,
            &second
        )),
        StreamError::ContractFrozen
    );
    f.admin.mock_all_auths().set_frozen(&f.governor, &false);
    assert!(!f.core.is_frozen());
}

#[test]
fn naming_the_wired_admin_without_being_it_is_refused() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let stranger = Address::generate(&f.env);
    let core = direct(&f);

    // No authorizations at all: a direct call that merely names the
    // wired admin address cannot satisfy its invoker auth, so the call
    // traps instead of applying. This is the EOA-spoof case mock auth
    // cannot represent.
    f.env.mock_auths(&[]);
    assert!(core
        .try_admin_apply(&f.admin_id, &f.governor, &AdminAction::SetFrozen(true),)
        .is_err());
    assert!(core
        .try_admin_apply_ownership_transfer(&f.admin_id, &id, &OwnershipRole::Recipient, &stranger,)
        .is_err());
    assert!(!f.core.is_frozen());
    assert_eq!(f.core.get_stream(&id).recipient, f.recipient);

    // The wired contract itself, invoking through its own entrypoint,
    // passes the same gate.
    f.env.mock_all_auths();
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    assert!(f.core.is_frozen());
}

#[test]
fn unwired_core_refuses_everything_and_wiring_is_one_time_governor_only() {
    let f = Fixture::setup_quiet();
    let governor = Address::generate(&f.env);
    let stranger = Address::generate(&f.env);
    let core_id = f.env.register(StreamingPayments, (governor.clone(),));
    let core = FixtureCoreClient::new(&f.env, &core_id);
    let direct_core = DirectCoreClient::new(&f.env, &core_id);
    let admin_id = f
        .env
        .register(StreamAdmin, (core_id.clone(), governor.clone()));

    // Unwired: even the correctly paired (but not yet wired) admin is
    // refused on every setter.
    assert_eq!(
        code(direct_core.mock_all_auths().try_admin_apply(
            &admin_id,
            &governor,
            &AdminAction::SetFrozen(true),
        )),
        StreamError::NotAuthorized
    );
    assert_eq!(
        code(
            direct_core
                .mock_all_auths()
                .try_admin_apply_ownership_transfer(
                    &admin_id,
                    &1,
                    &OwnershipRole::Recipient,
                    &stranger,
                )
        ),
        StreamError::NotAuthorized
    );
    assert_eq!(
        code(
            direct_core
                .mock_all_auths()
                .try_admin_apply_sender_transfer(
                    &admin_id,
                    &1,
                    &PendingSenderTransfer {
                        stream_id: 1,
                        sender_from: stranger.clone(),
                        new_sender: governor.clone(),
                        nonce: 0,
                        expires_at: f.ledger_time() + DAY,
                        transfer_refund_rights: false,
                    },
                )
        ),
        StreamError::NotAuthorized
    );
    assert_eq!(
        code(direct_core.mock_all_auths().try_admin_apply_rate_change(
            &admin_id,
            &stranger,
            &1,
            &PendingRateChange {
                stream_id: 1,
                proposed_by: governor.clone(),
                counterparty: stranger.clone(),
                amount_per_second: 1,
                expires_at: f.ledger_time() + DAY,
            },
        )),
        StreamError::NotAuthorized
    );

    // Wiring: only the governor, only a contract paired to this core
    // and this governor.
    assert_eq!(
        code(
            core.mock_all_auths()
                .try_set_admin_contract(&stranger, &admin_id)
        ),
        StreamError::NotGovernor
    );
    let wrong_core_admin = f
        .env
        .register(StreamAdmin, (f.core_id.clone(), governor.clone()));
    let wrong_governor_admin = f
        .env
        .register(StreamAdmin, (core_id.clone(), stranger.clone()));
    for candidate in [
        stranger.clone(),
        f.token.clone(),
        core_id.clone(),
        wrong_core_admin,
        wrong_governor_admin,
    ] {
        assert_eq!(
            code(
                core.mock_all_auths()
                    .try_set_admin_contract(&governor, &candidate)
            ),
            StreamError::NotAuthorized,
            "wiring candidate {candidate:?}"
        );
    }

    core.mock_all_auths()
        .set_admin_contract(&governor, &admin_id);
    let admin = StreamAdminClient::new(&f.env, &admin_id);
    admin.mock_all_auths().set_frozen(&governor, &true);
    assert!(core.is_frozen());
    admin.mock_all_auths().set_frozen(&governor, &false);

    // Re-wiring is refused whoever asks: the governor gets the
    // already-initialized code, anyone else the governor code, and the
    // original wiring keeps working afterwards.
    let replacement = f
        .env
        .register(StreamAdmin, (core_id.clone(), governor.clone()));
    for candidate in [admin_id.clone(), replacement] {
        assert_eq!(
            code(
                core.mock_all_auths()
                    .try_set_admin_contract(&governor, &candidate)
            ),
            StreamError::GovernanceAlreadyInitialized
        );
        assert_eq!(
            code(
                core.mock_all_auths()
                    .try_set_admin_contract(&stranger, &candidate)
            ),
            StreamError::NotGovernor
        );
    }
    admin.mock_all_auths().set_fee_bps(&governor, &1);
    assert_eq!(core.treasury_status(&f.token).fee_bps, 1);
}

#[test]
fn wiring_a_rogue_contract_is_a_governor_trust_decision() {
    // The pairing check verifies the views, not the code: a contract
    // that answers `core_contract`/`governor` correctly can be wired,
    // but only by the governor, and only then does it hold authority.
    // Operators must verify the admin code hash out of band before
    // wiring (docs/THREAT_MODEL.md Row 11).
    let f = Fixture::setup_quiet();
    let governor = Address::generate(&f.env);
    let stranger = Address::generate(&f.env);
    let core_id = f.env.register(StreamingPayments, (governor.clone(),));
    let core = FixtureCoreClient::new(&f.env, &core_id);
    let rogue_id = f
        .env
        .register(RogueAdmin, (core_id.clone(), governor.clone()));
    let rogue = RogueAdminClient::new(&f.env, &rogue_id);

    assert_eq!(
        code(
            rogue
                .mock_all_auths()
                .try_poke(&core_id, &AdminAction::SetFeeBps(42))
        ),
        StreamError::NotAuthorized
    );
    assert_eq!(
        code(
            core.mock_all_auths()
                .try_set_admin_contract(&stranger, &rogue_id)
        ),
        StreamError::NotGovernor
    );
    core.mock_all_auths()
        .set_admin_contract(&governor, &rogue_id);
    rogue
        .mock_all_auths()
        .poke(&core_id, &AdminAction::SetFeeBps(42));
    assert_eq!(core.treasury_status(&f.token).fee_bps, 42);
}

#[test]
fn wired_admin_apply_payload_boundaries() {
    let f = Fixture::setup_quiet();
    let _id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    // Non-zero clock so the max-delay upgrade proposal overflows the
    // unlock-time addition instead of landing exactly on u64::MAX.
    f.advance_time(1);
    let core = direct(&f);
    let apply = |action: AdminAction| {
        core.mock_all_auths()
            .try_admin_apply(&f.admin_id, &f.governor, &action)
    };

    // Fee: zero and the cap apply, anything above refuses.
    apply(AdminAction::SetFeeBps(0)).unwrap().unwrap();
    apply(AdminAction::SetFeeBps(MAX_FEE_BPS)).unwrap().unwrap();
    for bps in [MAX_FEE_BPS + 1, u32::MAX] {
        assert_eq!(
            code(apply(AdminAction::SetFeeBps(bps))),
            StreamError::FeeRateTooHigh
        );
    }
    assert_eq!(f.core.treasury_status(&f.token).fee_bps, MAX_FEE_BPS);

    // Treasury: non-positive is its own code; positive beyond the
    // collectible fees (none collected yet) refuses without moving.
    for amount in [0, -1, i128::MIN] {
        assert_eq!(
            code(apply(AdminAction::WithdrawTreasury(
                f.token.clone(),
                f.recipient.clone(),
                amount,
            ))),
            StreamError::ZeroAmount
        );
    }
    for amount in [1, i128::MAX] {
        assert_eq!(
            code(apply(AdminAction::WithdrawTreasury(
                f.token.clone(),
                f.recipient.clone(),
                amount,
            ))),
            StreamError::InsufficientTreasuryBalance
        );
    }

    // Oracle config: threshold must be within the publisher set.
    let mut publishers = Vec::new(&f.env);
    publishers.push_back(f.governor.clone());
    for threshold in [0, 2, u32::MAX] {
        assert_eq!(
            code(apply(AdminAction::SetOracleConfig(
                publishers.clone(),
                threshold,
                0,
            ))),
            StreamError::InvalidOracleThreshold
        );
    }
    apply(AdminAction::SetOracleConfig(publishers, 1, 0))
        .unwrap()
        .unwrap();

    // Zero policy applies (governance may clear floors/ceilings).
    apply(AdminAction::SetStreamPolicy(
        None,
        StreamPolicy {
            min_rate: 0,
            max_rate: 0,
            min_duration: 0,
            max_duration: 0,
            min_deposit: 0,
        },
    ))
    .unwrap()
    .unwrap();

    // Storage migration requires the freeze first.
    assert_eq!(
        code(apply(AdminAction::MigrateStorage(0, 1))),
        StreamError::ContractNotFrozen
    );

    // Upgrade: delay floor and overflow, early execute, cancel, and
    // replay of both cancel and execute after cancellation.
    let hash = BytesN::from_array(&f.env, &[7u8; 32]);
    assert_eq!(
        code(apply(AdminAction::ProposeUpgrade(
            hash.clone(),
            MIN_UPGRADE_DELAY_SECONDS - 1,
        ))),
        StreamError::UpgradeDelayTooShort
    );
    assert_eq!(
        code(apply(AdminAction::ProposeUpgrade(hash.clone(), u64::MAX))),
        StreamError::MathOverflow
    );
    apply(AdminAction::ProposeUpgrade(hash, MIN_UPGRADE_DELAY_SECONDS))
        .unwrap()
        .unwrap();
    assert_eq!(
        code(apply(AdminAction::ExecuteUpgrade)),
        StreamError::TimelockNotExpired
    );
    apply(AdminAction::CancelUpgrade).unwrap().unwrap();
    assert_eq!(
        code(apply(AdminAction::CancelUpgrade)),
        StreamError::NoPendingUpgrade
    );
    assert_eq!(
        code(apply(AdminAction::ExecuteUpgrade)),
        StreamError::NoPendingUpgrade
    );

    // Migration import into a non-fresh instance refuses.
    assert_eq!(
        code(apply(AdminAction::BeginMigrationImport(f.core_id.clone()))),
        StreamError::MigrationTargetNotFresh
    );

    // Governor rotation: only the nominee accepts, exactly once.
    let nominee = Address::generate(&f.env);
    assert_eq!(
        code(core.mock_all_auths().try_admin_apply(
            &f.admin_id,
            &nominee,
            &AdminAction::AcceptGovernor,
        )),
        StreamError::NoPendingGovernor
    );
    apply(AdminAction::NominateGovernor(nominee.clone()))
        .unwrap()
        .unwrap();
    assert_eq!(
        code(apply(AdminAction::AcceptGovernor)),
        StreamError::NotGovernor
    );
    core.mock_all_auths()
        .admin_apply(&f.admin_id, &nominee, &AdminAction::AcceptGovernor);
    assert_eq!(f.core.treasury_status(&f.token).governor, nominee);
    assert_eq!(
        code(core.mock_all_auths().try_admin_apply(
            &f.admin_id,
            &nominee,
            &AdminAction::AcceptGovernor,
        )),
        StreamError::NoPendingGovernor
    );
}

#[test]
fn migration_export_replay_refuses_and_freezes() {
    let f = Fixture::setup_quiet();
    let core = direct(&f);
    core.mock_all_auths()
        .admin_apply(&f.admin_id, &f.governor, &AdminAction::BeginMigrationExport);
    assert!(f.core.is_frozen());
    assert_eq!(
        code(core.mock_all_auths().try_admin_apply(
            &f.admin_id,
            &f.governor,
            &AdminAction::BeginMigrationExport,
        )),
        StreamError::MigrationSessionActive
    );
}

#[test]
fn direct_and_timelock_paths_cannot_double_execute() {
    let f = Fixture::setup_quiet();
    // Before bootstrap the direct governor path works and proposals do
    // not exist yet.
    f.admin.mock_all_auths().set_fee_bps(&f.governor, &10);
    assert_eq!(
        code(
            f.admin
                .mock_all_auths()
                .try_governance_propose(&f.governor, &GovernanceAction::SetFeeBps(20))
        ),
        StreamError::GovernanceNotInitialized
    );

    let signer_a = Address::generate(&f.env);
    let signer_b = Address::generate(&f.env);
    let mut signers = Vec::new(&f.env);
    signers.push_back(signer_a.clone());
    signers.push_back(signer_b.clone());
    f.admin
        .mock_all_auths()
        .governance_bootstrap(&f.governor, &signers, &DAY);

    // After bootstrap the direct path is closed, so the same action
    // cannot be applied directly and again through the timelock.
    assert_eq!(
        code(f.admin.mock_all_auths().try_set_fee_bps(&f.governor, &20)),
        StreamError::GovernanceTimelockRequired
    );
    let proposal = f
        .admin
        .mock_all_auths()
        .governance_propose(&signer_a, &GovernanceAction::SetFeeBps(20));
    f.admin
        .mock_all_auths()
        .governance_sign(&signer_a, &proposal);
    f.admin
        .mock_all_auths()
        .governance_sign(&signer_b, &proposal);
    f.advance_time(DAY + 1);
    let executor = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .governance_execute(&executor, &proposal);
    assert_eq!(f.core.treasury_status(&f.token).fee_bps, 20);

    // Replay of the executed proposal and a late direct attempt both
    // refuse; the fee moves exactly once.
    assert_eq!(
        code(
            f.admin
                .mock_all_auths()
                .try_governance_execute(&executor, &proposal)
        ),
        StreamError::GovernanceAlreadyExecuted
    );
    assert_eq!(
        code(f.admin.mock_all_auths().try_set_fee_bps(&f.governor, &30)),
        StreamError::GovernanceTimelockRequired
    );
    assert_eq!(f.core.treasury_status(&f.token).fee_bps, 20);
}

#[test]
fn ownership_transfer_payload_abuse_is_refused_by_core() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let cancelled = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    f.advance_time(DAY);
    f.core.mock_all_auths().cancel_stream(&f.sender, &cancelled);
    let core = direct(&f);
    let stranger = Address::generate(&f.env);
    let transfer = |stream_id: u64, role: OwnershipRole, new_owner: &Address| {
        core.mock_all_auths().try_admin_apply_ownership_transfer(
            &f.admin_id,
            &stream_id,
            &role,
            new_owner,
        )
    };

    // Terminal and unknown streams refuse; a transfer onto the current
    // holder (including a replay of a completed transfer) refuses.
    assert_eq!(
        code(transfer(cancelled, OwnershipRole::Recipient, &stranger)),
        StreamError::StreamNotActive
    );
    assert_eq!(
        code(transfer(999, OwnershipRole::Recipient, &stranger)),
        StreamError::StreamNotFound
    );
    assert_eq!(
        code(transfer(id, OwnershipRole::Recipient, &f.recipient)),
        StreamError::InvalidTransferTarget
    );
    transfer(id, OwnershipRole::Recipient, &stranger)
        .unwrap()
        .unwrap();
    assert_eq!(f.core.get_stream(&id).recipient, stranger);
    assert_eq!(
        code(transfer(id, OwnershipRole::Recipient, &stranger)),
        StreamError::InvalidTransferTarget
    );
    // The discovery index gained the new holder exactly once.
    assert_eq!(f.core.recipient_streams(&stranger, &0, &10).len(), 1);
}

#[test]
fn stale_ownership_proposal_cannot_overwrite_the_successor() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let proposed = Address::generate(&f.env);
    let successor = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.recipient, &id, &proposed);
    // The role moves through another path before acceptance.
    direct(&f).mock_all_auths().admin_apply_ownership_transfer(
        &f.admin_id,
        &id,
        &OwnershipRole::Recipient,
        &successor,
    );
    assert_eq!(
        code(
            f.admin
                .mock_all_auths()
                .try_accept_ownership_transfer(&proposed, &id)
        ),
        StreamError::NotAuthorized
    );
    assert_eq!(f.core.get_stream(&id).recipient, successor);
}

#[test]
fn ownership_and_sender_proposals_expire_and_bind_their_acceptor() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 30 * DAY, true);
    let proposed = Address::generate(&f.env);
    let stranger = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.recipient, &id, &proposed);
    // Only the named target may accept.
    assert_eq!(
        code(
            f.admin
                .mock_all_auths()
                .try_accept_ownership_transfer(&stranger, &id)
        ),
        StreamError::NotAuthorized
    );
    f.advance_time(7 * DAY + 1);
    assert_eq!(
        code(
            f.admin
                .mock_all_auths()
                .try_accept_ownership_transfer(&proposed, &id)
        ),
        StreamError::OwnershipProposalExpired
    );
    assert_eq!(f.core.get_stream(&id).recipient, f.recipient);

    // Sender transfer: only the recipient consents, with the proposal
    // nonce, before expiry.
    let new_sender = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .propose_sender_transfer(&f.sender, &id, &new_sender, &9, &true);
    assert_eq!(
        code(
            f.admin
                .mock_all_auths()
                .try_accept_sender_transfer(&stranger, &id, &9)
        ),
        StreamError::SenderTransferNotConsenter
    );
    assert_eq!(
        code(
            f.admin
                .mock_all_auths()
                .try_accept_sender_transfer(&f.recipient, &id, &8)
        ),
        StreamError::SenderTransferNonceMismatch
    );
    f.advance_time(7 * DAY + 1);
    assert_eq!(
        code(
            f.admin
                .mock_all_auths()
                .try_accept_sender_transfer(&f.recipient, &id, &9)
        ),
        StreamError::SenderTransferExpired
    );
    assert_eq!(f.core.get_stream(&id).sender, f.sender);
}

#[test]
fn sender_transfer_payload_abuse_is_refused_by_core() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let cancelled = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    f.advance_time(DAY);
    f.core.mock_all_auths().cancel_stream(&f.sender, &cancelled);
    let core = direct(&f);
    let new_sender = Address::generate(&f.env);
    let stranger = Address::generate(&f.env);
    let apply = |stream_id: u64, pending: &PendingSenderTransfer| {
        core.mock_all_auths()
            .try_admin_apply_sender_transfer(&f.admin_id, &stream_id, pending)
    };

    assert_eq!(
        code(apply(
            cancelled,
            &pending_sender(&f, cancelled, &new_sender)
        )),
        StreamError::StreamNotActive
    );
    assert_eq!(
        code(apply(999, &pending_sender(&f, 999, &new_sender))),
        StreamError::StreamNotFound
    );
    // Wrong stream named in the payload.
    assert_eq!(
        code(apply(id, &pending_sender(&f, cancelled, &new_sender))),
        StreamError::NotAuthorized
    );
    // Proposer is no longer (or never was) the sender.
    let mut stale = pending_sender(&f, id, &new_sender);
    stale.sender_from = stranger.clone();
    assert_eq!(code(apply(id, &stale)), StreamError::NotAuthorized);
    // New sender collapsing onto an existing party.
    for target in [f.sender.clone(), f.recipient.clone()] {
        assert_eq!(
            code(apply(id, &pending_sender(&f, id, &target))),
            StreamError::InvalidTransferTarget
        );
    }
    // Expired payload, even forwarded by the wired admin.
    let mut expired = pending_sender(&f, id, &new_sender);
    expired.expires_at = f.ledger_time();
    assert_eq!(
        code(apply(id, &expired)),
        StreamError::SenderTransferExpired
    );

    // The valid payload applies exactly once; replaying it refuses
    // because the sender has already moved.
    let valid = pending_sender(&f, id, &new_sender);
    apply(id, &valid).unwrap().unwrap();
    assert_eq!(f.core.get_stream(&id).sender, new_sender);
    assert_eq!(code(apply(id, &valid)), StreamError::NotAuthorized);
    assert_eq!(f.core.get_stream(&id).sender, new_sender);
}

#[test]
fn rate_change_payload_abuse_is_refused_by_core() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let cancelled = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    f.advance_time(DAY);
    f.core.mock_all_auths().cancel_stream(&f.sender, &cancelled);
    let core = direct(&f);
    let stranger = Address::generate(&f.env);
    let escrow = f.contract_balance();
    let apply = |caller: &Address, stream_id: u64, pending: &PendingRateChange| {
        core.mock_all_auths()
            .try_admin_apply_rate_change(&f.admin_id, caller, &stream_id, pending)
    };

    assert_eq!(
        code(apply(
            &f.recipient,
            cancelled,
            &pending_rate(&f, cancelled, 1)
        )),
        StreamError::StreamNotActive
    );
    assert_eq!(
        code(apply(&f.recipient, 999, &pending_rate(&f, 999, 1))),
        StreamError::StreamNotFound
    );
    // Payload naming another stream, or a counterparty other than the
    // accepting caller.
    assert_eq!(
        code(apply(&f.recipient, id, &pending_rate(&f, cancelled, 1))),
        StreamError::NotAuthorized
    );
    let mut wrong_counterparty = pending_rate(&f, id, 1);
    wrong_counterparty.counterparty = stranger.clone();
    assert_eq!(
        code(apply(&f.recipient, id, &wrong_counterparty)),
        StreamError::NotAuthorized
    );
    // Wrong acceptor and wrong proposer.
    assert_eq!(
        code(apply(&stranger, id, &pending_rate(&f, id, 1))),
        StreamError::NotAuthorized
    );
    let mut wrong_proposer = pending_rate(&f, id, 1);
    wrong_proposer.proposed_by = stranger.clone();
    assert_eq!(
        code(apply(&f.recipient, id, &wrong_proposer)),
        StreamError::NotAuthorized
    );
    // Expired payload and zero/negative/max rates.
    let mut expired = pending_rate(&f, id, 1);
    expired.expires_at = f.ledger_time();
    assert_eq!(
        code(apply(&f.recipient, id, &expired)),
        StreamError::RateProposalExpired
    );
    for amount in [0, -1, i128::MIN] {
        assert_eq!(
            code(apply(&f.recipient, id, &pending_rate(&f, id, amount))),
            StreamError::ZeroAmount
        );
    }
    assert_eq!(
        code(apply(&f.recipient, id, &pending_rate(&f, id, i128::MAX))),
        StreamError::MathOverflow
    );
    assert_eq!(f.contract_balance(), escrow);
    assert_eq!(f.core.get_stream(&id).deposit, DEPOSIT);

    // After the window elapses the stream is still Active but no
    // repricing window remains.
    f.advance_time(10 * DAY);
    let mut late = pending_rate(&f, id, 1);
    late.expires_at = f.ledger_time() + DAY;
    assert_eq!(
        code(apply(&f.recipient, id, &late)),
        StreamError::InvalidTimeRange
    );
}

#[test]
fn rate_proposal_requires_the_proposers_authorization() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    // Naming a party without their authorization records nothing.
    f.env.mock_auths(&[]);
    assert!(f.admin.try_propose_rate_change(&f.sender, &id, &1).is_err());
    f.env.mock_all_auths();
    assert!(f.admin.pending_rate_change(&id).is_none());

    // The party themselves can propose, the counterparty accepts, and
    // a replayed accept finds no pending proposal.
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &1);
    f.admin
        .mock_all_auths()
        .accept_rate_change(&f.recipient, &id);
    assert_eq!(
        code(
            f.admin
                .mock_all_auths()
                .try_accept_rate_change(&f.recipient, &id)
        ),
        StreamError::NoPendingRateChange
    );
}

#[test]
fn lineage_split_payload_abuse_is_refused_by_core() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    f.advance_time(3 * DAY);
    f.core.mock_all_auths().withdraw(&id, &10_000_000);
    let parent = f.core.get_stream(&id);
    let boundary = f.ledger_time();
    let escrow = f.contract_balance();
    let core = direct(&f);
    let stranger = Address::generate(&f.env);
    let (first, second) = planned_split(&f, &parent, boundary, DEPOSIT / 10);
    let split = |first: &LineageChild, second: &LineageChild| {
        core.mock_all_auths()
            .try_admin_apply_lineage_split(&f.admin_id, &id, first, second)
    };
    let refused = |first: &LineageChild, second: &LineageChild| {
        assert_eq!(code(split(first, second)), StreamError::MathOverflow);
        assert_eq!(f.core.get_stream(&id), parent);
        assert_eq!(f.contract_balance(), escrow);
    };

    // Non-conserving deposits in both directions, and moved withdrawn.
    let mut inflated = first.clone();
    inflated.stream.deposit += 1;
    refused(&inflated, &second);
    let mut deflated = second.clone();
    deflated.stream.deposit -= 1;
    refused(&first, &deflated);
    let mut moved_withdrawn = first.clone();
    moved_withdrawn.stream.withdrawn += 1;
    refused(&moved_withdrawn, &second);
    // Zero and max deposits.
    let mut zero = second.clone();
    zero.stream.deposit = 0;
    refused(&first, &zero);
    let mut max = first.clone();
    max.stream.deposit = i128::MAX;
    refused(&max, &second);
    // Redirected claim, wrong token, flipped cancelability, terminal
    // child, shifted start.
    let mut redirected = second.clone();
    redirected.stream.recipient = stranger.clone();
    refused(&first, &redirected);
    let mut wrong_token = second.clone();
    wrong_token.stream.token = stranger.clone();
    refused(&first, &wrong_token);
    let mut flipped = second.clone();
    flipped.stream.cancelable = false;
    refused(&first, &flipped);
    let mut terminal = second.clone();
    terminal.stream.status = StreamStatus::Cancelled;
    refused(&first, &terminal);
    let mut shifted = second.clone();
    shifted.stream.start_time += 1;
    refused(&first, &shifted);
    // Accelerated accrual: the second child's whole remainder in one
    // second, and the first child's deposit fully accrued at the
    // boundary. Both conserve the deposit total; neither conserves
    // accrued-at-boundary or the schedule shape.
    let mut accelerated = second.clone();
    accelerated.segments = Vec::new(&f.env);
    accelerated.segments.push_back(RateSegment {
        start_time: boundary,
        end_time: boundary + 1,
        allocation: second.stream.deposit,
        basis_seconds: 1,
    });
    refused(&first, &accelerated);
    let mut front_loaded = first.clone();
    front_loaded.segments = Vec::new(&f.env);
    front_loaded.segments.push_back(RateSegment {
        start_time: parent.start_time,
        end_time: boundary,
        allocation: first.stream.deposit,
        basis_seconds: boundary - parent.start_time,
    });
    refused(&front_loaded, &second);
    // Malformed segments: negative allocation, zero basis, too many.
    let mut negative = second.clone();
    negative.segments = Vec::new(&f.env);
    negative.segments.push_back(RateSegment {
        start_time: boundary,
        end_time: parent.end_time,
        allocation: -1,
        basis_seconds: parent.end_time - boundary,
    });
    refused(&first, &negative);
    let mut zero_basis = second.clone();
    zero_basis.segments = Vec::new(&f.env);
    zero_basis.segments.push_back(RateSegment {
        start_time: boundary,
        end_time: parent.end_time,
        allocation: second.stream.deposit,
        basis_seconds: 0,
    });
    refused(&first, &zero_basis);
    let mut too_many = second.clone();
    too_many.segments = Vec::new(&f.env);
    for _ in 0..33 {
        too_many.segments.push_back(RateSegment {
            start_time: boundary,
            end_time: parent.end_time,
            allocation: 0,
            basis_seconds: parent.end_time - boundary,
        });
    }
    refused(&first, &too_many);

    // A child ending before the parent would accelerate payout.
    let mut early = first.clone();
    early.stream.end_time = parent.end_time - 1;
    assert_eq!(
        code(split(&early, &second)),
        StreamError::InvalidLineageEndTime
    );

    // The planned payload applies, conserves escrow, and replays refuse.
    let ids = split(&first, &second).unwrap().unwrap();
    assert_eq!(ids.len(), 2);
    assert_eq!(f.core.get_stream(&id).status, StreamStatus::Cancelled);
    let child_deposits = f.core.get_stream(&ids.get(0).unwrap()).deposit
        + f.core.get_stream(&ids.get(1).unwrap()).deposit;
    assert_eq!(child_deposits, DEPOSIT);
    assert_eq!(f.contract_balance(), escrow);
    assert_eq!(code(split(&first, &second)), StreamError::StreamNotActive);
}

#[test]
fn lineage_split_refuses_cancelled_unknown_elapsed_and_encumbered() {
    let f = Fixture::setup_quiet();
    let cancelled = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let elapsed = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let encumbered = f.create_stream(DEPOSIT, 0, 30 * DAY, true);
    f.advance_time(DAY);
    f.core.mock_all_auths().cancel_stream(&f.sender, &cancelled);
    let core = direct(&f);
    let child = |stream_id: u64| {
        let parent = f.core.get_stream(&stream_id);
        planned_split(&f, &parent, f.ledger_time(), DEPOSIT / 10)
    };

    let (first, second) = child(cancelled);
    assert_eq!(
        code(core.mock_all_auths().try_admin_apply_lineage_split(
            &f.admin_id,
            &cancelled,
            &first,
            &second,
        )),
        StreamError::StreamNotActive
    );
    assert_eq!(
        code(core.mock_all_auths().try_admin_apply_lineage_split(
            &f.admin_id,
            &999,
            &first,
            &second,
        )),
        StreamError::StreamNotFound
    );

    // A pending ownership proposal encumbers the stream.
    let proposed = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.recipient, &encumbered, &proposed);
    let (first, second) = child(encumbered);
    assert_eq!(
        code(core.mock_all_auths().try_admin_apply_lineage_split(
            &f.admin_id,
            &encumbered,
            &first,
            &second,
        )),
        StreamError::StreamEncumbered
    );

    // Past the end there is no window left to split.
    f.advance_time(10 * DAY);
    let parent = f.core.get_stream(&elapsed);
    let (first, second) = planned_split(&f, &parent, parent.end_time - DAY, DEPOSIT / 10);
    assert_eq!(
        code(core.mock_all_auths().try_admin_apply_lineage_split(
            &f.admin_id,
            &elapsed,
            &first,
            &second,
        )),
        StreamError::LineageWindowElapsed
    );
}

#[test]
fn lineage_merge_payload_abuse_is_refused_by_core() {
    let f = Fixture::setup_quiet();
    let first_id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let second_id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let cancelled = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    // A stream to a different recipient is merge-incompatible.
    let stranger = Address::generate(&f.env);
    let now = f.ledger_time();
    let incompatible = f.core.mock_all_auths().create_stream(
        &f.sender,
        &stranger,
        &f.token,
        &DEPOSIT,
        &now,
        &(now + 10 * DAY),
        &true,
    );
    f.advance_time(3 * DAY);
    f.core.mock_all_auths().cancel_stream(&f.sender, &cancelled);
    let parent = f.core.get_stream(&first_id);
    let boundary = f.ledger_time();
    let escrow = f.contract_balance();
    let core = direct(&f);

    // The merged child the planner would emit for two identical
    // streams: both histories plus the combined remainder as tail.
    let accrued = DEPOSIT * 3 / 10;
    let mut segments = Vec::new(&f.env);
    for _ in 0..2 {
        segments.push_back(RateSegment {
            start_time: parent.start_time,
            end_time: boundary,
            allocation: DEPOSIT,
            basis_seconds: parent.end_time - parent.start_time,
        });
    }
    segments.push_back(RateSegment {
        start_time: boundary,
        end_time: parent.end_time,
        allocation: 2 * (DEPOSIT - accrued),
        basis_seconds: parent.end_time - boundary,
    });
    let mut merged_stream = parent.clone();
    merged_stream.deposit = 2 * DEPOSIT;
    let merged = LineageChild {
        stream: merged_stream,
        segments,
    };
    let merge = |a: u64, b: u64, child: &LineageChild| {
        core.mock_all_auths()
            .try_admin_apply_lineage_merge(&f.admin_id, &a, &b, child)
    };

    assert_eq!(
        code(merge(first_id, first_id, &merged)),
        StreamError::MergeSameStream
    );
    assert_eq!(
        code(merge(first_id, 999, &merged)),
        StreamError::StreamNotFound
    );
    assert_eq!(
        code(merge(first_id, cancelled, &merged)),
        StreamError::StreamNotActive
    );
    assert_eq!(
        code(merge(first_id, incompatible, &merged)),
        StreamError::MergeIncompatibleStreams
    );
    // Non-conserving and redirected merged children.
    let mut inflated = merged.clone();
    inflated.stream.deposit += 1;
    assert_eq!(
        code(merge(first_id, second_id, &inflated)),
        StreamError::MathOverflow
    );
    let mut redirected = merged.clone();
    redirected.stream.recipient = stranger.clone();
    assert_eq!(
        code(merge(first_id, second_id, &redirected)),
        StreamError::MathOverflow
    );
    // The merged window is exactly the earlier parent end.
    let mut stretched = merged.clone();
    stretched.stream.end_time = parent.end_time + DAY;
    assert_eq!(
        code(merge(first_id, second_id, &stretched)),
        StreamError::InvalidLineageEndTime
    );
    assert_eq!(f.core.get_stream(&first_id).status, StreamStatus::Active);
    assert_eq!(f.contract_balance(), escrow);

    // The planned payload applies once; replay refuses.
    let merged_id = merge(first_id, second_id, &merged).unwrap().unwrap();
    assert_eq!(f.core.get_stream(&merged_id).deposit, 2 * DEPOSIT);
    assert_eq!(f.core.get_stream(&first_id).status, StreamStatus::Cancelled);
    assert_eq!(
        f.core.get_stream(&second_id).status,
        StreamStatus::Cancelled
    );
    assert_eq!(f.contract_balance(), escrow);
    assert_eq!(
        code(merge(first_id, second_id, &merged)),
        StreamError::StreamNotActive
    );
}

#[test]
fn wiring_survives_upgrade_proposal_freeze_and_governor_rotation() {
    // The in-place Wasm upgrade itself is rehearsed in
    // `upgrade_rehearsal_test` (it needs the built artifacts); what
    // must hold here is that nothing short of that upgrade — a queued
    // or cancelled upgrade, a freeze cycle, a governor rotation —
    // repoints or clears the one-time wiring, and re-wiring stays
    // refused throughout.
    let f = Fixture::setup_quiet();
    let _id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    let hash = BytesN::from_array(&f.env, &[9u8; 32]);
    f.admin
        .mock_all_auths()
        .propose_upgrade(&f.governor, &hash, &MIN_UPGRADE_DELAY_SECONDS);
    f.admin.mock_all_auths().cancel_upgrade(&f.governor);

    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    f.admin.mock_all_auths().set_frozen(&f.governor, &false);

    let nominee = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .nominate_governor(&f.governor, &nominee);
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_governor(&nominee);
    assert_eq!(f.admin.governor(), nominee);
    assert_eq!(f.admin.core_contract(), f.core_id);

    // The same wired admin still applies actions for the new governor,
    // and the old governor no longer drives it.
    assert_eq!(
        code(f.admin.mock_all_auths().try_set_fee_bps(&f.governor, &5)),
        StreamError::NotGovernor
    );
    f.admin.mock_all_auths().set_fee_bps(&nominee, &5);
    assert_eq!(f.core.treasury_status(&f.token).fee_bps, 5);
    let replacement = f
        .env
        .register(StreamAdmin, (f.core_id.clone(), nominee.clone()));
    assert_eq!(
        code(
            f.core
                .mock_all_auths()
                .try_set_admin_contract(&nominee, &replacement)
        ),
        StreamError::GovernanceAlreadyInitialized
    );
}
