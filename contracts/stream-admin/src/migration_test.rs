//! Emergency migration export/import proof suite (issue #832).
//!
//! Restores `migration_test.rs` (664 lines, 10 tests) deleted in the #441
//! split (`50b10cfd`), re-homed here because beginning an export/import is
//! now a governance action on this contract: every test drives a real
//! source core+admin pair and a real target core+admin pair, begins
//! export/import through executed governance proposals, and moves the
//! snapshot through the core migration entrypoints.
//!
//! Deleted -> restored mapping:
//!
//! | Deleted test | Restored as |
//! |---|---|
//! | `export_import_round_trip_replays_state` | same name, plus terminal/paused/disputed/non-native records |
//! | `tampered_record_fails_its_proof` | same name, extended to amount/recipient/id tampering |
//! | `partial_import_cannot_finalize` | same name, plus truncation/omission and partial retry |
//! | `imported_page_cannot_be_replayed` | same name |
//! | `consumed_root_cannot_be_imported_twice` | same name |
//! | `export_rejects_fabricated_and_out_of_order_records` | same name, plus intent/sponsor split refusal |
//! | `begin_import_rejects_unfinalized_source_and_non_fresh_target` | same name |
//! | `export_freezes_the_source` | same name |
//! | `governance_timelock_gates_begin_export` | `governance_gates_migration_begins_and_rejects_unauthorized` |
//! | `conservation_holds_over_randomized_state` | same name, exact per-token conservation |
//! | — (new) | `empty_single_and_many_record_migrations`, `merkle_proof_verifies_per_record`, `import_into_populated_target_is_rejected` |
//!
//! Split limitations pinned here rather than silently dropped: scheduled
//! intent and sponsor records live in this contract since the split and
//! the core export refuses them (`MigrationRecordMismatch`); a paused
//! stream's pause point is not part of the stream record and does not
//! travel. Token custody does not move with the records either — the
//! conservation total is the amount operations must transfer.
//!
//! Hash helpers (`leaf_hash`, `node_hash`, `merkle_root`, `merkle_verify`,
//! `record_key`, `record_value`) are reached through the core crate's
//! `testutils`-gated module exposure; nothing here is in the Wasm build.

#![cfg(test)]

use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
    Address, BytesN, Env, Vec,
};

use streampay_contract::migration::{
    leaf_hash, merkle_root, merkle_verify, node_hash, record_key, record_value,
};
use streampay_contract::test_client::StreamingPaymentsClient as CoreClient;
use streampay_contract::{
    ExportPhase, ImportPhase, MigrationProof, MigrationRecord, StreamError, StreamingPayments,
};
use streampay_types::{StreamPolicy, StreamStatus};

use crate::test_client::StreamAdminClient as AdminClient;
use crate::{GovernanceAction, StreamAdmin};

const DAY: u64 = 86_400;
const DEPOSIT: i128 = 100_000_000;

/// One deployed core+admin pair.
struct Instance {
    core: CoreClient<'static>,
    admin: AdminClient<'static>,
    core_id: Address,
    #[allow(dead_code)]
    admin_id: Address,
}

struct Pair {
    env: Env,
    token: Address,
    token2: Address,
    sender: Address,
    recipient: Address,
    governor: Address,
    signer_a: Address,
    signer_b: Address,
    source: Instance,
    target: Instance,
}

fn deploy_instance(env: &Env, governor: &Address) -> Instance {
    let core_id = env.register(StreamingPayments, (governor.clone(),));
    let core = CoreClient::new(env, &core_id);
    let admin_id = env.register(StreamAdmin, (core_id.clone(), governor.clone()));
    let admin = AdminClient::new(env, &admin_id);
    core.mock_all_auths()
        .set_admin_contract(governor, &admin_id);
    Instance {
        core,
        admin,
        core_id,
        admin_id,
    }
}

fn setup_pair() -> Pair {
    let mut env = Env::default();
    env.set_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token = sac.address();
    // A second, non-native asset (its own SAC) for the multi-token cases.
    let sac2 = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token2 = sac2.address();
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let governor = Address::generate(&env);
    let signer_a = Address::generate(&env);
    let signer_b = Address::generate(&env);

    let source = deploy_instance(&env, &governor);
    let target = deploy_instance(&env, &governor);

    for asset in [&token, &token2] {
        StellarAssetClient::new(&env, asset).mint(&sender, &(200 * DEPOSIT));
        StellarAssetClient::new(&env, asset).approve(
            &sender,
            &source.core_id,
            &(200 * DEPOSIT),
            &1_000_000u32,
        );
        StellarAssetClient::new(&env, asset).mint(&recipient, &(20 * DEPOSIT));
        StellarAssetClient::new(&env, asset).approve(
            &recipient,
            &source.core_id,
            &(20 * DEPOSIT),
            &1_000_000u32,
        );
    }

    Pair {
        env,
        token,
        token2,
        sender,
        recipient,
        governor,
        signer_a,
        signer_b,
        source,
        target,
    }
}

impl Pair {
    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    fn advance(&self, seconds: u64) {
        self.env.ledger().with_mut(|li| li.timestamp += seconds);
    }

    fn create_stream(&self, token: &Address, deposit: i128, start_in: u64, duration: u64) -> u64 {
        let now = self.now();
        self.source.core.mock_all_auths().create_stream_with_oracle(
            &self.sender,
            &self.recipient,
            token,
            &deposit,
            &(now + start_in),
            &(now + start_in + duration),
            &true,
            &false,
        )
    }

    fn bootstrap(&self, inst: &Instance) {
        if inst.admin.governance_is_initialized() {
            return;
        }
        let mut signers = Vec::new(&self.env);
        signers.push_back(self.signer_a.clone());
        signers.push_back(self.signer_b.clone());
        inst.admin.mock_all_auths().governance_bootstrap(
            &self.governor,
            &signers,
            &crate::DEFAULT_VETO_WINDOW_SECONDS,
        );
    }

    /// Proposes, signs with both keys, matures, and executes `action` on
    /// `inst`'s admin contract.
    fn governance_execute(
        &self,
        inst: &Instance,
        action: GovernanceAction,
    ) -> Result<(), StreamError> {
        self.bootstrap(inst);
        let id = inst
            .admin
            .mock_all_auths()
            .governance_propose(&self.signer_a, &action);
        inst.admin
            .mock_all_auths()
            .governance_sign(&self.signer_a, &id);
        inst.admin
            .mock_all_auths()
            .governance_sign(&self.signer_b, &id);
        self.advance(crate::DEFAULT_VETO_WINDOW_SECONDS + 1);
        match inst
            .admin
            .mock_all_auths()
            .try_governance_execute(&self.governor, &id)
        {
            Ok(Ok(())) => Ok(()),
            Err(Ok(e)) => Err(e),
            other => panic!("governance_execute host failure: {other:?}"),
        }
    }

    fn begin_export(&self) -> Result<(), StreamError> {
        self.governance_execute(&self.source, GovernanceAction::BeginMigrationExport)
    }

    fn begin_import(&self) -> Result<(), StreamError> {
        self.governance_execute(
            &self.target,
            GovernanceAction::BeginMigrationImport(self.source.core_id.clone()),
        )
    }

    /// Populates the source with one of every migratable record kind and
    /// returns the records in canonical export order.
    fn populate(&self) -> std::vec::Vec<MigrationRecord> {
        let core = self.source.core.mock_all_auths();
        let admin = self.source.admin.mock_all_auths();
        // A fee rate first, so creation produces fee + treasury state.
        admin.set_fee_bps(&self.governor, &100);

        let s1 = self.create_stream(&self.token, DEPOSIT, DAY, 10 * DAY);
        let s2 = self.create_stream(&self.token, 2 * DEPOSIT, DAY, 10 * DAY);
        let s3 = self.create_stream(&self.token, 3 * DEPOSIT, DAY, 10 * DAY);
        let s4 = self.create_stream(&self.token, DEPOSIT, DAY, 10 * DAY);
        let s5 = self.create_stream(&self.token, DEPOSIT, 0, DAY);
        let s6 = self.create_stream(&self.token2, 2 * DEPOSIT, DAY, 10 * DAY);

        self.advance(3 * DAY);
        // s1: partially withdrawn. s5: fully withdrawn -> Depleted.
        core.withdraw(&s1, &10_000_000);
        core.withdraw_max(&s5);
        // s2: open dispute (bond escrowed by the recipient).
        admin.raise_dispute(&s2);
        // s3: paused. s4: cancelled (terminal).
        core.pause_stream(&self.sender, &s3);
        core.cancel_stream(&self.sender, &s4);

        // Policies last, so their floors cannot refuse the creates above.
        admin.set_stream_policy(
            &self.governor,
            &Option::<Address>::None,
            &StreamPolicy {
                min_rate: 1,
                max_rate: 1_000_000,
                min_duration: 60,
                max_duration: 365 * DAY,
                min_deposit: 1,
            },
        );
        admin.set_stream_policy(
            &self.governor,
            &Some(self.token.clone()),
            &StreamPolicy {
                min_rate: 1,
                max_rate: 2_000_000,
                min_duration: 60,
                max_duration: 365 * DAY,
                min_deposit: 1,
            },
        );

        let mut records = std::vec::Vec::new();
        for id in [s1, s2, s3, s4, s5, s6] {
            records.push(MigrationRecord::Stream(core.get_stream(&id)));
        }
        records.push(MigrationRecord::Dispute(core.get_dispute(&s2)));
        for id in [s1, s2, s3, s4, s5, s6] {
            let fee = self.env.as_contract(&self.source.core_id, || {
                streampay_contract::treasury::get_stream_fee_record(&self.env, id)
            });
            if let Some(fee) = fee {
                records.push(MigrationRecord::Fee(id, fee));
            }
        }
        for asset in [&self.token, &self.token2] {
            let treasury = self.env.as_contract(&self.source.core_id, || {
                streampay_contract::treasury::get_treasury(&self.env, asset)
            });
            records.push(MigrationRecord::Treasury(asset.clone(), treasury));
        }
        records.push(MigrationRecord::Policy(
            None,
            core.get_stream_policy(&Option::<Address>::None)
                .expect("global policy"),
        ));
        records.push(MigrationRecord::Policy(
            Some(self.token.clone()),
            core.get_stream_policy(&Some(self.token.clone()))
                .expect("per-asset policy"),
        ));
        sort_records(&self.env, &mut records);
        records
    }
}

/// Canonical export order: strictly increasing record key.
fn sort_records(env: &Env, records: &mut [MigrationRecord]) {
    records.sort_by_key(|r| {
        let key = record_key(env, r);
        let mut bytes = std::vec::Vec::new();
        for i in 0..key.len() {
            bytes.push(key.get_unchecked(i));
        }
        bytes
    });
}

// ------------------------------------------------------------ proof helpers

macro_rules! soroban_vec {
    ($env:expr, $items:expr) => {{
        let mut v = Vec::new($env);
        for item in $items {
            v.push_back(item.clone());
        }
        v
    }};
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
                next.push(node_hash(env, &level[i], &level[i + 1]));
            } else {
                next.push(level[i].clone());
            }
            i += 2;
        }
        idx /= 2;
        level = next;
    }
    siblings
}

/// Full governed export of `records` in pages of `page_size`.
fn run_export(p: &Pair, records: &[MigrationRecord], page_size: usize) -> BytesN<32> {
    p.begin_export().expect("governed begin_export");
    let core = p.source.core.mock_all_auths();
    for chunk in records.chunks(page_size) {
        core.migration_export_page(&soroban_vec!(&p.env, chunk));
    }
    core.migration_finalize_export()
}

fn globals_record(p: &Pair) -> MigrationRecord {
    MigrationRecord::Globals(p.source.core.mock_all_auths().migration_globals())
}

fn all_page_roots(
    p: &Pair,
    records: &[MigrationRecord],
    page_size: usize,
) -> std::vec::Vec<BytesN<32>> {
    let core = p.source.core.mock_all_auths();
    let session = core.migration_export().expect("export session");
    let mut roots = std::vec![core.migration_page_root(&0).expect("page zero root")];
    for (index, chunk) in records.chunks(page_size).enumerate() {
        let page = index as u32 + 1;
        let (root, _) = page_proofs(&p.env, chunk);
        assert_eq!(Some(root.clone()), core.migration_page_root(&page));
        roots.push(root);
    }
    assert_eq!(roots.len() as u32, session.pages);
    roots
}

/// Pages of the export: page zero (globals) then record chunks.
fn export_pages<'a>(
    p: &'a Pair,
    records: &'a [MigrationRecord],
    page_size: usize,
) -> std::vec::Vec<std::vec::Vec<MigrationRecord>> {
    let mut pages = std::vec![std::vec![globals_record(p)]];
    for chunk in records.chunks(page_size) {
        pages.push(chunk.to_vec());
    }
    pages
}

fn try_import_page(
    p: &Pair,
    page: u32,
    records: &[MigrationRecord],
    proofs: &[MigrationProof],
    page_roots: &[BytesN<32>],
) -> Result<(), StreamError> {
    let page_siblings = siblings_for(page_roots, page as usize, &p.env);
    match p.target.core.mock_all_auths().try_migration_import_page(
        &page,
        &soroban_vec!(&p.env, &page_siblings),
        &soroban_vec!(&p.env, records),
        &soroban_vec!(&p.env, proofs),
    ) {
        Ok(Ok(())) => Ok(()),
        Err(Ok(e)) => Err(e),
        other => panic!("migration_import_page host failure: {other:?}"),
    }
}

fn import_page(p: &Pair, page: u32, records: &[MigrationRecord], page_roots: &[BytesN<32>]) {
    let (page_root, proofs) = page_proofs(&p.env, records);
    assert_eq!(&page_root, &page_roots[page as usize], "page root drift");
    try_import_page(p, page, records, &proofs, page_roots).expect("import page");
}

/// Governed begin_import + every page (reverse order) + finalize.
fn run_import(p: &Pair, records: &[MigrationRecord], page_size: usize) {
    let page_roots = all_page_roots(p, records, page_size);
    p.begin_import().expect("governed begin_import");
    let pages = export_pages(p, records, page_size);
    for page in (0..pages.len()).rev() {
        import_page(p, page as u32, &pages[page], &page_roots);
    }
    p.target.core.mock_all_auths().migration_finalize_import();
}

fn expected_value(records: &[MigrationRecord]) -> i128 {
    records
        .iter()
        .map(|r| record_value(r).expect("record value"))
        .sum()
}

// ------------------------------------------------------------------- tests

#[test]
fn export_import_round_trip_replays_state() {
    let p = setup_pair();
    let records = p.populate();
    let root = run_export(&p, &records, 4);

    let source = p.source.core.mock_all_auths();
    let session = source.migration_export().expect("session");
    assert_eq!(session.phase, ExportPhase::Exported);
    assert_eq!(session.root, Some(root));
    assert!(source.is_frozen(), "source must stay frozen after export");
    assert_eq!(session.total_value, expected_value(&records));
    assert!(session.total_value > 0);

    // Paused state is not part of the stream record (pinned limitation).
    let paused_id = records
        .iter()
        .find_map(|r| match r {
            MigrationRecord::Stream(s) if s.deposit == 3 * DEPOSIT => Some(s.id),
            _ => None,
        })
        .expect("paused stream");
    let source_paused = p.env.as_contract(&p.source.core_id, || {
        streampay_contract::stream::get_paused_at(&p.env, paused_id)
    });
    assert!(source_paused.is_some(), "source stream is paused");

    run_import(&p, &records, 4);

    let target = p.target.core.mock_all_auths();
    let import = target.migration_import().expect("import session");
    assert_eq!(import.phase, ImportPhase::Imported);
    assert_eq!(import.records_done, import.records);
    assert_eq!(import.value_done, import.total_value);
    assert_eq!(import.total_value, session.total_value);
    assert!(target.is_frozen(), "target stays frozen after import");
    assert_eq!(target.total_streams(), source.total_streams());

    for record in &records {
        match record {
            MigrationRecord::Stream(s) => {
                assert_eq!(target.get_stream(&s.id), *s);
                assert_eq!(target.get_stream(&s.id), source.get_stream(&s.id));
            }
            MigrationRecord::Dispute(d) => {
                assert_eq!(target.get_dispute(&d.stream_id), *d);
            }
            MigrationRecord::Fee(id, fee) => {
                let stored = p.env.as_contract(&p.target.core_id, || {
                    streampay_contract::treasury::get_stream_fee_record(&p.env, *id)
                });
                assert_eq!(stored, Some(fee.clone()));
            }
            MigrationRecord::Treasury(token, t) => {
                assert_eq!(target.treasury_status(token), source.treasury_status(token));
                let stored = p.env.as_contract(&p.target.core_id, || {
                    streampay_contract::treasury::get_treasury(&p.env, token)
                });
                assert_eq!(&stored, t);
            }
            MigrationRecord::Policy(token, policy) => {
                assert_eq!(target.get_stream_policy(token), Some(policy.clone()));
            }
            MigrationRecord::Globals(_) => unreachable!("globals is page zero"),
            MigrationRecord::Intent(_) | MigrationRecord::Sponsor(_, _) => {
                unreachable!("split-owned records are refused at export")
            }
        }
    }

    // Terminal streams carry no escrow value; the disputed bond does.
    for record in &records {
        if let MigrationRecord::Stream(s) = record {
            if s.status != StreamStatus::Active {
                assert_eq!(record_value(record).unwrap(), 0, "terminal stream value");
            }
        }
    }
    // The pause point did not travel (see module docs).
    let target_paused = p.env.as_contract(&p.target.core_id, || {
        streampay_contract::stream::get_paused_at(&p.env, paused_id)
    });
    assert_eq!(target_paused, None);
    // Custody did not move: the conservation total is what operations
    // must transfer to the target.
    let target_balance =
        soroban_sdk::token::Client::new(&p.env, &p.token).balance(&p.target.core_id);
    assert_eq!(target_balance, 0);
}

#[test]
fn merkle_proof_verifies_per_record() {
    let p = setup_pair();
    let records = p.populate();
    run_export(&p, &records, 3);
    let pages = export_pages(&p, &records, 3);
    let roots = all_page_roots(&p, &records, 3);
    for (page, chunk) in pages.iter().enumerate() {
        let (root, proofs) = page_proofs(&p.env, chunk);
        assert_eq!(root, roots[page]);
        for (index, record) in chunk.iter().enumerate() {
            let leaf = leaf_hash(&p.env, record);
            assert!(
                merkle_verify(
                    &p.env,
                    &root,
                    &leaf,
                    index as u32,
                    chunk.len() as u32,
                    &proofs[index].siblings,
                ),
                "record {index} of page {page} must verify"
            );
            // A tampered leaf must not verify against the same proof.
            let mut tampered = record.clone();
            if let MigrationRecord::Stream(s) = &mut tampered {
                s.deposit += 1;
                assert!(!merkle_verify(
                    &p.env,
                    &root,
                    &leaf_hash(&p.env, &tampered),
                    index as u32,
                    chunk.len() as u32,
                    &proofs[index].siblings,
                ));
            }
        }
    }
}

#[test]
fn tampered_record_fails_its_proof() {
    let p = setup_pair();
    let records = p.populate();
    run_export(&p, &records, 32);
    let roots = all_page_roots(&p, &records, 32);
    p.begin_import().expect("begin import");
    import_page(&p, 0, &[globals_record(&p)], &roots);

    let (_, proofs) = page_proofs(&p.env, &records);
    // Tamper each identity-bearing field in turn; the original proofs
    // must refuse every variant, and the page stays importable after.
    for tamper in 0..3 {
        let mut tampered = records.clone();
        let first = tampered
            .iter_mut()
            .find_map(|r| match r {
                MigrationRecord::Stream(s) => Some(s),
                _ => None,
            })
            .expect("a stream record");
        match tamper {
            0 => first.deposit += 1,                          // amount
            1 => first.recipient = Address::generate(&p.env), // recipient
            _ => first.id += 100,                             // id
        }
        let err = try_import_page(&p, 1, &tampered, &proofs, &roots)
            .expect_err("tampered page must be refused");
        assert_eq!(err, StreamError::MigrationProofInvalid, "tamper {tamper}");
    }
    // Partial retry: the honest page still imports and finalizes.
    import_page(&p, 1, &records, &roots);
    p.target.core.mock_all_auths().migration_finalize_import();
}

#[test]
fn partial_import_cannot_finalize() {
    let p = setup_pair();
    let records = p.populate();
    run_export(&p, &records, 4);
    let roots = all_page_roots(&p, &records, 4);
    p.begin_import().expect("begin import");
    import_page(&p, 0, &[globals_record(&p)], &roots);

    let err = p
        .target
        .core
        .mock_all_auths()
        .try_migration_finalize_import()
        .expect_err("partial import must not finalize")
        .unwrap();
    assert_eq!(err, StreamError::MigrationImportIncomplete);

    // Truncation: a page missing its last record (proofs truncated to
    // match) cannot verify against the page root.
    let pages = export_pages(&p, &records, 4);
    let truncated = &pages[1][..pages[1].len() - 1];
    let (_, proofs) = page_proofs(&p.env, &pages[1]);
    let err = try_import_page(&p, 1, truncated, &proofs[..truncated.len()], &roots)
        .expect_err("truncated page must be refused");
    assert_eq!(err, StreamError::MigrationProofInvalid);

    // Omission: fewer proofs than records is refused outright.
    let err = try_import_page(&p, 1, &pages[1], &proofs[..proofs.len() - 1], &roots)
        .expect_err("omitted proof must be refused");
    assert_eq!(err, StreamError::MigrationProofInvalid);

    // Partial retry completes the import exactly.
    for page in 1..pages.len() {
        import_page(&p, page as u32, &pages[page], &roots);
    }
    p.target.core.mock_all_auths().migration_finalize_import();
    let import = p.target.core.migration_import().expect("import session");
    assert_eq!(import.value_done, expected_value(&records));
}

#[test]
fn imported_page_cannot_be_replayed() {
    let p = setup_pair();
    let records = p.populate();
    run_export(&p, &records, 4);
    let roots = all_page_roots(&p, &records, 4);
    p.begin_import().expect("begin import");
    import_page(&p, 0, &[globals_record(&p)], &roots);

    let (_, proofs) = page_proofs(&p.env, &[globals_record(&p)]);
    let err = try_import_page(&p, 0, &[globals_record(&p)], &proofs, &roots)
        .expect_err("page replay must be refused");
    assert_eq!(err, StreamError::MigrationPageAlreadyImported);

    // A second governed begin while importing is also refused.
    let err = p.begin_import().expect_err("second begin must be refused");
    assert_eq!(err, StreamError::MigrationSessionActive);
}

#[test]
fn consumed_root_cannot_be_imported_twice() {
    let p = setup_pair();
    let records = p.populate();
    run_export(&p, &records, 32);
    run_import(&p, &records, 32);
    let err = p
        .begin_import()
        .expect_err("second import of the same root must be refused");
    assert_eq!(err, StreamError::MigrationRootConsumed);
}

#[test]
fn export_rejects_fabricated_and_out_of_order_records() {
    let p = setup_pair();
    let records = p.populate();
    // Split-owned records: a scheduled intent and a sponsor config live
    // in the admin contract; core export refuses both.
    let now = p.now();
    StellarAssetClient::new(&p.env, &p.token).approve(
        &p.sender,
        &p.source.admin_id,
        &(10 * DEPOSIT),
        &1_000_000u32,
    );
    let intent_id = p.source.admin.mock_all_auths().schedule_stream(
        &p.sender,
        &p.recipient,
        &p.token,
        &DEPOSIT,
        &(now + DAY),
        &(now + 2 * DAY),
        &false,
        &0,
        &1,
        &0,
        &now,
        &(now + 30 * DAY),
    );
    let intent = p.source.admin.get_intent(&intent_id);
    let sponsor = Address::generate(&p.env);
    p.source.admin.mock_all_auths().register_sponsor(
        &sponsor,
        &p.token,
        &(10 * DEPOSIT),
        &(5 * DEPOSIT),
        &DAY,
        &BytesN::from_array(&p.env, &[7u8; 32]),
    );
    let sponsor_cfg = p
        .source
        .admin
        .get_sponsor(&sponsor)
        .expect("sponsor config");

    p.begin_export().expect("begin export");
    let core = p.source.core.mock_all_auths();

    let mut fake = records.clone();
    if let MigrationRecord::Stream(s) = &mut fake[0] {
        s.deposit += 1;
    }
    let err = core
        .try_migration_export_page(&soroban_vec!(&p.env, &fake[..1]))
        .expect_err("fabricated record must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationRecordMismatch);

    let err = core
        .try_migration_export_page(&soroban_vec!(
            &p.env,
            &[records[1].clone(), records[0].clone()]
        ))
        .expect_err("out-of-order page must be refused")
        .unwrap();
    assert_eq!(err, StreamError::MigrationExportOrderViolation);

    for record in [
        MigrationRecord::Intent(intent),
        MigrationRecord::Sponsor(sponsor, sponsor_cfg),
    ] {
        let err = core
            .try_migration_export_page(&soroban_vec!(&p.env, &[record]))
            .expect_err("split-owned record must be refused")
            .unwrap();
        assert_eq!(err, StreamError::MigrationRecordMismatch);
    }
}

#[test]
fn begin_import_rejects_unfinalized_source_and_non_fresh_target() {
    let p = setup_pair();
    let records = p.populate();
    p.begin_export().expect("begin export");
    // Export begun but not finalized: no published root to commit to.
    let err = p
        .begin_import()
        .expect_err("unfinalized source must be refused");
    assert_eq!(err, StreamError::MigrationSourceNotFinalized);

    let core = p.source.core.mock_all_auths();
    for chunk in records.chunks(32) {
        core.migration_export_page(&soroban_vec!(&p.env, chunk));
    }
    core.migration_finalize_export();

    // Non-fresh target: hand out a stream id on the target first.
    let now = p.now();
    StellarAssetClient::new(&p.env, &p.token).approve(
        &p.sender,
        &p.target.core_id,
        &(10 * DEPOSIT),
        &1_000_000u32,
    );
    p.target.core.mock_all_auths().create_stream_with_oracle(
        &p.sender,
        &p.recipient,
        &p.token,
        &DEPOSIT,
        &(now + DAY),
        &(now + 2 * DAY),
        &true,
        &false,
    );
    let err = p
        .begin_import()
        .expect_err("non-fresh target must be refused");
    assert_eq!(err, StreamError::MigrationTargetNotFresh);
}

#[test]
fn import_into_populated_target_is_rejected() {
    // Same gate as above, isolated: a finalized export still cannot land
    // on a target that already holds a stream.
    let p = setup_pair();
    let id = p.create_stream(&p.token, DEPOSIT, DAY, 10 * DAY);
    let records = std::vec![MigrationRecord::Stream(p.source.core.get_stream(&id))];
    run_export(&p, &records, 32);

    let now = p.now();
    StellarAssetClient::new(&p.env, &p.token).approve(
        &p.sender,
        &p.target.core_id,
        &(10 * DEPOSIT),
        &1_000_000u32,
    );
    p.target.core.mock_all_auths().create_stream_with_oracle(
        &p.sender,
        &p.recipient,
        &p.token,
        &DEPOSIT,
        &(now + DAY),
        &(now + 2 * DAY),
        &true,
        &false,
    );
    let err = p.begin_import().expect_err("populated target refused");
    assert_eq!(err, StreamError::MigrationTargetNotFresh);
}

#[test]
fn export_freezes_the_source() {
    let p = setup_pair();
    p.populate();
    p.begin_export().expect("begin export");
    assert!(p.source.core.is_frozen());
    let now = p.now();
    let err = p
        .source
        .core
        .mock_all_auths()
        .try_create_stream_with_oracle(
            &p.sender,
            &p.recipient,
            &p.token,
            &DEPOSIT,
            &(now + DAY),
            &(now + 2 * DAY),
            &true,
            &false,
        )
        .expect_err("frozen source must refuse new streams")
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
}

#[test]
fn governance_gates_migration_begins_and_rejects_unauthorized() {
    let p = setup_pair();
    p.populate();

    // Direct core begins are closed once the admin is wired, even for
    // the governor.
    let err = p
        .source
        .core
        .mock_all_auths()
        .try_migration_begin_export(&p.governor)
        .expect_err("direct begin_export must be refused")
        .unwrap();
    assert_eq!(err, StreamError::GovernanceTimelockRequired);
    let err = p
        .target
        .core
        .mock_all_auths()
        .try_migration_begin_import(&p.governor, &p.source.core_id)
        .expect_err("direct begin_import must be refused")
        .unwrap();
    assert_eq!(err, StreamError::GovernanceTimelockRequired);

    // A stranger cannot bootstrap governance on the target admin.
    let stranger = Address::generate(&p.env);
    let mut signers = Vec::new(&p.env);
    signers.push_back(p.signer_a.clone());
    signers.push_back(p.signer_b.clone());
    let err = p
        .target
        .admin
        .mock_all_auths()
        .try_governance_bootstrap(&stranger, &signers, &crate::DEFAULT_VETO_WINDOW_SECONDS)
        .expect_err("stranger bootstrap must be refused")
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);

    p.bootstrap(&p.source);
    // A non-signer cannot propose the export.
    let err = p
        .source
        .admin
        .mock_all_auths()
        .try_governance_propose(&stranger, &GovernanceAction::BeginMigrationExport)
        .expect_err("non-signer proposal must be refused")
        .unwrap();
    assert_eq!(err, StreamError::NotGovernanceSigner);

    // One signature is not enough to execute.
    let id = p
        .source
        .admin
        .mock_all_auths()
        .governance_propose(&p.signer_a, &GovernanceAction::BeginMigrationExport);
    p.source
        .admin
        .mock_all_auths()
        .governance_sign(&p.signer_a, &id);
    p.advance(crate::DEFAULT_VETO_WINDOW_SECONDS + 1);
    let err = p
        .source
        .admin
        .mock_all_auths()
        .try_governance_execute(&p.governor, &id)
        .expect_err("one-signature execution must be refused")
        .unwrap();
    assert_eq!(err, StreamError::GovernanceSignaturesInsufficient);
    assert!(p.source.core.migration_export().is_none());

    // The governed path works: two distinct signatures, mature, execute.
    p.begin_export().expect("governed begin_export");
    let session = p.source.core.migration_export().expect("export session");
    assert_eq!(session.phase, ExportPhase::Exporting);
    assert!(p.source.core.is_frozen());
}

#[test]
fn empty_single_and_many_record_migrations() {
    // Empty: globals only.
    let p = setup_pair();
    let records: std::vec::Vec<MigrationRecord> = std::vec![];
    run_export(&p, &records, 4);
    run_import(&p, &records, 4);
    let import = p.target.core.migration_import().expect("import session");
    assert_eq!(import.records, 1);
    assert_eq!(import.total_value, 0);
    assert_eq!(import.value_done, 0);

    // Single stream.
    let p = setup_pair();
    let id = p.create_stream(&p.token, DEPOSIT, DAY, 10 * DAY);
    let records = std::vec![MigrationRecord::Stream(p.source.core.get_stream(&id))];
    run_export(&p, &records, 4);
    run_import(&p, &records, 4);
    assert_eq!(p.target.core.get_stream(&id), p.source.core.get_stream(&id));
    let import = p.target.core.migration_import().expect("import session");
    assert_eq!(import.total_value, DEPOSIT);
    assert_eq!(import.value_done, DEPOSIT);

    // Many streams across several pages.
    let p = setup_pair();
    let mut records = std::vec::Vec::new();
    for i in 0..40i128 {
        let id = p.create_stream(&p.token, DEPOSIT + i * 1_000_000, DAY, 10 * DAY);
        records.push(MigrationRecord::Stream(p.source.core.get_stream(&id)));
    }
    let expected = expected_value(&records);
    run_export(&p, &records, 7);
    run_import(&p, &records, 7);
    let import = p.target.core.migration_import().expect("import session");
    assert_eq!(import.total_value, expected);
    assert_eq!(import.value_done, expected);
    for record in &records {
        if let MigrationRecord::Stream(s) = record {
            assert_eq!(p.target.core.get_stream(&s.id), *s);
        }
    }
}

#[test]
fn conservation_holds_over_randomized_state() {
    // A seeded LCG drives stream creation/withdrawal so the state is
    // irregular but the test is deterministic.
    let mut seed = 0x5690_2026u64;
    let mut next = move || {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) as u32
    };

    let p = setup_pair();
    let core = p.source.core.mock_all_auths();
    let mut ids = std::vec::Vec::new();
    for i in 0..10 {
        let deposit = (100_000 + (next() % 900_000) as i128) * 100;
        let token = if i % 3 == 0 { &p.token2 } else { &p.token };
        let id = p.create_stream(token, deposit, DAY, 30 * DAY);
        ids.push(id);
        if i % 3 == 0 {
            p.advance(5 * DAY);
            let accrued = core.available(&id);
            let claim = accrued / 2;
            if claim >= streampay_contract::MIN_CLAIM_AMOUNT {
                core.withdraw(&id, &claim);
            }
        }
    }
    let records: std::vec::Vec<MigrationRecord> = ids
        .iter()
        .map(|id| MigrationRecord::Stream(core.get_stream(id)))
        .collect();

    // Exact conservation, computed independently of `record_value`:
    // per token, active streams' un-withdrawn deposit.
    let mut per_token: std::vec::Vec<(Address, i128)> = std::vec::Vec::new();
    for record in &records {
        if let MigrationRecord::Stream(s) = record {
            if s.status == StreamStatus::Active {
                let value = s.deposit - s.withdrawn;
                if let Some((_, total)) = per_token.iter_mut().find(|(t, _)| *t == s.token) {
                    *total += value;
                } else {
                    per_token.push((s.token.clone(), value));
                }
            }
        }
    }
    let expected: i128 = per_token.iter().map(|(_, v)| *v).sum();
    assert!(expected > 0);
    assert_eq!(expected, expected_value(&records));

    run_export(&p, &records, 3);
    let session = core.migration_export().expect("export session");
    assert_eq!(session.total_value, expected);
    run_import(&p, &records, 3);
    let import = p.target.core.migration_import().expect("import session");
    assert_eq!(import.total_value, expected);
    assert_eq!(import.value_done, expected);
    for id in &ids {
        assert_eq!(p.target.core.get_stream(id), core.get_stream(id));
    }
}
