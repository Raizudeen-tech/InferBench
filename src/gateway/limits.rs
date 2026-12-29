//! Durable rate-limit, concurrency, token-budget, and spend-cap enforcement for
//! InferBench Gateway.
//!
//! # Transaction and Concurrency Contract
//!
//! - Call [`init`] once at startup (idempotent) to create this module's SQLite tables.
//! - Call [`admit`] inside the caller's SQLite `BEGIN IMMEDIATE` transaction and
//!   commit only when it returns `Ok(Ok(_))`. Even so, `admit` validates and
//!   evaluates every scope in memory before issuing any writes, so a rejection
//!   (`Ok(Err(_))`) or error (`Err(_)`) never leaves partial mutations behind.
//! - Call [`finish`] inside a transaction whenever an admitted request completes or
//!   is canceled. Calling `finish` for an unknown, already finished, or unresolved
//!   request ID is a safe no-op.
//! - Call [`recover`] only while holding exclusive process ownership at restart;
//!   it releases all stale concurrency permits while keeping conservative budget
//!   reservations as unresolved for operator review.
//!
//! # Data Model
//!
//! - `limit_buckets`: durable integer token bucket per scope. One request equals
//!   [`BUCKET_UNIT`] (`60_000`) sub-units, so `rpm` adds exactly `rpm` sub-units
//!   per elapsed millisecond with zero floating-point drift. When `rpm > 0` and
//!   `burst == 0`, bucket capacity defaults to `rpm`. Backward clock steps do not
//!   grant free refill or fail admission.
//! - `limit_windows`: UTC calendar counters per `(scope, kind, window_key)` for
//!   `minute`, `day`, and `month` windows, keyed using exact civil-date math
//!   (including leap years) and storing `period_end_ms` for pruning.
//! - `limit_requests`: one row per admitted request (when `scopes` is non-empty)
//!   storing the admission-time window keys, currently reserved/settled `tokens`
//!   and `micros`, tracking flags, and lifecycle state (`active`, `done`,
//!   `unresolved`, `resolved`). No wall-clock timestamp is read inside this
//!   module; callers supply `now_ms`.
//! - `limit_scope_reservations`: per `(request_id, scope)` active permit flag and
//!   which window counters were reserved for that scope. Permits are always
//!   recorded for active requests so enabling `concurrency` later counts
//!   in-flight requests accurately.
//!
//! # Observation, Alerts, and Strict Bounds
//!
//! - Zero disables a numeric limit (and `burst == 0` defaults to `rpm` when
//!   `rpm > 0`; `burst > 0` with `rpm == 0` is rejected by [`Limits::validate`]).
//! - `observe` accepts enforceable rule names: `rpm`, `concurrency`, `max_output`,
//!   `tpm`, `daily_tokens`, `daily_usd`, and `monthly_usd`. Observed rules emit
//!   warnings instead of rejecting while still advancing buckets/permits/windows
//!   (when a bound is available) so dry-run warnings reflect real traffic.
//! - Hard `tpm` / `daily_tokens` rules require `estimate.tokens`; hard `daily_usd`
//!   / `monthly_usd` rules require `estimate.micros`. Missing required bounds are
//!   rejected with `retry_after: None`.
//! - Budget rules (`tpm`, `daily_tokens`, `daily_usd`, `monthly_usd`) emit alert
//!   warnings whenever post-admission usage reaches `>= 80%` (checked with exact
//!   integer math: `used * 5 >= cap * 4`).
//!
//! # Reconciliation, Unresolved Reservations, and Pruning
//!
//! - On [`finish`], trusted usage adjusts each window that was actually reserved
//!   (refunding unused headroom or charging overages above the estimate). Missing
//!   usage for a tracked dimension retains the conservative reservation unchanged
//!   and moves the request to `unresolved`; it never refunds on missing data.
//! - [`unresolved`] returns up to 100 latest outstanding `unresolved` requests as
//!   `[{id, tokens, micros}]`, ordered newest-first (`created_ms DESC, rowid DESC`).
//! - [`resolve`] applies an operator's explicit `(tokens, micros)` values to an
//!   `unresolved` request, adjusting any live windows and marking it `resolved`.
//!   Pruned historical windows (e.g. an expired minute) are skipped cleanly while
//!   live day/month windows still reconcile.
//! - [`prune`] enforces bounded storage by deleting expired windows, idle buckets
//!   well past their full-refill timestamp (avoiding premature refill of large,
//!   slow-refilling buckets), and old `done`/`resolved` request rows (plus a cap
//!   of [`MAX_FINISHED_REQUESTS`] retained finished rows). `active` and
//!   `unresolved` rows are never pruned.
//!
//! # Checked Math and Bounds
//!
//! SQLite stores `INTEGER` as signed 64-bit, so rates/bursts are capped at
//! `i64::MAX / 60_000`, token/micro limits and stored values at `i64::MAX`, and
//! USD limits at `9_223_372_036_854_774_784` micros (exact IEEE-754 value below
//! `i64::MAX`). Arithmetic uses checked `u64`/`i64`/`u128` operations throughout.

use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;

/// Sub-units per single request in a durable token bucket (milliseconds per minute).
const BUCKET_UNIT: u64 = 60_000;
/// Maximum `rpm` or `burst` so `capacity * BUCKET_UNIT` fits in signed 64-bit SQLite `INTEGER`.
const MAX_BUCKET_RATE: u64 = (i64::MAX as u64) / BUCKET_UNIT;
/// Largest exact IEEE-754 `f64` strictly below `i64::MAX` (`2^63 - 1024`).
const MAX_USD_MICROS_F64: f64 = 9_223_372_036_854_774_784.0;
const MICROS_PER_USD_F64: f64 = 1_000_000.0;

const MS_PER_SEC: i64 = 1_000;
const MS_PER_MINUTE: i64 = 60 * MS_PER_SEC;
const MS_PER_DAY: i64 = 86_400 * MS_PER_SEC;

/// Retention durations past window end / bucket full time / request creation.
const MINUTE_RETENTION_MS: i64 = MS_PER_DAY;
const DAY_RETENTION_MS: i64 = 35 * MS_PER_DAY;
const MONTH_RETENTION_MS: i64 = 400 * MS_PER_DAY;
const BUCKET_RETENTION_MS: i64 = 7 * MS_PER_DAY;
const REQUEST_RETENTION_MS: i64 = 7 * MS_PER_DAY;
const MAX_FINISHED_REQUESTS: i64 = 50_000;
const MAX_UNRESOLVED_LIST: i64 = 100;

const VALID_OBSERVE_FIELDS: &[&str] = &[
    "rpm",
    "concurrency",
    "max_output",
    "tpm",
    "daily_tokens",
    "daily_usd",
    "monthly_usd",
];

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Limits {
    pub rpm: u64,
    pub burst: u64,
    pub concurrency: u64,
    pub max_output: u64,
    pub tpm: u64,
    pub daily_tokens: u64,
    pub daily_usd: f64,
    pub monthly_usd: f64,
    pub observe: Vec<String>,
}

impl Limits {
    /// Validate limit values, bounds, and `observe` field names.
    ///
    /// Valid `observe` entries are: `rpm`, `concurrency`, `max_output`, `tpm`,
    /// `daily_tokens`, `daily_usd`, and `monthly_usd`. `burst` configures the
    /// `rpm` token-bucket capacity (defaulting to `rpm` when zero) and cannot
    /// be non-zero when `rpm == 0`.
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.rpm <= MAX_BUCKET_RATE,
            "rpm exceeds maximum supported value ({MAX_BUCKET_RATE})"
        );
        ensure!(
            self.burst <= MAX_BUCKET_RATE,
            "burst exceeds maximum supported value ({MAX_BUCKET_RATE})"
        );
        ensure!(self.burst == 0 || self.rpm > 0, "burst requires rpm > 0");
        ensure!(
            self.concurrency <= i64::MAX as u64,
            "concurrency exceeds maximum supported value"
        );
        ensure!(
            self.max_output <= i64::MAX as u64,
            "max_output exceeds maximum supported value"
        );
        ensure!(
            self.tpm <= i64::MAX as u64,
            "tpm exceeds maximum supported value"
        );
        ensure!(
            self.daily_tokens <= i64::MAX as u64,
            "daily_tokens exceeds maximum supported value"
        );
        usd_to_micros(self.daily_usd, "daily_usd")?;
        usd_to_micros(self.monthly_usd, "monthly_usd")?;
        for field in &self.observe {
            ensure!(
                VALID_OBSERVE_FIELDS.contains(&field.as_str()),
                "unknown observe field '{field}' (expected one of: {})",
                VALID_OBSERVE_FIELDS.join(", ")
            );
        }
        Ok(())
    }

    fn is_observed(&self, field: &str) -> bool {
        self.observe.iter().any(|entry| entry == field)
    }

    fn bucket_capacity(&self) -> u64 {
        if self.burst > 0 { self.burst } else { self.rpm }
    }
}

/// Caller-supplied conservative upper bounds for an incoming request.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Estimate {
    pub tokens: Option<u64>,
    pub micros: Option<u64>,
    pub output: u64,
}

/// Rejection returned when any hard limit or required bound fails.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rejection {
    pub reason: String,
    pub retry_after: Option<u64>,
}

/// Successful admission along with any observe-mode or `>= 80%` budget alerts.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Admission {
    pub warnings: Vec<String>,
}

/// Create the tables and indexes owned by this module. Safe to call repeatedly.
pub fn init(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS limit_buckets (
            scope TEXT PRIMARY KEY,
            tokens_units INTEGER NOT NULL,
            updated_ms INTEGER NOT NULL,
            full_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_limit_buckets_full ON limit_buckets(full_at_ms);

        CREATE TABLE IF NOT EXISTS limit_windows (
            scope TEXT NOT NULL,
            kind TEXT NOT NULL,
            window_key TEXT NOT NULL,
            period_end_ms INTEGER NOT NULL,
            tokens INTEGER NOT NULL DEFAULT 0,
            micros INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (scope, kind, window_key)
        );
        CREATE INDEX IF NOT EXISTS idx_limit_windows_end ON limit_windows(period_end_ms);

        CREATE TABLE IF NOT EXISTS limit_requests (
            id TEXT PRIMARY KEY,
            state TEXT NOT NULL,
            created_ms INTEGER NOT NULL,
            minute_key TEXT NOT NULL,
            day_key TEXT NOT NULL,
            month_key TEXT NOT NULL,
            tokens INTEGER NOT NULL,
            micros INTEGER NOT NULL,
            tokens_tracked INTEGER NOT NULL,
            micros_tracked INTEGER NOT NULL,
            tokens_unresolved INTEGER NOT NULL,
            micros_unresolved INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_limit_requests_state ON limit_requests(state, created_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_limit_requests_created ON limit_requests(created_ms);

        CREATE TABLE IF NOT EXISTS limit_scope_reservations (
            request_id TEXT NOT NULL,
            scope TEXT NOT NULL,
            active INTEGER NOT NULL,
            has_minute INTEGER NOT NULL,
            has_day_tokens INTEGER NOT NULL,
            has_day_usd INTEGER NOT NULL,
            has_month_usd INTEGER NOT NULL,
            PRIMARY KEY (request_id, scope)
        );
        CREATE INDEX IF NOT EXISTS idx_limit_scope_active ON limit_scope_reservations(scope, active);",
    )?;
    Ok(())
}

/// Atomically evaluate and reserve every scope for request `id`.
///
/// Must be called inside the caller's SQLite `BEGIN IMMEDIATE` transaction; the
/// caller commits only on `Ok(Ok(_))`. No database writes are executed if any
/// hard check rejects or returns an error.
#[cfg(test)]
pub fn admit(
    db: &Connection,
    id: &str,
    now_ms: i64,
    scopes: &[(String, Limits)],
    estimate: &Estimate,
) -> Result<Result<Admission, Rejection>> {
    admit_step(db, id, now_ms, scopes, estimate, None)
}

// Sequential review calls share the outer request's active permits in common
// scopes. Each call still takes its own token, spend and rate reservation.
pub(super) fn admit_step(
    db: &Connection,
    id: &str,
    now_ms: i64,
    scopes: &[(String, Limits)],
    estimate: &Estimate,
    parent: Option<&str>,
) -> Result<Result<Admission, Rejection>> {
    ensure!(!id.is_empty(), "request id must not be empty");
    ensure!(now_ms >= 0, "now_ms must be non-negative");

    let mut seen_scopes = BTreeSet::new();
    for (scope, limits) in scopes {
        ensure!(!scope.trim().is_empty(), "limit scope must not be empty");
        ensure!(
            seen_scopes.insert(scope.as_str()),
            "duplicate limit scope: {scope}"
        );
        limits
            .validate()
            .with_context(|| format!("invalid limits for scope '{scope}'"))?;
    }

    if scopes.is_empty() {
        return Ok(Ok(Admission {
            warnings: Vec::new(),
        }));
    }

    let duplicate: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM limit_requests WHERE id = ?1)",
        [id],
        |r| r.get(0),
    )?;
    ensure!(!duplicate, "duplicate request id: {id}");

    let windows = Windows::from_ms(now_ms)?;
    let mut warnings = Vec::new();
    let mut bucket_updates = Vec::new();
    let mut scope_plans = Vec::with_capacity(scopes.len());
    let mut tokens_tracked = false;
    let mut micros_tracked = false;

    for (scope, limits) in scopes {
        if limits.max_output > 0 && estimate.output > limits.max_output {
            let reason = format!(
                "scope={scope} field=max_output exceeded (requested={}, limit={})",
                estimate.output, limits.max_output
            );
            if limits.is_observed("max_output") {
                warnings.push(format!("observe would reject: {reason}"));
            } else {
                return Ok(Err(Rejection {
                    reason,
                    retry_after: None,
                }));
            }
        }

        if limits.concurrency > 0 {
            let active = nonneg_u64(
                db.query_row(
                    "SELECT COUNT(*) FROM limit_scope_reservations WHERE scope = ?1 AND active = 1 AND request_id IS NOT ?2",
                    params![scope,parent],
                    |r| r.get::<_, i64>(0),
                )?,
                "active permits",
            )?;
            if active >= limits.concurrency {
                let reason = format!(
                    "scope={scope} field=concurrency exceeded (active={active}, limit={})",
                    limits.concurrency
                );
                if limits.is_observed("concurrency") {
                    warnings.push(format!("observe would reject: {reason}"));
                } else {
                    return Ok(Err(Rejection {
                        reason,
                        retry_after: None,
                    }));
                }
            }
        }

        if limits.rpm > 0 {
            let capacity = limits.bucket_capacity();
            let cap_units = capacity
                .checked_mul(BUCKET_UNIT)
                .context("token bucket capacity overflow")?;
            let stored: Option<(i64, i64)> = db
                .query_row(
                    "SELECT tokens_units, updated_ms FROM limit_buckets WHERE scope = ?1",
                    [scope],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;

            let (available_units, next_updated_ms) = match stored {
                None => (cap_units, now_ms),
                Some((raw_units, updated_ms)) => {
                    let prev_units = nonneg_u64(raw_units, "bucket tokens")?;
                    if now_ms >= updated_ms {
                        let elapsed_ms = nonneg_u64(
                            now_ms
                                .checked_sub(updated_ms)
                                .context("clock delta overflow")?,
                            "elapsed ms",
                        )?;
                        let added = u128::from(elapsed_ms)
                            .checked_mul(u128::from(limits.rpm))
                            .context("bucket refill overflow")?;
                        let total = u128::from(prev_units)
                            .checked_add(added)
                            .context("bucket refill sum overflow")?
                            .min(u128::from(cap_units));
                        let refilled = u64::try_from(total).context("bucket units overflow")?;
                        (refilled, now_ms)
                    } else {
                        // Backward clock jump: preserve existing balance and timestamp so no free refill accrues.
                        (prev_units.min(cap_units), updated_ms)
                    }
                }
            };

            let next_units = if available_units >= BUCKET_UNIT {
                available_units
                    .checked_sub(BUCKET_UNIT)
                    .context("bucket decrement underflow")?
            } else {
                let deficit = BUCKET_UNIT
                    .checked_sub(available_units)
                    .context("bucket deficit underflow")?;
                let wait_ms = deficit.div_ceil(limits.rpm);
                let retry_after = wait_ms.div_ceil(MS_PER_SEC as u64).max(1);
                let reason = format!(
                    "scope={scope} field=rpm exceeded (limit={}/min, burst={capacity})",
                    limits.rpm
                );
                if limits.is_observed("rpm") {
                    warnings.push(format!(
                        "observe would reject: {reason} (retry_after={retry_after}s)"
                    ));
                    available_units
                } else {
                    return Ok(Err(Rejection {
                        reason,
                        retry_after: Some(retry_after),
                    }));
                }
            };

            let full_deficit = cap_units
                .checked_sub(next_units)
                .context("bucket full deficit underflow")?;
            let full_wait_ms = full_deficit.div_ceil(limits.rpm);
            let full_at_ms = i64::try_from(full_wait_ms)
                .ok()
                .and_then(|ms| next_updated_ms.checked_add(ms))
                .unwrap_or(i64::MAX);

            bucket_updates.push(BucketUpdate {
                scope: scope.as_str(),
                tokens_units: to_i64(next_units, "bucket tokens")?,
                updated_ms: next_updated_ms,
                full_at_ms,
            });
        }

        let has_minute = if limits.tpm > 0 {
            match check_window(
                db,
                scope,
                "minute",
                &windows.minute_key,
                "tpm",
                "tokens",
                "tokens",
                estimate.tokens,
                limits.tpm,
                windows.minute_retry_after,
                limits.is_observed("tpm"),
                &mut warnings,
            )? {
                WindowDecision::Allow { reserve } => reserve,
                WindowDecision::Reject(rejection) => return Ok(Err(rejection)),
            }
        } else {
            false
        };

        let has_day_tokens = if limits.daily_tokens > 0 {
            match check_window(
                db,
                scope,
                "day",
                &windows.day_key,
                "daily_tokens",
                "tokens",
                "tokens",
                estimate.tokens,
                limits.daily_tokens,
                windows.day_retry_after,
                limits.is_observed("daily_tokens"),
                &mut warnings,
            )? {
                WindowDecision::Allow { reserve } => reserve,
                WindowDecision::Reject(rejection) => return Ok(Err(rejection)),
            }
        } else {
            false
        };

        let daily_micros = usd_to_micros(limits.daily_usd, "daily_usd")?;
        let has_day_usd = if daily_micros > 0 {
            match check_window(
                db,
                scope,
                "day",
                &windows.day_key,
                "daily_usd",
                "micros",
                "micros",
                estimate.micros,
                daily_micros,
                windows.day_retry_after,
                limits.is_observed("daily_usd"),
                &mut warnings,
            )? {
                WindowDecision::Allow { reserve } => reserve,
                WindowDecision::Reject(rejection) => return Ok(Err(rejection)),
            }
        } else {
            false
        };

        let monthly_micros = usd_to_micros(limits.monthly_usd, "monthly_usd")?;
        let has_month_usd = if monthly_micros > 0 {
            match check_window(
                db,
                scope,
                "month",
                &windows.month_key,
                "monthly_usd",
                "micros",
                "micros",
                estimate.micros,
                monthly_micros,
                windows.month_retry_after,
                limits.is_observed("monthly_usd"),
                &mut warnings,
            )? {
                WindowDecision::Allow { reserve } => reserve,
                WindowDecision::Reject(rejection) => return Ok(Err(rejection)),
            }
        } else {
            false
        };

        tokens_tracked |= has_minute || has_day_tokens;
        micros_tracked |= has_day_usd || has_month_usd;
        scope_plans.push(ScopePlan {
            scope: scope.as_str(),
            has_minute,
            has_day_tokens,
            has_day_usd,
            has_month_usd,
        });
    }

    // All scopes passed; apply durable writes atomically inside caller's transaction.
    let reserved_tokens = if tokens_tracked {
        estimate.tokens.unwrap_or(0)
    } else {
        0
    };
    let reserved_micros = if micros_tracked {
        estimate.micros.unwrap_or(0)
    } else {
        0
    };
    let reserved_tokens_i64 = to_i64(reserved_tokens, "reserved tokens")?;
    let reserved_micros_i64 = to_i64(reserved_micros, "reserved micros")?;

    for b in bucket_updates {
        db.execute(
            "INSERT INTO limit_buckets (scope, tokens_units, updated_ms, full_at_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(scope) DO UPDATE SET
                 tokens_units = excluded.tokens_units,
                 updated_ms = excluded.updated_ms,
                 full_at_ms = excluded.full_at_ms",
            params![b.scope, b.tokens_units, b.updated_ms, b.full_at_ms],
        )?;
    }

    db.execute(
        "INSERT INTO limit_requests (
            id, state, created_ms, minute_key, day_key, month_key,
            tokens, micros, tokens_tracked, micros_tracked,
            tokens_unresolved, micros_unresolved
        ) VALUES (?1, 'active', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, 0)",
        params![
            id,
            now_ms,
            windows.minute_key,
            windows.day_key,
            windows.month_key,
            reserved_tokens_i64,
            reserved_micros_i64,
            i64::from(tokens_tracked),
            i64::from(micros_tracked),
        ],
    )?;

    for plan in scope_plans {
        if plan.has_minute {
            add_to_window(
                db,
                plan.scope,
                "minute",
                &windows.minute_key,
                windows.minute_end_ms,
                reserved_tokens,
                0,
            )?;
        }
        if plan.has_day_tokens || plan.has_day_usd {
            let add_t = if plan.has_day_tokens {
                reserved_tokens
            } else {
                0
            };
            let add_m = if plan.has_day_usd { reserved_micros } else { 0 };
            add_to_window(
                db,
                plan.scope,
                "day",
                &windows.day_key,
                windows.day_end_ms,
                add_t,
                add_m,
            )?;
        }
        if plan.has_month_usd {
            add_to_window(
                db,
                plan.scope,
                "month",
                &windows.month_key,
                windows.month_end_ms,
                0,
                reserved_micros,
            )?;
        }

        db.execute(
            "INSERT INTO limit_scope_reservations (
                request_id, scope, active,
                has_minute, has_day_tokens, has_day_usd, has_month_usd
            ) VALUES (?1, ?2, NOT EXISTS(SELECT 1 FROM limit_scope_reservations WHERE scope=?2 AND request_id=?7 AND active=1), ?3, ?4, ?5, ?6)",
            params![
                id,
                plan.scope,
                i64::from(plan.has_minute),
                i64::from(plan.has_day_tokens),
                i64::from(plan.has_day_usd),
                i64::from(plan.has_month_usd),
                parent,
            ],
        )?;
    }

    Ok(Ok(Admission { warnings }))
}

/// Complete or cancel an admitted request inside the caller's transaction.
///
/// Releases concurrency permits, reconciles tracked dimensions where trusted
/// usage is provided (refunding headroom or charging overages), and retains the
/// conservative reservation as `unresolved` for any missing tracked dimension.
/// Safe and idempotent if `id` is unknown or no longer `active`.
pub fn finish(db: &Connection, id: &str, tokens: Option<u64>, micros: Option<u64>) -> Result<()> {
    let row = load_request(db, id)?;
    let Some(req) = row else {
        return Ok(());
    };
    if req.state != "active" {
        return Ok(());
    }

    let scopes = load_scope_reservations(db, id)?;
    let (new_tokens, tokens_unresolved) = if req.tokens_tracked {
        match tokens {
            Some(actual) => {
                to_i64(actual, "actual tokens")?;
                reconcile_token_windows(db, &req, &scopes, req.tokens, actual)?;
                (actual, false)
            }
            None => (req.tokens, true),
        }
    } else {
        (tokens.unwrap_or(req.tokens), false)
    };
    let (new_micros, micros_unresolved) = if req.micros_tracked {
        match micros {
            Some(actual) => {
                to_i64(actual, "actual micros")?;
                reconcile_micro_windows(db, &req, &scopes, req.micros, actual)?;
                (actual, false)
            }
            None => (req.micros, true),
        }
    } else {
        (micros.unwrap_or(req.micros), false)
    };

    let new_tokens_i64 = to_i64(new_tokens, "final tokens")?;
    let new_micros_i64 = to_i64(new_micros, "final micros")?;
    let new_state = if tokens_unresolved || micros_unresolved {
        "unresolved"
    } else {
        "done"
    };

    db.execute(
        "UPDATE limit_scope_reservations SET active = 0 WHERE request_id = ?1",
        [id],
    )?;
    db.execute(
        "UPDATE limit_requests
         SET state = ?1, tokens = ?2, micros = ?3,
             tokens_unresolved = ?4, micros_unresolved = ?5
         WHERE id = ?6 AND state = 'active'",
        params![
            new_state,
            new_tokens_i64,
            new_micros_i64,
            i64::from(tokens_unresolved),
            i64::from(micros_unresolved),
            id,
        ],
    )?;
    Ok(())
}

/// Release all stale in-flight permits at exclusive process restart while
/// retaining conservative reservations for tracked budgets as `unresolved`.
/// Safe and idempotent to call multiple times.
pub fn recover(db: &Connection) -> Result<()> {
    db.execute(
        "UPDATE limit_scope_reservations SET active = 0 WHERE active = 1",
        [],
    )?;
    db.execute(
        "UPDATE limit_requests
         SET state = CASE
                 WHEN tokens_tracked = 1 OR micros_tracked = 1 THEN 'unresolved'
                 ELSE 'done'
             END,
             tokens_unresolved = tokens_tracked,
             micros_unresolved = micros_tracked
         WHERE state = 'active'",
        [],
    )?;
    Ok(())
}

/// Return up to 100 latest outstanding `unresolved` requests as
/// `[{"id": ..., "tokens": ..., "micros": ...}]`.
pub fn unresolved(db: &Connection) -> Result<Value> {
    let mut stmt = db.prepare(
        "SELECT id, tokens, micros
         FROM limit_requests
         WHERE state = 'unresolved'
         ORDER BY created_ms DESC, rowid DESC
         LIMIT ?1",
    )?;
    let rows = stmt.query_map([MAX_UNRESOLVED_LIST], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?,
        ))
    })?;
    let mut items = Vec::new();
    for row in rows {
        let (id, raw_tokens, raw_micros) = row?;
        let tokens = nonneg_u64(raw_tokens, "unresolved tokens")?;
        let micros = nonneg_u64(raw_micros, "unresolved micros")?;
        items.push(json!({ "id": id, "tokens": tokens, "micros": micros }));
    }
    Ok(Value::Array(items))
}

/// Explicitly settle an `unresolved` request after operator review.
///
/// Adjusts live windows for any tracked dimensions from the previously recorded
/// values to `(tokens, micros)` and marks the request `resolved`. Errors if the
/// request does not exist or is not currently `unresolved`.
pub fn resolve(db: &Connection, id: &str, tokens: u64, micros: u64) -> Result<()> {
    let req =
        load_request(db, id)?.with_context(|| format!("unresolved request not found: {id}"))?;
    ensure!(
        req.state == "unresolved",
        "request '{id}' is in state '{}', expected 'unresolved'",
        req.state
    );
    let tokens_i64 = to_i64(tokens, "resolved tokens")?;
    let micros_i64 = to_i64(micros, "resolved micros")?;

    let scopes = load_scope_reservations(db, id)?;
    if req.tokens_tracked {
        reconcile_token_windows(db, &req, &scopes, req.tokens, tokens)?;
    }
    if req.micros_tracked {
        reconcile_micro_windows(db, &req, &scopes, req.micros, micros)?;
    }

    db.execute(
        "UPDATE limit_requests
         SET state = 'resolved', tokens = ?1, micros = ?2,
             tokens_unresolved = 0, micros_unresolved = 0
         WHERE id = ?3 AND state = 'unresolved'",
        params![tokens_i64, micros_i64, id],
    )?;
    Ok(())
}

/// Bound storage by removing expired windows, long-full buckets, and old
/// `done`/`resolved` request records (plus excess finished records beyond
/// [`MAX_FINISHED_REQUESTS`]). Never deletes `active` or `unresolved` rows.
pub fn prune(db: &Connection, now_ms: i64) -> Result<()> {
    ensure!(now_ms >= 0, "now_ms must be non-negative");

    let minute_cutoff = now_ms.saturating_sub(MINUTE_RETENTION_MS);
    let day_cutoff = now_ms.saturating_sub(DAY_RETENTION_MS);
    let month_cutoff = now_ms.saturating_sub(MONTH_RETENTION_MS);
    let bucket_cutoff = now_ms.saturating_sub(BUCKET_RETENTION_MS);
    let request_cutoff = now_ms.saturating_sub(REQUEST_RETENTION_MS);

    db.execute(
        "DELETE FROM limit_windows
         WHERE (kind = 'minute' AND period_end_ms <= ?1)
            OR (kind = 'day' AND period_end_ms <= ?2)
            OR (kind = 'month' AND period_end_ms <= ?3)",
        params![minute_cutoff, day_cutoff, month_cutoff],
    )?;
    db.execute(
        "DELETE FROM limit_buckets WHERE full_at_ms <= ?1",
        [bucket_cutoff],
    )?;

    // Explicitly delete child rows rather than relying on PRAGMA foreign_keys.
    db.execute(
        "DELETE FROM limit_scope_reservations
         WHERE request_id IN (
             SELECT id FROM limit_requests
             WHERE state IN ('done', 'resolved') AND created_ms <= ?1
         )",
        [request_cutoff],
    )?;
    db.execute(
        "DELETE FROM limit_requests
         WHERE state IN ('done', 'resolved') AND created_ms <= ?1",
        [request_cutoff],
    )?;

    db.execute(
        "DELETE FROM limit_scope_reservations
         WHERE request_id IN (
             SELECT id FROM limit_requests
             WHERE state IN ('done', 'resolved')
             ORDER BY created_ms DESC, rowid DESC
             LIMIT -1 OFFSET ?1
         )",
        [MAX_FINISHED_REQUESTS],
    )?;
    db.execute(
        "DELETE FROM limit_requests
         WHERE state IN ('done', 'resolved')
           AND rowid IN (
               SELECT rowid FROM limit_requests
               WHERE state IN ('done', 'resolved')
               ORDER BY created_ms DESC, rowid DESC
               LIMIT -1 OFFSET ?1
           )",
        [MAX_FINISHED_REQUESTS],
    )?;
    Ok(())
}

// --- Internal helpers ---

struct BucketUpdate<'a> {
    scope: &'a str,
    tokens_units: i64,
    updated_ms: i64,
    full_at_ms: i64,
}

struct ScopePlan<'a> {
    scope: &'a str,
    has_minute: bool,
    has_day_tokens: bool,
    has_day_usd: bool,
    has_month_usd: bool,
}

struct RequestRecord {
    state: String,
    minute_key: String,
    day_key: String,
    month_key: String,
    tokens: u64,
    micros: u64,
    tokens_tracked: bool,
    micros_tracked: bool,
}

struct ScopeReservation {
    scope: String,
    has_minute: bool,
    has_day_tokens: bool,
    has_day_usd: bool,
    has_month_usd: bool,
}

enum WindowDecision {
    Allow { reserve: bool },
    Reject(Rejection),
}

struct Windows {
    minute_key: String,
    minute_end_ms: i64,
    minute_retry_after: u64,
    day_key: String,
    day_end_ms: i64,
    day_retry_after: u64,
    month_key: String,
    month_end_ms: i64,
    month_retry_after: u64,
}

impl Windows {
    fn from_ms(now_ms: i64) -> Result<Self> {
        let minute_id = now_ms / MS_PER_MINUTE;
        let minute_end_ms = minute_id
            .checked_add(1)
            .and_then(|m| m.checked_mul(MS_PER_MINUTE))
            .context("minute window boundary overflow")?;
        let minute_retry_after = retry_after_secs(minute_end_ms, now_ms)?;

        let day_id = now_ms / MS_PER_DAY;
        let day_end_ms = day_id
            .checked_add(1)
            .and_then(|d| d.checked_mul(MS_PER_DAY))
            .context("day window boundary overflow")?;
        let day_retry_after = retry_after_secs(day_end_ms, now_ms)?;

        let (year, month, day) = civil_from_days(day_id);
        let (next_year, next_month) = if month == 12 {
            (
                year.checked_add(1).context("month window year overflow")?,
                1,
            )
        } else {
            (year, month + 1)
        };
        let month_end_ms = days_from_civil(next_year, next_month, 1)
            .checked_mul(MS_PER_DAY)
            .context("month window boundary overflow")?;
        let month_retry_after = retry_after_secs(month_end_ms, now_ms)?;

        Ok(Self {
            minute_key: minute_id.to_string(),
            minute_end_ms,
            minute_retry_after,
            day_key: format!("{year:04}-{month:02}-{day:02}"),
            day_end_ms,
            day_retry_after,
            month_key: format!("{year:04}-{month:02}"),
            month_end_ms,
            month_retry_after,
        })
    }
}

fn retry_after_secs(end_ms: i64, now_ms: i64) -> Result<u64> {
    let rem_ms = nonneg_u64(
        end_ms
            .checked_sub(now_ms)
            .context("window remaining overflow")?,
        "window remaining ms",
    )?;
    Ok(rem_ms.div_ceil(MS_PER_SEC as u64).max(1))
}

/// Howard Hinnant's exact civil-date conversion from days since 1970-01-01 (UTC).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

/// Inverse of [`civil_from_days`]: UTC days since 1970-01-01 for `(year, month, day)`.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

fn usd_to_micros(usd: f64, field: &str) -> Result<u64> {
    ensure!(
        usd.is_finite() && usd >= 0.0,
        "{field} must be finite and non-negative"
    );
    if usd == 0.0 {
        return Ok(0);
    }
    let scaled = (usd * MICROS_PER_USD_F64).round();
    ensure!(
        scaled.is_finite() && scaled <= MAX_USD_MICROS_F64,
        "{field} exceeds maximum supported value"
    );
    let micros = scaled as u64;
    ensure!(
        micros > 0,
        "{field} must be at least 0.000001 USD (1 micro) or 0 to disable"
    );
    Ok(micros)
}

fn nonneg_u64(value: i64, label: &str) -> Result<u64> {
    u64::try_from(value).with_context(|| format!("negative {label} in database: {value}"))
}

fn to_i64(value: u64, label: &str) -> Result<i64> {
    i64::try_from(value).with_context(|| format!("{label} exceeds i64::MAX: {value}"))
}

#[allow(clippy::too_many_arguments)]
fn check_window(
    db: &Connection,
    scope: &str,
    kind: &str,
    window_key: &str,
    field: &str,
    column: &str,
    unit: &str,
    estimate_opt: Option<u64>,
    cap: u64,
    retry_after: u64,
    observed: bool,
    warnings: &mut Vec<String>,
) -> Result<WindowDecision> {
    let Some(requested) = estimate_opt else {
        let reason =
            format!("scope={scope} field={field} missing estimate.{unit} (limit={cap} {unit})");
        if observed {
            warnings.push(format!("observe would reject: {reason}"));
            return Ok(WindowDecision::Allow { reserve: false });
        }
        return Ok(WindowDecision::Reject(Rejection {
            reason,
            retry_after: None,
        }));
    };

    let sql = match column {
        "tokens" => {
            "SELECT tokens FROM limit_windows WHERE scope = ?1 AND kind = ?2 AND window_key = ?3"
        }
        "micros" => {
            "SELECT micros FROM limit_windows WHERE scope = ?1 AND kind = ?2 AND window_key = ?3"
        }
        other => bail!("invalid window column: {other}"),
    };
    let used = match db
        .query_row(sql, params![scope, kind, window_key], |r| {
            r.get::<_, i64>(0)
        })
        .optional()?
    {
        Some(v) => nonneg_u64(v, field)?,
        None => 0,
    };

    let new_total_opt = used.checked_add(requested);
    let exceeded = new_total_opt.is_none_or(|total| total > cap);
    if exceeded {
        let reason = format!(
            "scope={scope} field={field} exceeded (used={used}, requested={requested}, limit={cap} {unit})"
        );
        if observed {
            let total = new_total_opt
                .with_context(|| format!("observed {field} overflow for scope '{scope}'"))?;
            to_i64(total, field)?;
            warnings.push(format!("observe would reject: {reason}"));
            return Ok(WindowDecision::Allow { reserve: true });
        }
        let retry = if requested > cap {
            None
        } else {
            Some(retry_after)
        };
        return Ok(WindowDecision::Reject(Rejection {
            reason,
            retry_after: retry,
        }));
    }

    let new_total = new_total_opt.expect("exceeded is false when checked_add is Some");
    to_i64(new_total, field)?;
    // Exact >= 80% check without floating point: new_total / cap >= 4 / 5.
    let lhs = u128::from(new_total)
        .checked_mul(5)
        .context("alert lhs overflow")?;
    let rhs = u128::from(cap)
        .checked_mul(4)
        .context("alert rhs overflow")?;
    if lhs >= rhs {
        let pct = u128::from(new_total)
            .checked_mul(100)
            .context("alert pct overflow")?
            / u128::from(cap);
        warnings.push(format!(
            "scope={scope} field={field} alert: {new_total}/{cap} {unit} ({pct}%) >= 80%"
        ));
    }
    Ok(WindowDecision::Allow { reserve: true })
}

fn add_to_window(
    db: &Connection,
    scope: &str,
    kind: &str,
    window_key: &str,
    period_end_ms: i64,
    add_tokens: u64,
    add_micros: u64,
) -> Result<()> {
    let existing: Option<(i64, i64)> = db
        .query_row(
            "SELECT tokens, micros FROM limit_windows
             WHERE scope = ?1 AND kind = ?2 AND window_key = ?3",
            params![scope, kind, window_key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let (cur_t, cur_m) = match existing {
        Some((t, m)) => (
            nonneg_u64(t, "window tokens")?,
            nonneg_u64(m, "window micros")?,
        ),
        None => (0, 0),
    };
    let next_t = to_i64(
        cur_t
            .checked_add(add_tokens)
            .context("window tokens overflow")?,
        "window tokens",
    )?;
    let next_m = to_i64(
        cur_m
            .checked_add(add_micros)
            .context("window micros overflow")?,
        "window micros",
    )?;
    db.execute(
        "INSERT INTO limit_windows (scope, kind, window_key, period_end_ms, tokens, micros)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(scope, kind, window_key) DO UPDATE SET
             tokens = excluded.tokens,
             micros = excluded.micros",
        params![scope, kind, window_key, period_end_ms, next_t, next_m],
    )?;
    Ok(())
}

fn apply_window_reconcile(
    db: &Connection,
    scope: &str,
    kind: &str,
    window_key: &str,
    column: &str,
    old_val: u64,
    new_val: u64,
) -> Result<()> {
    if old_val == new_val {
        return Ok(());
    }
    let select_sql = match column {
        "tokens" => {
            "SELECT tokens FROM limit_windows WHERE scope = ?1 AND kind = ?2 AND window_key = ?3"
        }
        "micros" => {
            "SELECT micros FROM limit_windows WHERE scope = ?1 AND kind = ?2 AND window_key = ?3"
        }
        other => bail!("invalid window column: {other}"),
    };
    let Some(raw_current) = db
        .query_row(select_sql, params![scope, kind, window_key], |r| {
            r.get::<_, i64>(0)
        })
        .optional()?
    else {
        // Window was already pruned; do not resurrect historical buckets.
        return Ok(());
    };
    let current = nonneg_u64(raw_current, column)?;
    let updated = if new_val >= old_val {
        let inc = new_val.checked_sub(old_val).expect("new_val >= old_val");
        current
            .checked_add(inc)
            .context("window reconciliation overflow")?
    } else {
        let dec = old_val.checked_sub(new_val).expect("old_val > new_val");
        current.saturating_sub(dec)
    };
    let updated_i64 = to_i64(updated, column)?;
    let update_sql = match column {
        "tokens" => {
            "UPDATE limit_windows SET tokens = ?1 WHERE scope = ?2 AND kind = ?3 AND window_key = ?4"
        }
        "micros" => {
            "UPDATE limit_windows SET micros = ?1 WHERE scope = ?2 AND kind = ?3 AND window_key = ?4"
        }
        other => bail!("invalid window column: {other}"),
    };
    db.execute(update_sql, params![updated_i64, scope, kind, window_key])?;
    Ok(())
}

fn reconcile_token_windows(
    db: &Connection,
    req: &RequestRecord,
    scopes: &[ScopeReservation],
    old_tokens: u64,
    new_tokens: u64,
) -> Result<()> {
    for sr in scopes {
        if sr.has_minute {
            apply_window_reconcile(
                db,
                &sr.scope,
                "minute",
                &req.minute_key,
                "tokens",
                old_tokens,
                new_tokens,
            )?;
        }
        if sr.has_day_tokens {
            apply_window_reconcile(
                db,
                &sr.scope,
                "day",
                &req.day_key,
                "tokens",
                old_tokens,
                new_tokens,
            )?;
        }
    }
    Ok(())
}

fn reconcile_micro_windows(
    db: &Connection,
    req: &RequestRecord,
    scopes: &[ScopeReservation],
    old_micros: u64,
    new_micros: u64,
) -> Result<()> {
    for sr in scopes {
        if sr.has_day_usd {
            apply_window_reconcile(
                db,
                &sr.scope,
                "day",
                &req.day_key,
                "micros",
                old_micros,
                new_micros,
            )?;
        }
        if sr.has_month_usd {
            apply_window_reconcile(
                db,
                &sr.scope,
                "month",
                &req.month_key,
                "micros",
                old_micros,
                new_micros,
            )?;
        }
    }
    Ok(())
}

fn load_request(db: &Connection, id: &str) -> Result<Option<RequestRecord>> {
    let row = db
        .query_row(
            "SELECT state, minute_key, day_key, month_key,
                    tokens, micros, tokens_tracked, micros_tracked
             FROM limit_requests WHERE id = ?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, i64>(7)?,
                ))
            },
        )
        .optional()?;
    match row {
        None => Ok(None),
        Some((state, minute_key, day_key, month_key, t, m, tt, mt)) => Ok(Some(RequestRecord {
            state,
            minute_key,
            day_key,
            month_key,
            tokens: nonneg_u64(t, "request tokens")?,
            micros: nonneg_u64(m, "request micros")?,
            tokens_tracked: tt != 0,
            micros_tracked: mt != 0,
        })),
    }
}

fn load_scope_reservations(db: &Connection, id: &str) -> Result<Vec<ScopeReservation>> {
    let mut stmt = db.prepare(
        "SELECT scope, has_minute, has_day_tokens, has_day_usd, has_month_usd
         FROM limit_scope_reservations
         WHERE request_id = ?1",
    )?;
    let rows = stmt.query_map([id], |r| {
        Ok(ScopeReservation {
            scope: r.get(0)?,
            has_minute: r.get::<_, i64>(1)? != 0,
            has_day_tokens: r.get::<_, i64>(2)? != 0,
            has_day_usd: r.get::<_, i64>(3)? != 0,
            has_month_usd: r.get::<_, i64>(4)? != 0,
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(Into::into)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        init(&conn).unwrap(); // idempotent
        conn
    }

    fn utc_ms(year: i64, month: u32, day: u32, hour: i64, min: i64, sec: i64, ms: i64) -> i64 {
        let days = days_from_civil(year, month, day);
        days * MS_PER_DAY + hour * 3_600_000 + min * MS_PER_MINUTE + sec * MS_PER_SEC + ms
    }

    fn scope(name: &str, limits: Limits) -> (String, Limits) {
        (name.to_string(), limits)
    }

    fn est(tokens: Option<u64>, micros: Option<u64>, output: u64) -> Estimate {
        Estimate {
            tokens,
            micros,
            output,
        }
    }

    fn count_active(conn: &Connection, s: &str) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM limit_scope_reservations WHERE scope = ?1 AND active = 1",
            [s],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn window_pair(conn: &Connection, s: &str, kind: &str, key: &str) -> Option<(i64, i64)> {
        conn.query_row(
            "SELECT tokens, micros FROM limit_windows WHERE scope = ?1 AND kind = ?2 AND window_key = ?3",
            params![s, kind, key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .unwrap()
    }

    #[test]
    fn validate_and_serde_defaults() {
        let parsed: Limits = serde_json::from_str("{}").unwrap();
        parsed.validate().unwrap();
        assert_eq!(parsed.rpm, 0);
        assert!(parsed.observe.is_empty());

        // deny_unknown_fields enforced
        assert!(serde_json::from_str::<Limits>(r#"{"unknown":1}"#).is_err());

        // burst without rpm rejected
        assert!(
            Limits {
                burst: 5,
                ..Limits::default()
            }
            .validate()
            .is_err()
        );

        // non-finite, negative, sub-micro, and huge USD rejected
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -0.1, 1e-8, 1e15] {
            assert!(
                Limits {
                    daily_usd: bad,
                    ..Limits::default()
                }
                .validate()
                .is_err(),
                "expected daily_usd={bad} to fail"
            );
            assert!(
                Limits {
                    monthly_usd: bad,
                    ..Limits::default()
                }
                .validate()
                .is_err(),
                "expected monthly_usd={bad} to fail"
            );
        }

        // Exact rounding for classic IEEE-754 decimal edge case.
        assert_eq!(usd_to_micros(0.29, "daily_usd").unwrap(), 290_000);
        assert_eq!(usd_to_micros(-0.0, "daily_usd").unwrap(), 0);

        // Unknown observe field (including 'burst') rejected.
        for bad in ["burst", "tokens", ""] {
            assert!(
                Limits {
                    observe: vec![bad.to_string()],
                    ..Limits::default()
                }
                .validate()
                .is_err()
            );
        }

        // Overflow bounds rejected.
        assert!(
            Limits {
                rpm: MAX_BUCKET_RATE + 1,
                ..Limits::default()
            }
            .validate()
            .is_err()
        );
        assert!(
            Limits {
                daily_tokens: (i64::MAX as u64) + 1,
                ..Limits::default()
            }
            .validate()
            .is_err()
        );

        // All documented observe fields accepted.
        Limits {
            rpm: 10,
            burst: 5,
            concurrency: 2,
            max_output: 100,
            tpm: 1000,
            daily_tokens: 5000,
            daily_usd: 1.5,
            monthly_usd: 10.0,
            observe: VALID_OBSERVE_FIELDS.iter().map(|s| s.to_string()).collect(),
        }
        .validate()
        .unwrap();
    }

    #[test]
    fn frozen_clock_sixth_in_burst_rejected_then_refills() {
        let conn = db();
        let limits = Limits {
            rpm: 10,
            burst: 5,
            ..Limits::default()
        };
        let t0 = 1_700_000_000_000;

        for i in 1..=5 {
            let adm = admit(
                &conn,
                &format!("r{i}"),
                t0,
                &[scope("org:a", limits.clone())],
                &est(None, None, 0),
            )
            .unwrap()
            .unwrap();
            assert!(adm.warnings.is_empty());
        }

        let rej = admit(
            &conn,
            "r6",
            t0,
            &[scope("org:a", limits.clone())],
            &est(None, None, 0),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej.reason.contains("org:a"));
        assert!(rej.reason.contains("rpm"));
        assert_eq!(rej.retry_after, Some(6));

        // 5999ms elapsed: still 10 sub-units short.
        let rej2 = admit(
            &conn,
            "r6",
            t0 + 5_999,
            &[scope("org:a", limits.clone())],
            &est(None, None, 0),
        )
        .unwrap()
        .unwrap_err();
        assert_eq!(rej2.retry_after, Some(1));

        // Backward clock step grants no free tokens.
        let rej_back = admit(
            &conn,
            "r6",
            t0 - 60_000,
            &[scope("org:a", limits.clone())],
            &est(None, None, 0),
        )
        .unwrap()
        .unwrap_err();
        assert_eq!(rej_back.retry_after, Some(6));

        // Exact refill boundary (6000ms for 10 rpm): allowed.
        assert!(
            admit(
                &conn,
                "r6",
                t0 + 6_000,
                &[scope("org:a", limits.clone())],
                &est(None, None, 0),
            )
            .unwrap()
            .is_ok()
        );
        // Immediate 7th at t0 + 6000 rejected again.
        assert!(
            admit(
                &conn,
                "r7",
                t0 + 6_000,
                &[scope("org:a", limits)],
                &est(None, None, 0),
            )
            .unwrap()
            .is_err()
        );
    }

    #[test]
    fn default_burst_matches_rpm() {
        let conn = db();
        let limits = Limits {
            rpm: 3,
            burst: 0,
            ..Limits::default()
        };
        let t0 = 60_000;
        for i in 1..=3 {
            assert!(
                admit(
                    &conn,
                    &format!("d{i}"),
                    t0,
                    &[scope("k", limits.clone())],
                    &est(None, None, 0),
                )
                .unwrap()
                .is_ok()
            );
        }
        let rej = admit(&conn, "d4", t0, &[scope("k", limits)], &est(None, None, 0))
            .unwrap()
            .unwrap_err();
        assert_eq!(rej.retry_after, Some(20));
    }

    #[test]
    fn fifth_concurrent_rejected_and_release_is_idempotent() {
        let conn = db();
        let limits = Limits {
            concurrency: 4,
            ..Limits::default()
        };
        let t0 = 100_000;

        for i in 1..=4 {
            assert!(
                admit(
                    &conn,
                    &format!("c{i}"),
                    t0,
                    &[scope("svc", limits.clone())],
                    &est(None, None, 0),
                )
                .unwrap()
                .is_ok()
            );
        }
        let rej = admit(
            &conn,
            "c5",
            t0,
            &[scope("svc", limits.clone())],
            &est(None, None, 0),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej.reason.contains("svc"));
        assert!(rej.reason.contains("concurrency"));
        assert_eq!(rej.retry_after, None);

        // Releasing unknown ID or already-finished ID is a safe no-op.
        finish(&conn, "missing", None, None).unwrap();
        finish(&conn, "c1", None, None).unwrap();
        finish(&conn, "c1", None, None).unwrap();
        assert_eq!(count_active(&conn, "svc"), 3);

        assert!(
            admit(
                &conn,
                "c5",
                t0,
                &[scope("svc", limits)],
                &est(None, None, 0),
            )
            .unwrap()
            .is_ok()
        );
        assert_eq!(count_active(&conn, "svc"), 4);
    }

    #[test]
    fn scope_independence_and_atomicity_without_rollback() {
        let conn = db();
        let global = Limits {
            rpm: 2,
            burst: 2,
            daily_tokens: 1_000,
            ..Limits::default()
        };
        let tenant_a = Limits {
            concurrency: 1,
            ..Limits::default()
        };
        let tenant_b = Limits {
            concurrency: 1,
            ..Limits::default()
        };
        let t0 = utc_ms(2026, 6, 15, 12, 0, 0, 0);

        assert!(
            admit(
                &conn,
                "a1",
                t0,
                &[
                    scope("global", global.clone()),
                    scope("org:a", tenant_a.clone())
                ],
                &est(Some(400), None, 10),
            )
            .unwrap()
            .is_ok()
        );

        // org:a concurrency rejects; global bucket, day window, and permits must remain untouched.
        let rej = admit(
            &conn,
            "a2",
            t0,
            &[scope("global", global.clone()), scope("org:a", tenant_a)],
            &est(Some(400), None, 10),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej.reason.contains("org:a"));
        assert!(rej.reason.contains("concurrency"));
        assert_eq!(count_active(&conn, "global"), 1);
        assert_eq!(
            window_pair(&conn, "global", "day", "2026-06-15"),
            Some((400, 0))
        );

        // org:b is completely independent of org:a and still gets the 2nd global burst slot.
        assert!(
            admit(
                &conn,
                "b1",
                t0,
                &[scope("global", global.clone()), scope("org:b", tenant_b)],
                &est(Some(400), None, 10),
            )
            .unwrap()
            .is_ok()
        );
        assert_eq!(count_active(&conn, "global"), 2);
        assert_eq!(
            window_pair(&conn, "global", "day", "2026-06-15"),
            Some((800, 0))
        );

        // Duplicate id, duplicate scope, empty id, empty scope, negative now_ms rejected as errors.
        assert!(
            admit(
                &conn,
                "a1",
                t0,
                &[scope("x", Limits::default())],
                &est(None, None, 0)
            )
            .is_err()
        );
        assert!(
            admit(
                &conn,
                "dup-scope",
                t0,
                &[scope("x", Limits::default()), scope("x", Limits::default())],
                &est(None, None, 0),
            )
            .is_err()
        );
        assert!(admit(&conn, "", t0, &[], &est(None, None, 0)).is_err());
        assert!(
            admit(
                &conn,
                "ws",
                t0,
                &[scope("  ", Limits::default())],
                &est(None, None, 0)
            )
            .is_err()
        );
        assert!(admit(&conn, "neg", -1, &[], &est(None, None, 0)).is_err());

        // Empty scopes always admit without creating rows.
        assert!(
            admit(&conn, "noop", t0, &[], &est(None, None, 0))
                .unwrap()
                .is_ok()
        );
        finish(&conn, "noop", None, None).unwrap();
    }

    #[test]
    fn utc_minute_day_month_and_leap_year_windows() {
        let conn = db();
        let limits = Limits {
            tpm: 100,
            daily_tokens: 150,
            daily_usd: 1.0,
            monthly_usd: 1.5,
            ..Limits::default()
        };

        // Minute boundary.
        let t_min_end = utc_ms(2024, 2, 28, 23, 59, 59, 500);
        assert!(
            admit(
                &conn,
                "m1",
                t_min_end,
                &[scope("s", limits.clone())],
                &est(Some(100), Some(900_000), 10),
            )
            .unwrap()
            .is_ok()
        );
        let rej = admit(
            &conn,
            "m2",
            t_min_end,
            &[scope("s", limits.clone())],
            &est(Some(1), Some(1), 1),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej.reason.contains("tpm"));
        assert_eq!(rej.retry_after, Some(1));

        // Leap day 2024-02-29: new minute and new day, same month 2024-02.
        // Leaves 400_000 micros of daily headroom so leap2 specifically hits monthly_usd.
        let t_leap = utc_ms(2024, 2, 29, 0, 0, 0, 0);
        assert!(
            admit(
                &conn,
                "leap1",
                t_leap,
                &[scope("s", limits.clone())],
                &est(Some(100), Some(600_000), 10),
            )
            .unwrap()
            .is_ok()
        );
        assert_eq!(
            window_pair(&conn, "s", "month", "2024-02"),
            Some((0, 1_500_000))
        );

        // One second before March 1: month cap rejects with retry_after=1.
        let t_feb_end = utc_ms(2024, 2, 29, 23, 59, 59, 0);
        let rej_m = admit(
            &conn,
            "leap2",
            t_feb_end,
            &[scope("s", limits.clone())],
            &est(Some(1), Some(1), 1),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej_m.reason.contains("monthly_usd"));
        assert_eq!(rej_m.retry_after, Some(1));

        // 2024-03-01: new month resets monthly_usd.
        let t_mar = utc_ms(2024, 3, 1, 0, 0, 0, 0);
        assert!(
            admit(
                &conn,
                "mar1",
                t_mar,
                &[scope("s", limits.clone())],
                &est(Some(1), Some(100), 1),
            )
            .unwrap()
            .is_ok()
        );

        // Non-leap 2025-02-28 rolls directly into 2025-03-01.
        let t_2025_end = utc_ms(2025, 2, 28, 23, 59, 59, 0);
        let w = Windows::from_ms(t_2025_end).unwrap();
        assert_eq!(w.day_key, "2025-02-28");
        assert_eq!(w.month_key, "2025-02");
        assert_eq!(w.month_retry_after, 1);

        // Year rollover Dec -> Jan.
        let t_dec = utc_ms(2026, 12, 31, 23, 59, 59, 0);
        let wd = Windows::from_ms(t_dec).unwrap();
        assert_eq!(wd.month_key, "2026-12");
        assert_eq!(wd.month_retry_after, 1);
        let wj = Windows::from_ms(utc_ms(2027, 1, 1, 0, 0, 0, 0)).unwrap();
        assert_eq!(wj.day_key, "2027-01-01");
        assert_eq!(wj.month_key, "2027-01");

        // Cross-window reconciliation settles into original admission windows.
        finish(&conn, "m1", Some(40), Some(200_000)).unwrap();
        assert_eq!(
            window_pair(&conn, "s", "day", "2024-02-28"),
            Some((40, 200_000))
        );
        assert_eq!(
            window_pair(&conn, "s", "month", "2024-02"),
            Some((0, 800_000))
        );
    }

    #[test]
    fn hard_bounds_max_output_missing_estimates_and_overflow() {
        let conn = db();
        let t0 = utc_ms(2026, 5, 1, 10, 0, 0, 0);

        let rej_out = admit(
            &conn,
            "o1",
            t0,
            &[scope(
                "s",
                Limits {
                    max_output: 128,
                    ..Limits::default()
                },
            )],
            &est(None, None, 129),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej_out.reason.contains("max_output"));
        assert_eq!(rej_out.retry_after, None);

        let rej_t = admit(
            &conn,
            "t1",
            t0,
            &[scope(
                "s",
                Limits {
                    tpm: 100,
                    ..Limits::default()
                },
            )],
            &est(None, None, 10),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej_t.reason.contains("tpm"));
        assert_eq!(rej_t.retry_after, None);

        let rej_dt = admit(
            &conn,
            "dt1",
            t0,
            &[scope(
                "s",
                Limits {
                    daily_tokens: 100,
                    ..Limits::default()
                },
            )],
            &est(None, None, 10),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej_dt.reason.contains("daily_tokens"));
        assert_eq!(rej_dt.retry_after, None);

        let rej_du = admit(
            &conn,
            "du1",
            t0,
            &[scope(
                "s",
                Limits {
                    daily_usd: 1.0,
                    ..Limits::default()
                },
            )],
            &est(Some(10), None, 10),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej_du.reason.contains("daily_usd"));
        assert_eq!(rej_du.retry_after, None);

        let rej_mu = admit(
            &conn,
            "mu1",
            t0,
            &[scope(
                "s",
                Limits {
                    monthly_usd: 1.0,
                    ..Limits::default()
                },
            )],
            &est(Some(10), None, 10),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej_mu.reason.contains("monthly_usd"));
        assert_eq!(rej_mu.retry_after, None);

        // Single request larger than cap and u64::MAX both reject with retry_after: None.
        let rej_big = admit(
            &conn,
            "big1",
            t0,
            &[scope(
                "s",
                Limits {
                    daily_tokens: 100,
                    ..Limits::default()
                },
            )],
            &est(Some(u64::MAX), None, 10),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej_big.reason.contains("daily_tokens"));
        assert_eq!(rej_big.retry_after, None);
    }

    #[test]
    fn observe_mode_and_eighty_percent_alerts() {
        let conn = db();
        let t0 = utc_ms(2026, 7, 1, 9, 0, 0, 0);

        // 79% produces no alert; 80% produces an alert.
        let budget = Limits {
            daily_tokens: 100,
            daily_usd: 1.0,
            ..Limits::default()
        };
        let a1 = admit(
            &conn,
            "w1",
            t0,
            &[scope("s", budget.clone())],
            &est(Some(79), Some(790_000), 10),
        )
        .unwrap()
        .unwrap();
        assert!(a1.warnings.is_empty());

        let a2 = admit(
            &conn,
            "w2",
            t0,
            &[scope("s", budget)],
            &est(Some(1), Some(10_000), 10),
        )
        .unwrap()
        .unwrap();
        assert_eq!(a2.warnings.len(), 2);
        assert!(
            a2.warnings
                .iter()
                .any(|w| w.contains("daily_tokens") && w.contains("80%"))
        );
        assert!(
            a2.warnings
                .iter()
                .any(|w| w.contains("daily_usd") && w.contains("80%"))
        );

        // Per-rule observe: daily_tokens warns (including missing bound), while hard rpm still rejects.
        let mixed = Limits {
            rpm: 1,
            burst: 1,
            concurrency: 1,
            max_output: 5,
            daily_tokens: 10,
            observe: vec![
                "concurrency".into(),
                "max_output".into(),
                "daily_tokens".into(),
            ],
            ..Limits::default()
        };
        let m1 = admit(
            &conn,
            "obs1",
            t0,
            &[scope("o", mixed.clone())],
            &est(None, None, 99),
        )
        .unwrap()
        .unwrap();
        assert!(m1.warnings.iter().any(|w| w.contains("max_output")));
        assert!(m1.warnings.iter().any(|w| w.contains("daily_tokens")));

        // Second request at frozen clock fails hard rpm.
        let rej = admit(
            &conn,
            "obs2",
            t0,
            &[scope("o", mixed.clone())],
            &est(Some(50), None, 99),
        )
        .unwrap()
        .unwrap_err();
        assert!(rej.reason.contains("rpm"));

        // After refill, concurrency and daily_tokens warn without rejecting and still record usage.
        let m2 = admit(
            &conn,
            "obs2",
            t0 + 60_000,
            &[scope("o", mixed)],
            &est(Some(50), None, 1),
        )
        .unwrap()
        .unwrap();
        assert!(m2.warnings.iter().any(|w| w.contains("concurrency")));
        assert!(m2.warnings.iter().any(|w| w.contains("daily_tokens")));
        assert_eq!(window_pair(&conn, "o", "day", "2026-07-01"), Some((50, 0)));
    }

    #[test]
    fn reconciliation_partial_missing_overage_and_no_refund_on_missing() {
        let conn = db();
        let t0 = utc_ms(2026, 8, 10, 10, 0, 0, 0);
        let limits = Limits {
            concurrency: 3,
            daily_tokens: 1_000,
            daily_usd: 1.0,
            monthly_usd: 10.0,
            ..Limits::default()
        };

        // Case 1: refund unused reservation.
        admit(
            &conn,
            "r1",
            t0,
            &[scope("s", limits.clone())],
            &est(Some(300), Some(300_000), 10),
        )
        .unwrap()
        .unwrap();
        finish(&conn, "r1", Some(100), Some(120_000)).unwrap();
        assert_eq!(
            window_pair(&conn, "s", "day", "2026-08-10"),
            Some((100, 120_000))
        );
        assert_eq!(unresolved(&conn).unwrap().as_array().unwrap().len(), 0);

        // Case 2: actual exceeds estimate (charged upward).
        admit(
            &conn,
            "r2",
            t0,
            &[scope("s", limits.clone())],
            &est(Some(100), Some(100_000), 10),
        )
        .unwrap()
        .unwrap();
        finish(&conn, "r2", Some(250), Some(200_000)).unwrap();
        assert_eq!(
            window_pair(&conn, "s", "day", "2026-08-10"),
            Some((350, 320_000))
        );

        // Case 3: partial missing -> tokens reconciled, micros retained, marked unresolved.
        admit(
            &conn,
            "r3",
            t0,
            &[scope("s", limits.clone())],
            &est(Some(200), Some(200_000), 10),
        )
        .unwrap()
        .unwrap();
        finish(&conn, "r3", Some(50), None).unwrap();
        assert_eq!(
            window_pair(&conn, "s", "day", "2026-08-10"),
            Some((400, 520_000))
        );
        assert_eq!(count_active(&conn, "s"), 0);
        // Repeating finish does not refund or alter unresolved entry.
        finish(&conn, "r3", Some(1), Some(1)).unwrap();
        assert_eq!(
            window_pair(&conn, "s", "day", "2026-08-10"),
            Some((400, 520_000))
        );
        assert_eq!(
            unresolved(&conn).unwrap(),
            json!([{"id": "r3", "tokens": 50, "micros": 200_000}])
        );

        // Case 4: both missing -> neither refunded.
        admit(
            &conn,
            "r4",
            t0,
            &[scope("s", limits)],
            &est(Some(100), Some(100_000), 10),
        )
        .unwrap()
        .unwrap();
        finish(&conn, "r4", None, None).unwrap();
        assert_eq!(
            window_pair(&conn, "s", "day", "2026-08-10"),
            Some((500, 620_000))
        );
        assert_eq!(
            unresolved(&conn).unwrap(),
            json!([
                {"id": "r4", "tokens": 100, "micros": 100_000},
                {"id": "r3", "tokens": 50, "micros": 200_000}
            ])
        );
    }

    #[test]
    fn recover_unresolved_cap_and_resolve() {
        let conn = db();
        let t0 = utc_ms(2026, 9, 1, 12, 0, 0, 0);
        let tracked = Limits {
            concurrency: 2,
            tpm: 100_000,
            daily_tokens: 100_000,
            daily_usd: 100.0,
            monthly_usd: 100.0,
            ..Limits::default()
        };
        let rpm_only = Limits {
            rpm: 1_000,
            burst: 1_000,
            concurrency: 2,
            ..Limits::default()
        };

        // Non-tracked in-flight request becomes 'done' on recover (permit released, not unresolved).
        admit(
            &conn,
            "rpm1",
            t0,
            &[scope("r", rpm_only.clone())],
            &est(None, None, 10),
        )
        .unwrap()
        .unwrap();
        assert_eq!(count_active(&conn, "r"), 1);

        // 105 tracked in-flight requests on frozen clock.
        for i in 1..=105 {
            let lim = Limits {
                concurrency: 200,
                ..tracked.clone()
            };
            admit(
                &conn,
                &format!("u{i}"),
                t0,
                &[scope("t", lim)],
                &est(Some(10), Some(100), 1),
            )
            .unwrap()
            .unwrap();
        }
        assert_eq!(count_active(&conn, "t"), 105);

        // Active request cannot be resolved directly.
        assert!(resolve(&conn, "u1", 0, 0).is_err());

        recover(&conn).unwrap();
        recover(&conn).unwrap(); // idempotent

        assert_eq!(count_active(&conn, "r"), 0);
        assert_eq!(count_active(&conn, "t"), 0);
        // Conservative budget remains intact.
        assert_eq!(
            window_pair(&conn, "t", "day", "2026-09-01"),
            Some((1_050, 10_500))
        );

        let list = unresolved(&conn).unwrap();
        let arr = list.as_array().unwrap();
        assert_eq!(arr.len(), 100);
        assert_eq!(arr[0], json!({"id": "u105", "tokens": 10, "micros": 100}));
        assert_eq!(arr[99], json!({"id": "u6", "tokens": 10, "micros": 100}));

        // Resolve u105 down, u104 up, and verify double-resolve / missing-resolve error.
        resolve(&conn, "u105", 4, 40).unwrap();
        resolve(&conn, "u104", 20, 300).unwrap();
        assert!(resolve(&conn, "u105", 4, 40).is_err());
        assert!(resolve(&conn, "nope", 0, 0).is_err());
        assert!(resolve(&conn, "rpm1", 0, 0).is_err());

        assert_eq!(
            window_pair(&conn, "t", "day", "2026-09-01"),
            Some((1_050 - 6 + 10, 10_500 - 60 + 200))
        );

        // Resolving after the minute window was pruned still reconciles day/month windows.
        prune(&conn, t0 + 2 * MS_PER_DAY).unwrap();
        let min_key = Windows::from_ms(t0).unwrap().minute_key;
        assert_eq!(window_pair(&conn, "t", "minute", &min_key), None);
        resolve(&conn, "u103", 0, 0).unwrap();
        assert_eq!(
            window_pair(&conn, "t", "day", "2026-09-01"),
            Some((1_050 - 6 + 10 - 10, 10_500 - 60 + 200 - 100))
        );

        // Active & unresolved rows survive prune far in the future.
        let future = t0 + 500 * MS_PER_DAY;
        admit(
            &conn,
            "live",
            future,
            &[scope("r", rpm_only)],
            &est(None, None, 1),
        )
        .unwrap()
        .unwrap();
        prune(&conn, future).unwrap();
        assert_eq!(count_active(&conn, "r"), 1);
        assert_eq!(unresolved(&conn).unwrap().as_array().unwrap().len(), 100);
    }

    #[test]
    fn prune_respects_slow_bucket_full_time_and_retention() {
        let conn = db();
        let t0 = utc_ms(2026, 1, 1, 0, 0, 0, 0);
        // Huge burst with slow refill: 1 req/min, burst 20_000 (~13.8 days to refill from 19_999).
        let slow = Limits {
            rpm: 1,
            burst: 20_000,
            ..Limits::default()
        };
        admit(
            &conn,
            "slow1",
            t0,
            &[scope("slow", slow.clone())],
            &est(None, None, 0),
        )
        .unwrap()
        .unwrap();
        finish(&conn, "slow1", None, None).unwrap();

        // Seed one remaining token so admit drains the bucket to 0 and computes full_at_ms
        // for the entire 20_000-request deficit (~13.89 days at 1 rpm).
        conn.execute(
            "UPDATE limit_buckets SET tokens_units = ?1 WHERE scope = 'slow'",
            [BUCKET_UNIT as i64],
        )
        .unwrap();
        admit(
            &conn,
            "slow2",
            t0,
            &[scope("slow", slow)],
            &est(None, None, 0),
        )
        .unwrap()
        .unwrap();
        finish(&conn, "slow2", None, None).unwrap();

        // After 10 days (> REQUEST_RETENTION_MS and > BUCKET_RETENTION_MS), done requests are gone
        // but slow bucket is still retained because it is not full yet.
        prune(&conn, t0 + 10 * MS_PER_DAY).unwrap();
        let req_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM limit_requests WHERE id IN ('slow1', 'slow2'))",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let bucket_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM limit_buckets WHERE scope = 'slow')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!req_exists);
        assert!(bucket_exists);

        // Well after full refill + BUCKET_RETENTION_MS (30 days), the idle bucket is pruned.
        prune(&conn, t0 + 30 * MS_PER_DAY).unwrap();
        let bucket_exists_after: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM limit_buckets WHERE scope = 'slow')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!bucket_exists_after);
    }

    #[test]
    fn immediate_transaction_durability_and_observed_rpm() {
        let dir =
            std::env::temp_dir().join(format!("inferbench-limits-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("limits.sqlite3");

        let t0 = utc_ms(2026, 10, 5, 14, 0, 0, 0);
        let observed_rpm = Limits {
            rpm: 1,
            burst: 1,
            concurrency: 1,
            daily_usd: 1.0,
            observe: vec!["rpm".into()],
            ..Limits::default()
        };

        {
            let mut conn = Connection::open(&path).unwrap();
            init(&conn).unwrap();

            let tx = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .unwrap();
            let a1 = admit(
                &tx,
                "tx1",
                t0,
                &[scope("s", observed_rpm.clone())],
                &est(None, Some(250_000), 10),
            )
            .unwrap()
            .unwrap();
            assert!(a1.warnings.is_empty());
            tx.commit().unwrap();

            // Second request exceeds rpm (observed -> warning) and passes concurrency after finishing tx1.
            let tx2 = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .unwrap();
            finish(&tx2, "tx1", None, Some(200_000)).unwrap();
            let a2 = admit(
                &tx2,
                "tx2",
                t0,
                &[scope("s", observed_rpm.clone())],
                &est(None, Some(300_000), 10),
            )
            .unwrap()
            .unwrap();
            assert!(a2.warnings.iter().any(|w| w.contains("rpm")));
            tx2.commit().unwrap();
        }

        // Reopen DB to confirm durability across restart, then recover stale in-flight permit.
        {
            let conn = Connection::open(&path).unwrap();
            assert_eq!(count_active(&conn, "s"), 1);
            assert_eq!(
                window_pair(&conn, "s", "day", "2026-10-05"),
                Some((0, 500_000))
            );
            recover(&conn).unwrap();
            assert_eq!(count_active(&conn, "s"), 0);
            assert_eq!(
                unresolved(&conn).unwrap(),
                json!([{"id": "tx2", "tokens": 0, "micros": 300_000}])
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
