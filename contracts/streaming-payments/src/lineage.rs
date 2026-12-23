//! Stream lineage: the split/merge record (issue #197).
//!
//! A split turns one active stream into two children; a merge turns two
//! compatible streams into one. Neither moves tokens: the escrow the contract
//! already holds is re-assigned between stream records, so there is no
//! settlement, no refund/re-deposit and no transfer path at all. The planning
//! math (conservation, clipping, split/merge construction) lives in the
//! admin contract (`contracts/stream-admin/src/lineage.rs`, issue #441);
//! this module keeps only the lineage *record* and the `Planned` pair the
//! core setters apply.
//!
//! # How value is carried
//!
//! Every operation is evaluated at one *boundary* timestamp `b`:
//!
//! * the **history** of each input — what it accrued before `b` — is carried
//!   into exactly one output as the input's rate schedule clipped at `b`
//!   (see the admin `clip_schedule`). A clipped segment keeps its `allocation` and
//!   `basis_seconds`, so it accrues exactly what the input accrued, at every
//!   timestamp up to and including `b`;
//! * the **remainder** (`deposit - accrued(b)`) is re-allocated to new tail
//!   segments starting at `b`;
//! * cumulative `withdrawn` moves with the history.
//!
//! # Conservation invariant
//!
//! For every stream `s` at `b`:
//!
//! ```text
//! deposit(s) == withdrawn(s) + claimable(s, b) + refundable(s, b)
//! ```
//!
//! where `claimable = accrued - withdrawn` and `refundable = deposit - accrued`.
//! The admin contract's `check_conservation` evaluates that identity for
//! every input and every output, and requires the inputs' and outputs' sums
//! of `withdrawn`, `claimable` and `refundable` to be equal. It runs in the
//! admin contract on every split and merge, before anything is written; a
//! violation aborts the call. It is a defensive guard — the construction
//! above makes it hold by design.

use soroban_sdk::{contracttype, Env, Vec};

use crate::oracle;
use crate::stream::{
    self, DataKey, RateSegment, Stream, StreamStatus, TTL_EXTEND_LEDGERS, TTL_THRESHOLD_LEDGERS,
};
use crate::surface::{self, Branch};
use crate::StreamError;

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Split/merge lineage of one stream, stored under `DataKey::StreamLineage`."
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `parents` are the streams this one was created from (one for a split"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " child, two for a merge child); `children` are the streams its value moved"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " to when it was split or merged.")]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamLineage {
    pub parents: Vec<u64>,
    pub children: Vec<u64>,
}

/// A stream record and the rate schedule that prices it.
#[derive(Clone, Debug)]
pub struct Planned {
    pub stream: Stream,
    pub segments: Vec<RateSegment>,
}

/// Lineage record of `id` (empty when it was never split or merged).
pub fn get_lineage(env: &Env, id: u64) -> Option<StreamLineage> {
    let key = DataKey::StreamLineage(id);
    let storage = env.storage().persistent();
    let lineage = storage.get(&key);
    if lineage.is_some() {
        storage.extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }
    lineage
}

fn put_lineage(env: &Env, id: u64, lineage: &StreamLineage) {
    #[cfg(test)]
    crate::cei_trace::record(&std::format!("write persistent StreamLineage({id})"));
    let key = DataKey::StreamLineage(id);
    env.storage().persistent().set(&key, lineage);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

/// Records `parents -> children` on every stream involved. A parent keeps the
/// parents it already had (a split child can be merged later, and so on), so
/// the records form the lineage graph an indexer can walk in both directions.
pub fn record_lineage(env: &Env, parents: &[u64], children: &[u64]) {
    let mut parent_ids = Vec::new(env);
    for &p in parents {
        parent_ids.push_back(p);
    }
    let mut child_ids = Vec::new(env);
    for &c in children {
        child_ids.push_back(c);
    }
    for &p in parents {
        let mut record = get_lineage(env, p).unwrap_or(StreamLineage {
            parents: Vec::new(env),
            children: Vec::new(env),
        });
        record.children = child_ids.clone();
        put_lineage(env, p, &record);
    }
    for &c in children {
        put_lineage(
            env,
            c,
            &StreamLineage {
                parents: parent_ids.clone(),
                children: Vec::new(env),
            },
        );
    }
}

/// Value triplet `(withdrawn, claimable, refundable)` of one planned stream at
/// `at`. Used by the core-side validation of admin lineage payloads.
type ValueTotals = (i128, i128, i128);

fn value_at(
    stream: &Stream,
    segments: &Vec<RateSegment>,
    at: u64,
) -> Result<ValueTotals, StreamError> {
    let violated = || surface::reject(Branch::LineageConservationViolated);
    let streamed = stream::streamed_amount_at_segments(stream, at, segments)?;
    let claimable = streamed.checked_sub(stream.withdrawn).ok_or_else(violated)?;
    let refundable = stream.deposit.checked_sub(streamed).ok_or_else(violated)?;
    if claimable < 0 || refundable < 0 {
        return Err(violated());
    }
    Ok((stream.withdrawn, claimable, refundable))
}

fn add_totals(a: ValueTotals, b: ValueTotals) -> Result<ValueTotals, StreamError> {
    let violated = || surface::reject(Branch::LineageConservationViolated);
    Ok((
        a.0.checked_add(b.0).ok_or_else(violated)?,
        a.1.checked_add(b.1).ok_or_else(violated)?,
        a.2.checked_add(b.2).ok_or_else(violated)?,
    ))
}

fn same_parties_and_active(template: &Stream, candidate: &Stream) -> bool {
    candidate.status == StreamStatus::Active
        && candidate.sender == template.sender
        && candidate.recipient == template.recipient
        && candidate.token == template.token
        && candidate.cancelable == template.cancelable
        && candidate.uses_oracle() == template.uses_oracle()
}

/// Validates a split payload before it is applied: the children must keep the
/// parent's parties, token, clock, cancelability and start, and their value
/// breakdown at the planned boundary must equal the parent's (history on the
/// first child only, remainder split between both). A malformed payload from
/// a buggy admin is rejected with `LineageConservationViolated`.
pub fn validate_split(
    env: &Env,
    parent_id: u64,
    parent: &Stream,
    first: &Planned,
    second: &Planned,
) -> Result<(), StreamError> {
    let violated = || surface::reject(Branch::LineageConservationViolated);
    if !same_parties_and_active(parent, &first.stream)
        || !same_parties_and_active(parent, &second.stream)
        || first.stream.start_time != parent.start_time
        || second.stream.start_time != parent.start_time
        || first.stream.end_time < parent.end_time
        || second.stream.end_time < parent.end_time
        || first.stream.withdrawn != parent.withdrawn
        || second.stream.withdrawn != 0
    {
        return Err(violated());
    }
    let boundary = oracle::resolve_stream_time(env, parent_id, parent.uses_oracle())
        .timestamp
        .max(parent.start_time);
    let parent_segments = stream::get_rate_segments(env, parent_id);
    let before = value_at(parent, &parent_segments, boundary)?;
    let first_value = value_at(&first.stream, &first.segments, boundary)?;
    let second_value = value_at(&second.stream, &second.segments, boundary)?;
    if second_value.1 != 0 {
        return Err(violated());
    }
    if before != add_totals(first_value, second_value)? {
        return Err(violated());
    }
    Ok(())
}

/// Validates a merge payload before it is applied: both inputs must be
/// compatible and active, the merged record must keep their parties/token/
/// clock/cancelability and window intersection with the summed `withdrawn`,
/// and the value breakdown at the boundary must be conserved.
pub fn validate_merge(
    env: &Env,
    first_id: u64,
    second_id: u64,
    first: &Stream,
    second: &Stream,
    merged: &Planned,
) -> Result<(), StreamError> {
    let violated = || surface::reject(Branch::LineageConservationViolated);
    if !same_parties_and_active(first, second) || !same_parties_and_active(first, &merged.stream) {
        return Err(violated());
    }
    let start = first.start_time.min(second.start_time);
    let end = first.end_time.min(second.end_time);
    let withdrawn = first
        .withdrawn
        .checked_add(second.withdrawn)
        .ok_or_else(violated)?;
    if merged.stream.start_time != start
        || merged.stream.end_time != end
        || merged.stream.withdrawn != withdrawn
    {
        return Err(violated());
    }
    let first_boundary = oracle::resolve_stream_time(env, first_id, first.uses_oracle())
        .timestamp
        .max(first.start_time);
    let second_boundary = oracle::resolve_stream_time(env, second_id, second.uses_oracle())
        .timestamp
        .max(second.start_time);
    let boundary = first_boundary.max(second_boundary);
    let before = add_totals(
        value_at(
            first,
            &stream::get_rate_segments(env, first_id),
            boundary,
        )?,
        value_at(
            second,
            &stream::get_rate_segments(env, second_id),
            boundary,
        )?,
    )?;
    if before != value_at(&merged.stream, &merged.segments, boundary)? {
        return Err(violated());
    }
    Ok(())
}
