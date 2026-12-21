//! Hand-written builder for the spec's `create_stream` arguments.
//!
//! `generated.rs` only emits read operations, so the argument shape below is
//! kept by hand and mirrors `sdks/spec/streampay.spec.json` exactly: `sender`,
//! `recipient`, `token`, `deposit_amount`, `start_time`, `end_time`,
//! `cancelable`. No generated file is edited and no transaction is built or
//! submitted here.
//!
//! # Validation rules
//!
//! Every rule below is checked locally and all violations are returned
//! together in [`CreateStreamValidationErrors`] instead of failing fast.
//!
//! * `deposit_amount <= 0` → `CreateDepositNonPositive` /
//!   [`StreamError::ZeroAmount`] (`contracts/streaming-payments/src/lib.rs`,
//!   `validate_stream_creation`).
//! * `deposit_amount < MIN_STREAM_DEPOSIT` → `CreateDepositBelowMinimum` /
//!   `DepositBelowMinimum` (same function; `MIN_STREAM_DEPOSIT` is
//!   `10_000_000` in `contracts/streaming-payments/src/dust.rs`).
//! * `start_time < now` → `CreateStartTimeInPast` / `StartTimeInPast`
//!   (same function; `now` is the ledger timestamp on chain, supplied to the
//!   builder with [`CreateStreamBuilder::now`] off chain).
//! * `end_time <= start_time` → `CreateInvalidTimeRange` / `InvalidTimeRange`
//!   (same function). `end_time == start_time` is therefore rejected.
//! * `end_time - start_time > MAX_DURATION_SECONDS` → `CreateDurationTooLong`
//!   / `DurationTooLong` (same function). The subtraction is checked, so
//!   overflow-prone `u64` timestamps never panic.
//! * `deposit_amount > u128::MAX / duration` → `CapacityOverflow` /
//!   `MathOverflow` (`contracts/streaming-payments/src/stream.rs`,
//!   `validate_capacity`, called at the end of `validate_stream_creation`).
//! * Invalid StrKey addresses are rejected by [`crate::address_to_scval`]
//!   before submission; this is an SDK encoding rule, not an on-chain one.
//!
//! Two edge cases are deliberately *not* rejected: `sender == recipient`
//! (the contract has no such check) and an unset `cliff_time`. The spec's
//! `create_stream` has no cliff argument; the optional
//! [`CreateStreamBuilder::cliff_time`] is a local-only constraint for UIs that
//! display a cliff on a linear stream. It is validated as
//! `start_time < cliff_time < end_time`, mirroring the vesting-template rule
//! `cliff_seconds == 0 || cliff_seconds >= duration` in
//! `contracts/stream-admin/src/vesting.rs`, and is never submitted.
//!
//! # Required fields and reuse
//!
//! The six fields the spec requires are tracked with const-generic flags,
//! so [`CreateStreamBuilder::build`] only exists once all of them are set: a
//! missing required field is a compile error, not a runtime surprise.
//! `cancelable` defaults to `false`, and `now`/`cliff_time` are optional.
//! Setters consume the builder and `build` consumes it too, so a builder is
//! never mutated by building; clone it first to derive several argument sets.
//!
//! ```
//! use streampay_sdk::create_stream::CreateStreamBuilder;
//!
//! let args = CreateStreamBuilder::new()
//!     .sender("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M")
//!     .recipient("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAITA4")
//!     .token("CBEPDNVYXQGWB5YUBXKJWYJA7OXTZW5LFLNO5JRRGE6Z6C5OSUZPCCEL")
//!     .deposit_amount(10_000_000_000)
//!     .start_time(0)
//!     .end_time(3_600)
//!     .cancelable(true)
//!     .build()
//!     .unwrap();
//!
//! assert_eq!(args.deposit_amount, 10_000_000_000);
//! assert_eq!(args.encode().unwrap().len(), 7);
//! ```
//!
//! ```compile_fail
//! use streampay_sdk::create_stream::CreateStreamBuilder;
//! // `deposit_amount`, `start_time` and `end_time` are still missing.
//! let _ = CreateStreamBuilder::new()
//!     .sender("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M")
//!     .build();
//! ```

use stellar_xdr::{Int128Parts, ScVal};

use crate::{address_to_scval, EncodeError, MAX_DURATION_SECONDS, MIN_STREAM_DEPOSIT};

/// Canonical `create_stream` method name (mutating methods are not generated).
pub const CREATE_STREAM: &str = "create_stream";

/// Builder state with every required field set; only this state can build.
pub type ReadyCreateStreamBuilder = CreateStreamBuilder<true, true, true, true, true, true>;

/// Exactly the argument set the spec declares for `create_stream`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateStreamArgs {
    pub sender: String,
    pub recipient: String,
    pub token: String,
    pub deposit_amount: i128,
    pub start_time: u64,
    pub end_time: u64,
    pub cancelable: bool,
}

impl CreateStreamArgs {
    /// Encodes the arguments in spec order as contract `ScVal`s.
    pub fn encode(&self) -> Result<Vec<ScVal>, EncodeError> {
        Ok(vec![
            address_to_scval(&self.sender)?,
            address_to_scval(&self.recipient)?,
            address_to_scval(&self.token)?,
            ScVal::I128(Int128Parts {
                hi: (self.deposit_amount >> 64) as i64,
                lo: self.deposit_amount as u64,
            }),
            ScVal::U64(self.start_time),
            ScVal::U64(self.end_time),
            ScVal::Bool(self.cancelable),
        ])
    }
}

/// One locally detected violation of a create-stream rule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CreateStreamValidationError {
    /// A required field was never set (guarded against by typestate).
    MissingField { field: &'static str },
    /// An address could not be encoded as a StrKey address.
    InvalidAddress { field: &'static str, value: String },
    /// `deposit_amount <= 0` (`CreateDepositNonPositive` / `ZeroAmount`).
    DepositNonPositive { deposit_amount: i128 },
    /// `deposit_amount < MIN_STREAM_DEPOSIT` (`CreateDepositBelowMinimum`).
    DepositBelowMinimum { deposit_amount: i128, minimum: i128 },
    /// `start_time < now` (`CreateStartTimeInPast`).
    StartTimeInPast { start_time: u64, now: u64 },
    /// `end_time <= start_time` (`CreateInvalidTimeRange`).
    InvalidTimeRange { start_time: u64, end_time: u64 },
    /// `duration > MAX_DURATION_SECONDS` (`CreateDurationTooLong`).
    DurationTooLong { duration: u64, maximum: u64 },
    /// `deposit_amount > u128::MAX / duration` (`CapacityOverflow`).
    CapacityOverflow { deposit_amount: i128, duration: u64 },
    /// Local cliff constraint at or before `start_time`.
    CliffAtOrBeforeStart { cliff_time: u64, start_time: u64 },
    /// Local cliff constraint at or after `end_time`.
    CliffAtOrAfterEnd { cliff_time: u64, end_time: u64 },
}

impl CreateStreamValidationError {
    /// Stable message for this violation.
    pub fn message(&self) -> String {
        match self {
            Self::MissingField { field } => format!("missing required field `{field}`"),
            Self::InvalidAddress { field, value } => {
                format!("invalid address for `{field}`: {value}")
            }
            Self::DepositNonPositive { deposit_amount } => {
                format!("deposit_amount must be positive, found {deposit_amount}")
            }
            Self::DepositBelowMinimum {
                deposit_amount,
                minimum,
            } => format!("deposit_amount {deposit_amount} is below the minimum {minimum}"),
            Self::StartTimeInPast { start_time, now } => {
                format!("start_time {start_time} is before now {now}")
            }
            Self::InvalidTimeRange {
                start_time,
                end_time,
            } => {
                format!("end_time {end_time} must be strictly after start_time {start_time}")
            }
            Self::DurationTooLong { duration, maximum } => {
                format!("duration {duration} exceeds the maximum {maximum}")
            }
            Self::CapacityOverflow {
                deposit_amount,
                duration,
            } => format!(
                "deposit_amount {deposit_amount} overflows capacity for duration {duration}"
            ),
            Self::CliffAtOrBeforeStart {
                cliff_time,
                start_time,
            } => format!("cliff_time {cliff_time} must be after start_time {start_time}"),
            Self::CliffAtOrAfterEnd {
                cliff_time,
                end_time,
            } => {
                format!("cliff_time {cliff_time} must be before end_time {end_time}")
            }
        }
    }
}

impl core::fmt::Display for CreateStreamValidationError {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.write_str(&self.message())
    }
}

/// Every violation found while building, collected in input-check order.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CreateStreamValidationErrors(Vec<CreateStreamValidationError>);

impl CreateStreamValidationErrors {
    pub fn new(errors: Vec<CreateStreamValidationError>) -> Self {
        Self(errors)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn iter(&self) -> core::slice::Iter<'_, CreateStreamValidationError> {
        self.0.iter()
    }

    pub fn into_vec(self) -> Vec<CreateStreamValidationError> {
        self.0
    }

    fn push(&mut self, error: CreateStreamValidationError) {
        self.0.push(error);
    }
}

impl core::fmt::Display for CreateStreamValidationErrors {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        for (index, error) in self.0.iter().enumerate() {
            if index > 0 {
                formatter.write_str("; ")?;
            }
            write!(formatter, "{}", error.message())?;
        }
        Ok(())
    }
}

impl std::error::Error for CreateStreamValidationErrors {}

impl IntoIterator for CreateStreamValidationErrors {
    type Item = CreateStreamValidationError;
    type IntoIter = std::vec::IntoIter<CreateStreamValidationError>;

    fn into_iter(self) -> Self::IntoIter {
        self.0.into_iter()
    }
}

/// Typestate builder for `create_stream` arguments.
///
/// Setters consume the builder; [`Self::build`] is available only when every
/// required field has been set.
#[derive(Clone, Debug)]
pub struct CreateStreamBuilder<
    const SENDER_SET: bool = false,
    const RECIPIENT_SET: bool = false,
    const TOKEN_SET: bool = false,
    const DEPOSIT_SET: bool = false,
    const START_SET: bool = false,
    const END_SET: bool = false,
> {
    sender: Option<String>,
    recipient: Option<String>,
    token: Option<String>,
    deposit_amount: Option<i128>,
    start_time: Option<u64>,
    end_time: Option<u64>,
    cancelable: bool,
    cliff_time: Option<u64>,
    now: u64,
}

impl Default for CreateStreamBuilder<false, false, false, false, false, false> {
    fn default() -> Self {
        Self::new()
    }
}

impl CreateStreamBuilder<false, false, false, false, false, false> {
    /// Starts an empty builder. Callers supply `now` when they want the
    /// `start_time in the past` rule enforced; its default of `0` disables
    /// that check without changing any other rule.
    pub fn new() -> Self {
        Self {
            sender: None,
            recipient: None,
            token: None,
            deposit_amount: None,
            start_time: None,
            end_time: None,
            cancelable: false,
            cliff_time: None,
            now: 0,
        }
    }
}

impl<const S: bool, const R: bool, const T: bool, const D: bool, const ST: bool, const E: bool>
    CreateStreamBuilder<S, R, T, D, ST, E>
{
    fn advance<
        const S2: bool,
        const R2: bool,
        const T2: bool,
        const D2: bool,
        const ST2: bool,
        const E2: bool,
    >(
        self,
    ) -> CreateStreamBuilder<S2, R2, T2, D2, ST2, E2> {
        CreateStreamBuilder {
            sender: self.sender,
            recipient: self.recipient,
            token: self.token,
            deposit_amount: self.deposit_amount,
            start_time: self.start_time,
            end_time: self.end_time,
            cancelable: self.cancelable,
            cliff_time: self.cliff_time,
            now: self.now,
        }
    }

    pub fn sender(
        mut self,
        sender: impl Into<String>,
    ) -> CreateStreamBuilder<true, R, T, D, ST, E> {
        self.sender = Some(sender.into());
        self.advance::<true, R, T, D, ST, E>()
    }

    pub fn recipient(
        mut self,
        recipient: impl Into<String>,
    ) -> CreateStreamBuilder<S, true, T, D, ST, E> {
        self.recipient = Some(recipient.into());
        self.advance::<S, true, T, D, ST, E>()
    }

    pub fn token(mut self, token: impl Into<String>) -> CreateStreamBuilder<S, R, true, D, ST, E> {
        self.token = Some(token.into());
        self.advance::<S, R, true, D, ST, E>()
    }

    pub fn deposit_amount(
        mut self,
        deposit_amount: i128,
    ) -> CreateStreamBuilder<S, R, T, true, ST, E> {
        self.deposit_amount = Some(deposit_amount);
        self.advance::<S, R, T, true, ST, E>()
    }

    pub fn start_time(mut self, start_time: u64) -> CreateStreamBuilder<S, R, T, D, true, E> {
        self.start_time = Some(start_time);
        self.advance::<S, R, T, D, true, E>()
    }

    pub fn end_time(mut self, end_time: u64) -> CreateStreamBuilder<S, R, T, D, ST, true> {
        self.end_time = Some(end_time);
        self.advance::<S, R, T, D, ST, true>()
    }

    /// Recipient may cancel when `true`; defaults to `false`.
    pub fn cancelable(mut self, cancelable: bool) -> Self {
        self.cancelable = cancelable;
        self
    }

    /// Current ledger timestamp used by the `start_time in the past` rule.
    pub fn now(mut self, now: u64) -> Self {
        self.now = now;
        self
    }

    /// Local-only cliff constraint; never submitted as a contract argument.
    pub fn cliff_time(mut self, cliff_time: u64) -> Self {
        self.cliff_time = Some(cliff_time);
        self
    }
}

impl ReadyCreateStreamBuilder {
    /// Validates every rule and returns the exact spec argument struct.
    ///
    /// The builder is consumed; clone it before calling if it must be reused.
    pub fn build(self) -> Result<CreateStreamArgs, CreateStreamValidationErrors> {
        let mut errors = CreateStreamValidationErrors::default();

        for (field, value) in [
            ("sender", self.sender.as_deref()),
            ("recipient", self.recipient.as_deref()),
            ("token", self.token.as_deref()),
        ] {
            match value {
                None => errors.push(CreateStreamValidationError::MissingField { field }),
                Some(value) => {
                    if let Err(crate::EncodeError::InvalidAddress { value }) =
                        address_to_scval(value)
                    {
                        errors.push(CreateStreamValidationError::InvalidAddress { field, value });
                    }
                }
            }
        }

        if let Some(deposit) = self.deposit_amount {
            if deposit <= 0 {
                errors.push(CreateStreamValidationError::DepositNonPositive {
                    deposit_amount: deposit,
                });
            } else if deposit < MIN_STREAM_DEPOSIT {
                errors.push(CreateStreamValidationError::DepositBelowMinimum {
                    deposit_amount: deposit,
                    minimum: MIN_STREAM_DEPOSIT,
                });
            }
        } else {
            errors.push(CreateStreamValidationError::MissingField {
                field: "deposit_amount",
            });
        }

        match (self.start_time, self.end_time) {
            (Some(start), Some(end)) => {
                if start < self.now {
                    errors.push(CreateStreamValidationError::StartTimeInPast {
                        start_time: start,
                        now: self.now,
                    });
                }
                if end <= start {
                    errors.push(CreateStreamValidationError::InvalidTimeRange {
                        start_time: start,
                        end_time: end,
                    });
                } else if let Some(duration) = end.checked_sub(start) {
                    if duration > MAX_DURATION_SECONDS {
                        errors.push(CreateStreamValidationError::DurationTooLong {
                            duration,
                            maximum: MAX_DURATION_SECONDS,
                        });
                    }
                    if let Some(deposit) = self.deposit_amount.filter(|value| *value > 0) {
                        if (deposit as u128) > u128::MAX / u128::from(duration) {
                            errors.push(CreateStreamValidationError::CapacityOverflow {
                                deposit_amount: deposit,
                                duration,
                            });
                        }
                    }
                } else {
                    errors.push(CreateStreamValidationError::InvalidTimeRange {
                        start_time: start,
                        end_time: end,
                    });
                }
                if let Some(cliff) = self.cliff_time {
                    if cliff <= start {
                        errors.push(CreateStreamValidationError::CliffAtOrBeforeStart {
                            cliff_time: cliff,
                            start_time: start,
                        });
                    }
                    if cliff >= end {
                        errors.push(CreateStreamValidationError::CliffAtOrAfterEnd {
                            cliff_time: cliff,
                            end_time: end,
                        });
                    }
                }
            }
            (None, _) => errors.push(CreateStreamValidationError::MissingField {
                field: "start_time",
            }),
            (_, None) => {
                errors.push(CreateStreamValidationError::MissingField { field: "end_time" })
            }
        }

        if !errors.is_empty() {
            return Err(errors);
        }

        Ok(CreateStreamArgs {
            sender: self.sender.unwrap_or_default(),
            recipient: self.recipient.unwrap_or_default(),
            token: self.token.unwrap_or_default(),
            deposit_amount: self.deposit_amount.unwrap_or_default(),
            start_time: self.start_time.unwrap_or_default(),
            end_time: self.end_time.unwrap_or_default(),
            cancelable: self.cancelable,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SENDER: &str = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M";
    const RECIPIENT: &str = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAITA4";
    const TOKEN: &str = "CBEPDNVYXQGWB5YUBXKJWYJA7OXTZW5LFLNO5JRRGE6Z6C5OSUZPCCEL";

    fn valid() -> ReadyCreateStreamBuilder {
        CreateStreamBuilder::new()
            .sender(SENDER)
            .recipient(RECIPIENT)
            .token(TOKEN)
            .deposit_amount(MIN_STREAM_DEPOSIT)
            .start_time(100)
            .end_time(3_700)
    }

    fn errors(result: Result<CreateStreamArgs, CreateStreamValidationErrors>) -> Vec<String> {
        result
            .expect_err("expected validation failure")
            .into_iter()
            .map(|error| error.message())
            .collect()
    }

    #[test]
    fn happy_path_produces_exact_spec_shape() {
        let args = valid().now(99).build().unwrap();
        assert_eq!(args.sender, SENDER);
        assert_eq!(args.recipient, RECIPIENT);
        assert_eq!(args.token, TOKEN);
        assert_eq!(args.deposit_amount, MIN_STREAM_DEPOSIT);
        assert_eq!(args.start_time, 100);
        assert_eq!(args.end_time, 3_700);
        assert!(!args.cancelable);
        assert_eq!(args.encode().unwrap().len(), 7);
    }

    #[test]
    fn each_invalid_address_is_reported_by_field() {
        let failures = valid()
            .sender("not-a-strkey")
            .recipient("G-not-valid")
            .build()
            .unwrap_err();
        let fields: Vec<_> = failures
            .iter()
            .filter_map(|error| match error {
                CreateStreamValidationError::InvalidAddress { field, .. } => {
                    Some(field.to_string())
                }
                _ => None,
            })
            .collect();
        assert_eq!(fields, vec!["sender".to_string(), "recipient".to_string()]);
    }

    #[test]
    fn zero_and_negative_deposit_are_rejected() {
        for deposit in [0, -1, i128::MIN] {
            let messages = errors(valid().deposit_amount(deposit).build());
            assert!(messages
                .iter()
                .any(|message| message.contains("must be positive")));
        }
    }

    #[test]
    fn deposit_one_is_below_the_contract_floor() {
        let messages = errors(valid().deposit_amount(1).build());
        assert!(messages
            .iter()
            .any(|message| message.contains(&format!("below the minimum {MIN_STREAM_DEPOSIT}"))));
    }

    #[test]
    fn start_time_before_now_is_rejected() {
        let messages = errors(valid().now(101).build());
        assert!(messages
            .iter()
            .any(|message| message.contains("is before now 101")));
    }

    #[test]
    fn end_equal_to_start_is_rejected() {
        let failed = valid().end_time(100).build().unwrap_err();
        assert!(failed.iter().any(|error| matches!(
            error,
            CreateStreamValidationError::InvalidTimeRange {
                start_time: 100,
                end_time: 100,
            }
        )));
    }

    #[test]
    fn end_before_start_is_rejected_without_panicking() {
        let failed = valid().end_time(99).build().unwrap_err();
        assert!(failed
            .iter()
            .any(|error| matches!(error, CreateStreamValidationError::InvalidTimeRange { .. })));
    }

    #[test]
    fn duration_over_maximum_is_rejected_with_checked_arithmetic() {
        let messages = errors(
            valid()
                .start_time(1)
                .end_time(MAX_DURATION_SECONDS + 2)
                .build(),
        );
        assert!(messages
            .iter()
            .any(|message| message.contains("exceeds the maximum")));
    }

    #[test]
    fn u64_max_timestamps_do_not_overflow_or_panic() {
        let messages = errors(valid().start_time(0).end_time(u64::MAX).build());
        assert!(messages
            .iter()
            .any(|message| message.contains("exceeds the maximum")));
    }

    #[test]
    fn capacity_overflow_is_reported_without_panicking() {
        let failed = valid()
            .deposit_amount(i128::MAX)
            .start_time(0)
            .end_time(4)
            .build()
            .unwrap_err();
        assert!(failed
            .iter()
            .any(|error| matches!(error, CreateStreamValidationError::CapacityOverflow { .. })));
    }

    #[test]
    fn all_violations_are_collected_in_one_error() {
        let failures = CreateStreamBuilder::new()
            .sender("bad")
            .recipient(RECIPIENT)
            .token(TOKEN)
            .deposit_amount(0)
            .start_time(5)
            .end_time(5)
            .now(10)
            .build()
            .unwrap_err();
        assert_eq!(failures.len(), 4);
        let display = failures.to_string();
        assert!(display.contains("invalid address"));
        assert!(display.contains("must be positive"));
        assert!(display.contains("is before now"));
        assert!(display.contains("must be strictly after"));
    }

    #[test]
    fn same_sender_and_recipient_is_accepted() {
        let args = valid().recipient(SENDER).build().unwrap();
        assert_eq!(args.sender, args.recipient);
    }

    #[test]
    fn cliff_at_or_before_start_is_rejected() {
        for cliff in [99, 100] {
            let failures = valid().cliff_time(cliff).build().unwrap_err();
            assert!(failures.iter().any(|error| matches!(
                error,
                CreateStreamValidationError::CliffAtOrBeforeStart { .. }
            )));
            assert!(failures
                .to_string()
                .contains("must be after start_time 100"));
        }
    }

    #[test]
    fn cliff_at_or_after_end_is_rejected() {
        for cliff in [3_700, 3_701] {
            let failures = valid().cliff_time(cliff).build().unwrap_err();
            assert!(failures.iter().any(|error| matches!(
                error,
                CreateStreamValidationError::CliffAtOrAfterEnd { .. }
            )));
            assert!(failures
                .to_string()
                .contains("must be before end_time 3700"));
        }
    }

    #[test]
    fn cliffs_inside_the_window_are_accepted() {
        assert!(valid().cliff_time(101).build().is_ok());
        assert!(valid().cliff_time(3_699).build().is_ok());
    }

    #[test]
    fn clone_before_build_gives_independent_argument_sets() {
        let builder = valid().cancelable(true);
        let first = builder.clone().build().unwrap();
        let second = builder.build().unwrap();
        assert_eq!(first, second);
        assert!(first.cancelable);
    }
}
