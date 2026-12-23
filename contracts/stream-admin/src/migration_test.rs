//! Restored emergency state-migration proof suite (issue #832, re-homed from
//! the pre-split core `migration_test.rs` deleted in #441).
//!
//! Drives the real core + admin pair: governance (which now lives in
//! `stream-admin`) opens the export and the import through
//! `GovernanceAction::BeginMigrationExport` / `BeginMigrationImport`, and the
//! core's migration entrypoints transport and prove the records.
#![cfg(test)]

use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
    Address, Bytes, BytesN, Env, Vec,
};

use streampay_contract::migration::{leaf_hash, merkle_root, record_key, record_value};
use streampay_contract::test_client::StreamingPaymentsClient as CoreClient;
use streampay_contract::{
    ExportPhase, ImportPhase, MigrationProof, MigrationRecord, StreamError, StreamPolicy,
    StreamStatus, StreamingPayments, Treasury, StreamFeeRecord,
};
use crate::governance::{GovernanceAction, DEFAULT_VETO_WINDOW_SECONDS};
use crate::test_client::StreamAdminClient;
use crate::StreamAdmin;

const DAY: u64 = 86_400;
const DEPOSIT: i128 = 100_000_000;

struct Pair {
    env: Env,
    token: Address,
    token2: Address,
    sender: Address,
    recipient: Address,
    governor: Address,
    signer_a: Address,
    signer_b: Address,
    source_core_id: Address,
    source_core: CoreClient<'static>,
    source_admin: StreamAdminClient<'static>,
    target_core_id: Address,
    target_core: CoreClient<'static>,
    target_admin: StreamAdminClient<'static>,
}

fn wire_instance(
    env: &Env,
    governor: &Address,
) -> (Address, CoreClient<'static>, StreamAdminClient<'static>) {
    let core_id = env.register(StreamingPayments, (governor.clone(),));
    let core = CoreClient::new(env, &core_id);
    let admin_id = env.register(StreamAdmin, (core_id.clone(), governor.clone()));
    let admin = StreamAdminClient::new(env, &admin_id);
    core.mock_all_auths().set_admin_contract(governor, &admin_id);
    (core_id, core, admin)
}

fn setup_pair() -> Pair {
    let mut env = Env::default();
    env.set_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let token2 = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let governor = Address::generate(&env);
    let signer_a = Address::generate(&env);
    let signer_b = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&sender, &(60 * DEPOSIT));
    StellarAssetClient::new(&env, &token2).mint(&sender, &(20 * DEPOSIT));

    let (source_core_id, source_core, source_admin) = wire_instance(&env, &governor);
    let (target_core_id, target_core, target_admin) = wire_instance(&env, &governor);

    StellarAssetClient::new(&env, &token).approve(
        &sender,
        &source_core_id,
        &(60 * DEPOSIT),
        &1_000_000u32,
    );
    StellarAssetClient::new(&env, &token2).approve(
        &sender,
        &source_core_id,
        &(20 * DEPOSIT),
        &1_000_000u32,
    );

    Pair {
        env,
        token,
        token2,
        sender,
        recipient,
        governor,
        signer_a,
        signer_b,
        source_core_id,
        source_core,
        source_admin,
        target_core_id,
        target_core,
        target_admin,
    }
}

impl Pair {
    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    fn advance(&self, seconds: u64) {
        self.env.ledger().with_mut(|li| li.timestamp += seconds);
    }

    fn bootstrap(&self, admin: &StreamAdminClient) {
        let mut signers = Vec::new(&self.env);
        signers.push_back(self.signer_a.clone());
        signers.push_back(self.signer_b.clone());
        admin.mock_all_auths().governance_bootstrap(
            &self.governor,
            &signers,
            &DEFAULT_VETO_WINDOW_SECONDS,
        );
    }

    /// Propose, collect both signatures, mature the veto window, and execute
    /// the action through the admin contract's governance timelock.
    fn execute_action(&self, admin: &StreamAdminClient, action: GovernanceAction) {
        let id = admin
            .mock_all_auths()
            .governance_propose(&self.signer_a, &action);
        admin.mock_all_auths().governance_sign(&self.signer_a, &id);
        admin.mock_all_auths().governance_sign(&self.signer_b, &id);
        self.advance(DEFAULT_VETO_WINDOW_SECONDS + 1);
        let executor = Address::generate(&self.env);
        admin
            .mock_all_auths()
            .governance_execute(&executor, &id);
    }

    fn create_stream(&self, deposit: i128, start_in: u64, duration: u64) -> u64 {
        let now = self.now();
        self.source_core.mock_all_auths().create_stream_with_oracle(
            &self.sender,
            &self.recipient,
            &self.token,
            &deposit,
            &(now + start_in),
            &(now + start_in + duration),
            &true,
            &false,
        )
    }

    fn create_stream_token2(&self, deposit: i128, start_in: u64, duration: u64) -> u64 {
        let now = self.now();
        self.source_core.mock_all_auths().create_stream_with_oracle(
            &self.sender,
            &self.recipient,
            &self.token2,
            &deposit,
            &(now + start_in),
            &(now + start_in + duration),
            &true,
            &false,
        )
    }

    fn policy(seed: i128) -> StreamPolicy {
        StreamPolicy {
            min_rate: 1,
            max_rate: 1_000_000,
            min_duration: 60,
            max_duration: 365 * DAY,
            min_deposit: seed,
        }
    }

    /// Populates the source with every core-record kind the split still
    /// migrates: active, paused, terminal and disputed streams, a non-native
    /// asset, per-stream fees, per-token treasury accounting and global plus
    /// per-asset policy.
    fn populate(&self) -> std::vec::Vec<MigrationRecord> {
        // Fees on, so stream creation produces Fee + Treasury state.
        self.source_admin
            .mock_all_auths()
            .set_fee_bps(&self.governor, &100);
        let s1 = self.create_stream(DEPOSIT, DAY, 10 * DAY);
        let s2 = self.create_stream(2 * DEPOSIT, DAY, 10 * DAY);
        let s3 = self.create_stream(3 * DEPOSIT, DAY, 10 * DAY);
        let s4 = self.create_stream(DEPOSIT, DAY, 10 * DAY);
        let s5 = self.create_stream_token2(DEPOSIT, DAY, 10 * DAY);

        // Accrue and partially withdraw from s1 so `withdrawn > 0`.
        self.advance(3 * DAY);
        self.source_core
            .mock_all_auths()
            .withdraw(&s1, &10_000_000);

        // An open dispute on s2 (bond escrowed by the recipient).
        StellarAssetClient::new(&self.env, &self.token).mint(&self.recipient, &(20 * DEPOSIT));
        StellarAssetClient::new(&self.env, &self.token).approve(
            &self.recipient,
            &self.source_core_id,
            &(20 * DEPOSIT),
            &1_000_000u32,
        );
        self.source_admin.mock_all_auths().raise_dispute(&s2);

        // A paused stream and a terminal (cancelled) stream.
        self.source_core
            .mock_all_auths()
            .pause_stream(&self.sender, &s3);
        self.source_core
            .mock_all_auths()
            .cancel_stream(&self.sender, &s4);

        // Global and per-asset stream policy.
        self.source_admin.mock_all_auths().set_stream_policy(
            &self.governor,
            &Option::<Address>::None,
            &Self::policy(1),
        );
        self.source_admin.mock_all_auths().set_stream_policy(
            &self.governor,
            &Some(self.token2.clone()),
            &Self::policy(2),
        );

        let c = self.source_core.mock_all_auths();
        let mut records = std::vec::Vec::new();
        for id in [s1, s2, s3, s4] {
            records.push(MigrationRecord::Stream(c.get_stream(&id)));
        }
        records.push(MigrationRecord::Stream(c.get_stream(&s5)));
        records.push(MigrationRecord::Dispute(c.get_dispute(&s2)));
        for id in [s1, s2, s3, s4] {
            let amount = c.stream_fee(&id);
            if amount > 0 {
                records.push(MigrationRecord::Fee(
                    id,
                    StreamFeeRecord {
                        token: self.token.clone(),
                        amount,
                    },
                ));
            }
        }
        let fee5 = c.stream_fee(&s5);
        if fee5 > 0 {
            records.push(MigrationRecord::Fee(
                s5,
                StreamFeeRecord {
                    token: self.token2.clone(),
                    amount: fee5,
                },
            ));
        }
        for token in [self.token.clone(), self.token2.clone()] {
            let status = c.treasury_status(&token);
            records.push(MigrationRecord::Treasury(
                token,
                Treasury {
                    charged_total: status.charged_total,
                    withdrawn_total: status.withdrawn_total,
                },
            ));
        }
        records.push(MigrationRecord::Policy(
            None,
            c.get_stream_policy(&Option::<Address>::None)
                .expect("global policy"),
        ));
        records.push(MigrationRecord::Policy(
            Some(self.token2.clone()),
            c.get_stream_policy(&Some(self.token2.clone()))
                .expect("per-asset policy"),
        ));
        sort_by_record_key(&self.env, &mut records);
        records
    }
}

fn bytes_lt(a: &Bytes, b: &Bytes) -> bool {
    let len = a.len().min(b.len());
    let mut i = 0u32;
    while i < len {
        let (x, y) = (a.get_unchecked(i), b.get_unchecked(i));
        if x != y {
            return x < y;
        }
        i += 1;
    }
    a.len() < b.len()
}

/// Canonical export order (the same ordering `migration::export_page` checks).
fn sort_by_record_key(env: &Env, records: &mut std::vec::Vec<MigrationRecord>) {
    records.sort_by(|a, b| {
        let (ka, kb) = (record_key(env, a), record_key(env, b));
        if bytes_lt(&ka, &kb) {
            std::cmp::Ordering::Less
        } else {
            std::cmp::Ordering::Greater
        }
    });
}

macro_rules! soroban_vec {
    ($env:expr, $items:expr) => {{
        let mut v = Vec::new($env);
        for item in $items {
            v.push_back(item.clone());
        }
        v
    }};
}

/// Siblings for `leaves[index]` under the promote-odd-node rule.
fn siblings_for(leaves: &[BytesN<32>], index: usize, env: &Env) -> std::vec::Vec<BytesN<32>> {
    let mut siblings = std::vec::Vec::new();
    let mut level = leaves.to_vec();
    let mut idx = index;
    while level.len() > 1 {
        if idx.is_multiple_of(2) {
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
                next.push(streampay_contract::migration::node_hash(
                    &env,
                    &level[i],
                    &level[i + 1],
                ));
            } else {
                next.push(level[i].clone());
            }
            i += 2;
        }
        level = next;
        idx /= 2;
    }
    siblings
}

fn page_proofs(
    env: &Env,
    records: &[MigrationRecord],
) -> (BytesN<32>, std::vec::Vec<MigrationProof>) {
    let leaves: std::vec::Vec<BytesN<32>> = records.iter().map(|r| leaf_hash(env, r)).collect();
    let root = merkle_root(env, &soroban_vec!(env, &leaves));
    let proofs = (0..leaves.len())
        .map(|i| MigrationProof {
            siblings: soroban_vec!(env, &siblings_for(&leaves, i, env)),
        })
        .collect();
    (root, proofs)
}

fn globals_record(p: &Pair) -> MigrationRecord {
    MigrationRecord::Globals(p.source_core.mock_all_auths().migration_globals())
}

/// Opens the export through admin governance, submits the pages, finalizes,
/// and returns the published root.
fn run_export(p: &Pair, records: &[MigrationRecord], page_size: usize) -> BytesN<32> {
    p.bootstrap(&p.source_admin);
    p.execute_action(
        &p.source_admin,
        GovernanceAction::BeginMigrationExport,
    );
    for chunk in records.chunks(page_size) {
        p.source_core
            .mock_all_auths()
            .migration_export_page(&soroban_vec!(&p.env, chunk));
    }
    p.source_core.mock_all_auths().migration_finalize_export()
}

fn all_page_roots(
    p: &Pair,
    records: &[MigrationRecord],
    page_size: usize,
) -> std::vec::Vec<BytesN<32>> {
    let c = p.source_core.mock_all_auths();
    let session = c.migration_export().expect("export session");
    let mut roots = std::vec::Vec::new();
    roots.push(c.migration_page_root(&0).expect("page zero root"));
    for (index, chunk) in records.chunks(page_size).enumerate() {
        let page = index as u32 + 1;
        let (root, _) = page_proofs(&p.env, chunk);
        assert_eq!(Some(root.clone()), c.migration_page_root(&page));
        roots.push(root);
    }
    assert_eq!(roots.len() as u32, session.pages);
    roots
}

/// Opens the import on the target through admin governance and returns the
/// committed root.
fn begin_import(p: &Pair) -> BytesN<32> {
    p.bootstrap(&p.target_admin);
    p.execute_action(
        &p.target_admin,
        GovernanceAction::BeginMigrationImport(p.source_core_id.clone()),
    );
    p.target_core
        .mock_all_auths()
        .migration_import()
        .expect("import session")
        .root
}

fn import_page(p: &Pair, page: u32, records: &[MigrationRecord], page_roots: &[BytesN<32>]) {
    let (page_root, proofs) = page_proofs(&p.env, records);
    assert_eq!(&page_root, &page_roots[page as usize], "page root drift");
    let page_siblings = siblings_for(page_roots, page as usize, &p.env);
    p.target_core.mock_all_auths().migration_import_page(
        &page,
        &soroban_vec!(&p.env, &page_siblings),
        &soroban_vec!(&p.env, records),
        &soroban_vec!(&p.env, &proofs),
    );
}

/// Runs a complete export → import round-trip and returns (records, session).
fn round_trip(p: &Pair, records: &[MigrationRecord], page_size: usize) -> ImportPhase {
    let root = run_export(p, records, page_size);
    let page_roots = all_page_roots(p, records, page_size);
    let committed = begin_import(p);
    assert_eq!(committed, root);
    // Pages out of order: last page first, then page zero, then the rest.
    let chunks: std::vec::Vec<&[MigrationRecord]> = records.chunks(page_size).collect();
    for (index, chunk) in chunks.iter().enumerate().rev() {
        import_page(p, index as u32 + 1, chunk, &page_roots);
    }
    import_page(p, 0, &[globals_record(p)], &page_roots);
    p.target_core.mock_all_auths().migration_finalize_import();
    p.target_core
        .mock_all_auths()
        .migration_import()
        .expect("import session")
        .phase
}

#[test]
fn export_import_round_trip_replays_state() {
    let p = setup_pair();
    let records = p.populate();
    assert!(records.len() >= 10, "populated snapshot carries many records");
    let root = run_export(&p, &records, 4);
    let page_roots = all_page_roots(&p, &records, 4);

    let source = p.source_core.mock_all_auths();
    let session = source.migration_export().expect("session");
    assert_eq!(session.phase, ExportPhase::Exported);
    assert_eq!(session.root, Some(root.clone()));
    assert!(source.is_frozen(), "source must stay frozen after export");

    let committed = begin_import(&p);
    assert_eq!(committed, root);

    // Import every page in out-of-order fashion (last first, page zero last).
    let chunks: std::vec::Vec<&[MigrationRecord]> = records.chunks(4).collect();
    for (index, chunk) in chunks.iter().enumerate().rev() {
        import_page(&p, index as u32 + 1, chunk, &page_roots);
    }
    import_page(&p, 0, &[globals_record(&p)], &page_roots);
    p.target_core.mock_all_auths().migration_finalize_import();

    let import = p.target_core.mock_all_auths().migration_import().expect("import session");
    assert_eq!(import.phase, ImportPhase::Imported);
    assert_eq!(import.records_done, import.records);
    assert_eq!(import.value_done, import.total_value);
    assert_eq!(import.total_value, session.total_value);
    assert!(import.total_value > 0, "snapshot must carry real escrow value");

    let target = p.target_core.mock_all_auths();
    for record in &records {
        match record {
            MigrationRecord::Stream(s) => {
                let landed = target.get_stream(&s.id);
                assert_eq!(landed, *s);
                assert_eq!(landed, source.get_stream(&s.id));
                // Conservation of deposit/withdrawn/refundable per stream.
                assert_eq!(landed.deposit, s.deposit);
                assert_eq!(landed.withdrawn, s.withdrawn);
                assert_eq!(landed.deposit - landed.withdrawn, s.deposit - s.withdrawn);
            }
            MigrationRecord::Dispute(d) => {
                assert_eq!(target.get_dispute(&d.stream_id), *d);
            }
            MigrationRecord::Fee(id, fee) => {
                assert_eq!(target.stream_fee(id), fee.amount);
                assert_eq!(target.stream_fee(id), source.stream_fee(id));
            }
            MigrationRecord::Treasury(token, t) => {
                assert_eq!(target.treasury_status(token), source.treasury_status(token));
                let status = target.treasury_status(token);
                assert_eq!(status.charged_total, t.charged_total);
                assert_eq!(status.withdrawn_total, t.withdrawn_total);
            }
            MigrationRecord::Policy(token, policy) => {
                assert_eq!(target.get_stream_policy(token), Some(policy.clone()));
            }
            MigrationRecord::Globals(_) | MigrationRecord::Intent(_) | MigrationRecord::Sponsor(_, _) => {
                unreachable!("globals is page zero; intents/sponsors are admin state")
            }
        }
    }
    // Globals landed: counters and fee policy continue where the source left off.
    assert_eq!(target.total_streams(), source.total_streams());
    assert_eq!(
        target.treasury_status(&p.token).fee_bps,
        source.treasury_status(&p.token).fee_bps
    );
    assert!(target.is_frozen(), "target stays frozen until unfrozen");
}

#[test]
fn tampered_record_fails_its_proof() {
    let cases: [(&str, fn(&Env, &mut MigrationRecord)); 3] = [
        ("amount", |_env, record| {
            if let MigrationRecord::Stream(s) = record {
                s.deposit += 1;
            } else {
                panic!("expected a stream record");
            }
        }),
        ("recipient", |env, record| {
            if let MigrationRecord::Stream(s) = record {
                s.recipient = Address::generate(env);
            } else {
                panic!("expected a stream record");
            }
        }),
        ("stream id", |_env, record| {
            if let MigrationRecord::Stream(s) = record {
                s.id += 1000;
            } else {
                panic!("expected a stream record");
            }
        }),
    ];

    for (label, tamper) in cases {
        let p = setup_pair();
        let records = p.populate();
        run_export(&p, &records, 32);
        let page_roots = all_page_roots(&p, &records, 32);
        begin_import(&p);
        import_page(&p, 0, &[globals_record(&p)], &page_roots);

        let mut tampered = records.clone();
        let (_root, proofs) = page_proofs(&p.env, &records);
        tamper(&p.env, &mut tampered[0]);
        let page_siblings = siblings_for(&page_roots, 1, &p.env);
        let err = p
            .target_core
            .mock_all_auths()
            .try_migration_import_page(
                &1,
                &soroban_vec!(&p.env, &page_siblings),
                &soroban_vec!(&p.env, &tampered),
                &soroban_vec!(&p.env, &proofs),
            )
            .expect_err("tampered page must be refused")
            .unwrap();
        assert_eq!(err, StreamError::MigrationProofInvalid, "tamper of {label}");
    }
}

#[test]
fn truncated_page_and_omitted_record_are_rejected() {
    let p = setup_pair();
    let records = p.populate();
    run_export(&p, &records, 32);
    let page_roots = all_page_roots(&p, &records, 32);
    begin_import(&p);
    import_page(&p, 0, &[globals_record(&p)], &page_roots);

    // Omit the last record and recompute proofs for the shorter page: the
    // page root no longer matches the source's published page root.
    let truncated = &records[..records.len() - 1];
    let (trunc_root, trunc_proofs) = page_proofs(&p.env, truncated);
    assert_ne!(trunc_root, page_roots[1]);
    let page_siblings = siblings_for(&page_roots, 1, &p.env);
    let err = p
        .target_core
        .mock_all_auths()
        .try_migration_import_page(
            &1,
            &soroban_vec!(&p.env, &page_siblings),
            &soroban_vec!(&p.env, truncated),
            &soroban_vec!(&p.env, &trunc_proofs),
        )
        .expect_err("truncated page must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationProofInvalid);
}

#[test]
fn partial_import_cannot_finalize_and_can_be_retried_to_completion() {
    let p = setup_pair();
    let records = p.populate();
    run_export(&p, &records, 4);
    let page_roots = all_page_roots(&p, &records, 4);
    begin_import(&p);
    import_page(&p, 0, &[globals_record(&p)], &page_roots);

    let err = p
        .target_core
        .mock_all_auths()
        .try_migration_finalize_import()
        .expect_err("partial import must not finalize")
        .unwrap();
    assert_eq!(err, StreamError::MigrationImportIncomplete);

    // A partially-completed import retried: re-submitting the already-landed
    // page is refused, and the remaining pages complete cleanly.
    let globals = [globals_record(&p)];
    let (_, proofs) = page_proofs(&p.env, &globals);
    let siblings = siblings_for(&page_roots, 0, &p.env);
    let replay = p
        .target_core
        .mock_all_auths()
        .try_migration_import_page(
            &0,
            &soroban_vec!(&p.env, &siblings),
            &soroban_vec!(&p.env, &globals),
            &soroban_vec!(&p.env, &proofs),
        )
        .expect_err("retried page must be refused")
        .unwrap();
    assert_eq!(replay, StreamError::MigrationPageAlreadyImported);

    for (index, chunk) in records.chunks(4).enumerate() {
        import_page(&p, index as u32 + 1, chunk, &page_roots);
    }
    p.target_core.mock_all_auths().migration_finalize_import();
    assert_eq!(
        p.target_core.mock_all_auths().migration_import().unwrap().phase,
        ImportPhase::Imported
    );
}

#[test]
fn imported_page_cannot_be_replayed() {
    let p = setup_pair();
    let records = p.populate();
    run_export(&p, &records, 4);
    let page_roots = all_page_roots(&p, &records, 4);
    begin_import(&p);
    import_page(&p, 0, &[globals_record(&p)], &page_roots);

    let globals = [globals_record(&p)];
    let (page_root, proofs) = page_proofs(&p.env, &globals);
    assert_eq!(page_root, page_roots[0]);
    let page_siblings = siblings_for(&page_roots, 0, &p.env);
    let err = p
        .target_core
        .mock_all_auths()
        .try_migration_import_page(
            &0,
            &soroban_vec!(&p.env, &page_siblings),
            &soroban_vec!(&p.env, &globals),
            &soroban_vec!(&p.env, &proofs),
        )
        .expect_err("page replay must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationPageAlreadyImported);
}

#[test]
fn consumed_root_cannot_be_imported_twice() {
    let p = setup_pair();
    let records = p.populate();
    run_export(&p, &records, 32);
    let page_roots = all_page_roots(&p, &records, 32);
    begin_import(&p);
    import_page(&p, 0, &[globals_record(&p)], &page_roots);
    import_page(&p, 1, &records, &page_roots);
    p.target_core.mock_all_auths().migration_finalize_import();

    // A second governance-approved import of the same root is refused.
    let proposal = p.target_admin.mock_all_auths().governance_propose(
        &p.signer_a,
        &GovernanceAction::BeginMigrationImport(p.source_core_id.clone()),
    );
    p.target_admin.mock_all_auths().governance_sign(&p.signer_a, &proposal);
    p.target_admin.mock_all_auths().governance_sign(&p.signer_b, &proposal);
    p.advance(DEFAULT_VETO_WINDOW_SECONDS + 1);
    let executor = Address::generate(&p.env);
    let err = p
        .target_admin
        .mock_all_auths()
        .try_governance_execute(&executor, &proposal)
        .expect_err("second import of the same root must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationRootConsumed);
    let err = p
        .target_core
        .mock_all_auths()
        .try_migration_import_page(
            &0,
            &soroban_vec!(&p.env, &siblings_for(&page_roots, 0, &p.env)),
            &soroban_vec!(&p.env, &[globals_record(&p)]),
            &soroban_vec!(&p.env, &page_proofs(&p.env, &[globals_record(&p)]).1),
        )
        .expect_err("page after finalization must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationSessionActive);
}

#[test]
fn cross_export_proof_and_wrong_page_siblings_are_rejected() {
    let p = setup_pair();
    let records = p.populate();
    run_export(&p, &records, 4);
    let page_roots = all_page_roots(&p, &records, 4);
    begin_import(&p);
    import_page(&p, 0, &[globals_record(&p)], &page_roots);

    // Proofs from a different page (cross-export) fail the per-record proof.
    let mut proofs_for_page_two = page_proofs(&p.env, records.chunks(4).nth(1).unwrap()).1;
    proofs_for_page_two.insert(0, MigrationProof {
        siblings: soroban_vec!(&p.env, &siblings_for(&page_roots, 1, &p.env)),
    });
    let page_one_records = records.chunks(4).nth(0).unwrap();
    let page_siblings_one = siblings_for(&page_roots, 1, &p.env);
    let err = p
        .target_core
        .mock_all_auths()
        .try_migration_import_page(
            &1,
            &soroban_vec!(&p.env, &page_siblings_one),
            &soroban_vec!(&p.env, page_one_records),
            &soroban_vec!(&p.env, &proofs_for_page_two[..page_one_records.len()]),
        )
        .expect_err("wrong proofs must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationProofInvalid);

    // Page siblings that do not bind the source page root to the committed root.
    let page_two_records = records.chunks(4).nth(1).unwrap();
    let (_, page_two_proofs) = page_proofs(&p.env, page_two_records);
    let wrong_siblings = siblings_for(&page_roots, 0, &p.env);
    let err = p
        .target_core
        .mock_all_auths()
        .try_migration_import_page(
            &2,
            &soroban_vec!(&p.env, &wrong_siblings),
            &soroban_vec!(&p.env, page_two_records),
            &soroban_vec!(&p.env, &page_two_proofs),
        )
        .expect_err("wrong page siblings must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationRootMismatch);
}

#[test]
fn export_rejects_fabricated_and_out_of_order_records() {
    let p = setup_pair();
    let records = p.populate();
    p.bootstrap(&p.source_admin);
    p.execute_action(&p.source_admin, GovernanceAction::BeginMigrationExport);
    let c = p.source_core.mock_all_auths();

    // Fabricated: a stream record whose deposit does not match storage.
    let mut fake = records.clone();
    if let MigrationRecord::Stream(s) = &mut fake[0] {
        s.deposit += 1;
    }
    let err = c
        .try_migration_export_page(&soroban_vec!(&p.env, &fake[..1]))
        .expect_err("fabricated record must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationRecordMismatch);

    // Out of order: the second record before the first.
    let err = c
        .try_migration_export_page(&soroban_vec!(
            &p.env,
            &[records[1].clone(), records[0].clone()]
        ))
        .expect_err("out-of-order page must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationExportOrderViolation);

    // An unsupported record kind (Intent moved to admin) is refused rather
    // than silently accepted.
    let intent_like = MigrationRecord::Intent(streampay_types::ScheduledIntent {
        id: 1,
        sender: p.sender.clone(),
        recipient: p.recipient.clone(),
        token: p.token.clone(),
        deposit: DEPOSIT,
        start_time: 0,
        end_time: DAY,
        cancelable: false,
        interval: 0,
        occurrences_total: 1,
        occurrences_remaining: 1,
        fee_budget: 0,
        execute_after: 0,
        expires_at: DAY,
        params_hash: BytesN::from_array(&p.env, &[0u8; 32]),
        status: streampay_types::IntentStatus::Pending,
    });
    let err = c
        .try_migration_export_page(&soroban_vec!(&p.env, &[intent_like]))
        .expect_err("intent records are refused after the split")
        .unwrap();
    assert_eq!(err, StreamError::MigrationRecordMismatch);
}

#[test]
fn begin_import_rejects_unfinalized_source_and_non_fresh_target() {
    let p = setup_pair();
    let _records = p.populate();
    p.bootstrap(&p.source_admin);
    p.execute_action(&p.source_admin, GovernanceAction::BeginMigrationExport);

    // Target governance is bootstrapped; source export is begun but not finalized.
    p.bootstrap(&p.target_admin);
    let id = p
        .target_admin
        .mock_all_auths()
        .governance_propose(
            &p.signer_a,
            &GovernanceAction::BeginMigrationImport(p.source_core_id.clone()),
        );
    p.target_admin.mock_all_auths().governance_sign(&p.signer_a, &id);
    p.target_admin.mock_all_auths().governance_sign(&p.signer_b, &id);
    p.advance(DEFAULT_VETO_WINDOW_SECONDS + 1);
    let executor = Address::generate(&p.env);
    let err = p
        .target_admin
        .mock_all_auths()
        .try_governance_execute(&executor, &id)
        .expect_err("unfinalized source must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationSourceNotFinalized);

    // Non-fresh target: a fresh pair whose target already holds a stream.
    let p2 = setup_pair();
    let _records2 = p2.populate();
    run_export(&p2, &_records2, 32);
    p2.bootstrap(&p2.target_admin);
    let now = p2.now();
    StellarAssetClient::new(&p2.env, &p2.token).approve(
        &p2.sender,
        &p2.target_core_id,
        &(10 * DEPOSIT),
        &1_000_000u32,
    );
    p2.target_core.mock_all_auths().create_stream_with_oracle(
        &p2.sender,
        &p2.recipient,
        &p2.token,
        &DEPOSIT,
        &(now + DAY),
        &(now + 2 * DAY),
        &false,
        &false,
    );
    let id = p2.target_admin.mock_all_auths().governance_propose(
        &p2.signer_a,
        &GovernanceAction::BeginMigrationImport(p2.source_core_id.clone()),
    );
    p2.target_admin.mock_all_auths().governance_sign(&p2.signer_a, &id);
    p2.target_admin.mock_all_auths().governance_sign(&p2.signer_b, &id);
    p2.advance(DEFAULT_VETO_WINDOW_SECONDS + 1);
    let executor2 = Address::generate(&p2.env);
    let err = p2
        .target_admin
        .mock_all_auths()
        .try_governance_execute(&executor2, &id)
        .expect_err("non-fresh target must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationTargetNotFresh);
}

#[test]
fn export_freezes_the_source() {
    let p = setup_pair();
    let _records = p.populate();
    p.bootstrap(&p.source_admin);
    p.execute_action(&p.source_admin, GovernanceAction::BeginMigrationExport);
    let c = p.source_core.mock_all_auths();
    assert!(c.is_frozen());
    let now = p.now();
    let err = c
        .try_create_stream(
            &p.sender,
            &p.recipient,
            &p.token,
            &DEPOSIT,
            &(now + DAY),
            &(now + 2 * DAY),
            &false,
        )
        .expect_err("frozen source must reject user traffic")
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
}

#[test]
fn governance_timelock_gates_migration_and_unauthorized_attempts_are_rejected() {
    let p = setup_pair();
    let _records = p.populate();

    // Direct core entrypoints are closed once the admin is wired.
    let err = p
        .source_core
        .mock_all_auths()
        .try_migration_begin_export(&p.governor)
        .expect_err("direct begin must be closed under the wired admin")
        .unwrap();
    assert_eq!(err, StreamError::GovernanceTimelockRequired);
    let err = p
        .target_core
        .mock_all_auths()
        .try_migration_begin_import(&p.governor, &p.source_core_id)
        .expect_err("direct import must be closed under the wired admin")
        .unwrap();
    assert_eq!(err, StreamError::GovernanceTimelockRequired);

    // A non-signer cannot even propose the migration action.
    p.bootstrap(&p.source_admin);
    let stranger = Address::generate(&p.env);
    let err = p
        .source_admin
        .mock_all_auths()
        .try_governance_propose(&stranger, &GovernanceAction::BeginMigrationExport)
        .expect_err("non-signer proposal must be refused")
        .unwrap();
    assert_eq!(err, StreamError::NotGovernanceSigner);

    // Propose, one signature, mature: execution still needs two keys.
    let id = p
        .source_admin
        .mock_all_auths()
        .governance_propose(&p.signer_a, &GovernanceAction::BeginMigrationExport);
    p.source_admin.mock_all_auths().governance_sign(&p.signer_a, &id);
    p.advance(DEFAULT_VETO_WINDOW_SECONDS + 1);
    let executor = Address::generate(&p.env);
    let err = p
        .source_admin
        .mock_all_auths()
        .try_governance_execute(&executor, &id)
        .expect_err("one signature must not execute governance")
        .unwrap();
    assert_eq!(err, StreamError::GovernanceSignaturesInsufficient);

    // Two distinct signatures execute, opening the export frozen.
    p.source_admin.mock_all_auths().governance_sign(&p.signer_b, &id);
    p.source_admin
        .mock_all_auths()
        .governance_execute(&executor, &id);
    let session = p
        .source_core
        .mock_all_auths()
        .migration_export()
        .expect("export session");
    assert_eq!(session.phase, ExportPhase::Exporting);
    assert!(p.source_core.mock_all_auths().is_frozen());

    // Executing the same proposal again is refused.
    let err = p
        .source_admin
        .mock_all_auths()
        .try_governance_execute(&executor, &id)
        .expect_err("proposal replay must be refused")
        .unwrap();
    assert_eq!(err, StreamError::GovernanceAlreadyExecuted);
}

#[test]
fn empty_state_exports_and_imports() {
    let p = setup_pair();
    let records: std::vec::Vec<MigrationRecord> = std::vec::Vec::new();
    let phase = round_trip(&p, &records, 4);
    assert_eq!(phase, ImportPhase::Imported);
    let target = p.target_core.mock_all_auths();
    let import = target.migration_import().expect("import session");
    assert_eq!(import.records, 1, "only the globals record");
    assert_eq!(import.total_value, 0);
    assert_eq!(target.total_streams(), 0);
}

#[test]
fn single_and_many_stream_exports_cover_proof_depth_boundaries() {
    // Single record page (proof depth 0).
    let p = setup_pair();
    let one = p.populate();
    let single = [one
        .iter()
        .find(|r| matches!(r, MigrationRecord::Stream(_)))
        .expect("a stream record")
        .clone()];
    let root = run_export(&p, &single, 32);
    let page_roots = all_page_roots(&p, &single, 32);
    let committed = begin_import(&p);
    assert_eq!(committed, root);
    import_page(&p, 0, &[globals_record(&p)], &page_roots);
    import_page(&p, 1, &single, &page_roots);
    p.target_core.mock_all_auths().migration_finalize_import();
    assert_eq!(
        p.target_core.mock_all_auths().migration_import().unwrap().phase,
        ImportPhase::Imported
    );

    // Many records split across small pages (odd-sized levels promote).
    let p2 = setup_pair();
    let mut records = std::vec::Vec::new();
    let c = p2.source_core.mock_all_auths();
    for _ in 0..7 {
        let id = p2.create_stream(DEPOSIT, DAY, 10 * DAY);
        records.push(MigrationRecord::Stream(c.get_stream(&id)));
    }
    sort_by_record_key(&p2.env, &mut records);
    assert_eq!(round_trip(&p2, &records, 2), ImportPhase::Imported);
    for record in &records {
        if let MigrationRecord::Stream(s) = record {
            assert_eq!(p2.target_core.mock_all_auths().get_stream(&s.id), *s);
        }
    }
}

#[test]
fn conservation_holds_over_randomized_state() {
    let mut seed = 0x832d_2026u64;
    let mut next = move || {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) as u32
    };

    let p = setup_pair();
    let c = p.source_core.mock_all_auths();
    let mut records = std::vec::Vec::new();
    for i in 0..10 {
        let deposit = (100_000 + (next() % 900_000) as i128) * 100;
        let id = p.create_stream(deposit, DAY, 30 * DAY);
        if i % 3 == 0 {
            p.advance(5 * DAY);
            let accrued = c.available(&id);
            let claim = accrued / 2;
            if claim >= streampay_contract::MIN_CLAIM_AMOUNT {
                c.withdraw(&id, &claim);
            }
        }
        records.push(MigrationRecord::Stream(c.get_stream(&id)));
    }
    sort_by_record_key(&p.env, &mut records);
    let expected_value: i128 = records
        .iter()
        .map(|r| record_value(r).expect("value"))
        .sum();
    assert!(expected_value > 0);

    run_export(&p, &records, 3);
    let page_roots = all_page_roots(&p, &records, 3);
    begin_import(&p);
    import_page(&p, 0, &[globals_record(&p)], &page_roots);
    for (n, chunk) in records.chunks(3).enumerate() {
        import_page(&p, (n + 1) as u32, chunk, &page_roots);
    }
    p.target_core.mock_all_auths().migration_finalize_import();

    let target = p.target_core.mock_all_auths();
    let import = target.migration_import().expect("import session");
    assert_eq!(import.total_value, expected_value);
    assert_eq!(import.value_done, expected_value);
    for record in &records {
        if let MigrationRecord::Stream(s) = record {
            let landed = target.get_stream(&s.id);
            assert_eq!(landed.deposit, s.deposit);
            assert_eq!(landed.withdrawn, s.withdrawn);
            assert_eq!(landed.status, StreamStatus::Active);
        }
    }
}
