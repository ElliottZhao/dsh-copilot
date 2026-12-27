//! Persistent reconnaissance quota ledger (Spec #55 / #60).
//!
//! Quota scopes are derived only from host-resolved identity:
//!   * turn:    principal + turn id
//!   * session: principal id (shared across fresh/fork/resume sessions of that principal)
//! This makes repeated opens and new sessions of the same owner unable to reset the durable
//! session counters. Interactive speech (`media_inspect` / admin analyze) never reads or writes
//! this ledger: recon owns a separate queue, ledger and speech-call budget.

use dsh_copilot_contracts::media::{MediaCallCtx, MediaReconReason};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::budget::ReconBudget;
use super::plan::ReconPlan;
use super::{MediaError, MediaResult, OwnerKey};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct QuotaScopes {
    pub(super) turn: String,
    pub(super) session: String,
}

impl QuotaScopes {
    pub(super) fn from_owner(owner: &OwnerKey, ctx: &MediaCallCtx) -> Self {
        Self {
            turn: format!("{}|{}", owner.principal_id, ctx.turn_id),
            session: owner.principal_id.clone(),
        }
    }
}

/// Durable reservation for one accepted reconnaissance job. It is stored in `reserved_json`
/// before the scheduler can lease the job; settlement releases unused audio/frames/speech-call
/// reservations while accepted job/media usage remains charged.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReconReservation {
    pub(super) turn_scope: String,
    pub(super) session_scope: String,
    pub(super) media_id: String,
    pub(super) audio_ms: u64,
    pub(super) frames: u64,
    pub(super) speech_calls: u64,
    pub(super) jobs: u64,
}

impl ReconReservation {
    pub(super) fn for_plan(plan: &ReconPlan, scopes: &QuotaScopes, media_id: &str) -> Self {
        Self {
            turn_scope: scopes.turn.clone(),
            session_scope: scopes.session.clone(),
            media_id: media_id.to_string(),
            audio_ms: plan.audio_windows.iter().map(super::plan::AudioWindowPlan::duration_ms).sum(),
            frames: plan.frames.len() as u64,
            speech_calls: plan.audio_windows.len() as u64,
            jobs: 1,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub(super) struct ReconActual {
    pub(super) audio_ms: u64,
    pub(super) frames: u64,
    pub(super) speech_calls: u64,
    pub(super) observations: u64,
}

#[derive(Default)]
struct LedgerTotals {
    audio_ms: i64,
    frames: i64,
    speech_calls: i64,
    jobs: i64,
}

fn totals(tx: &Connection, scope_kind: &str, scope_id: &str) -> MediaResult<LedgerTotals> {
    tx.query_row(
        "SELECT COALESCE(SUM(audio_ms),0), COALESCE(SUM(frames),0), COALESCE(SUM(speech_calls),0), COALESCE(SUM(jobs),0) \
         FROM media_recon_ledger WHERE scope_kind=?1 AND scope_id=?2",
        params![scope_kind, scope_id],
        |row| Ok(LedgerTotals { audio_ms: row.get(0)?, frames: row.get(1)?, speech_calls: row.get(2)?, jobs: row.get(3)? }),
    ).map_err(|_| MediaError::storage())
}

fn exceeds(current: i64, addition: u64, limit: u64) -> bool {
    (current.max(0) as u64).saturating_add(addition) > limit
}

/// Atomically check all turn/session quotas and reserve the planned work. Returns the reason
/// without writing anything when the plan exceeds a limit. Must be called inside the same
/// transaction that inserts the queued job (or independently for admission pre-checks).
pub(super) fn check_and_reserve_tx(
    tx: &Connection,
    scopes: &QuotaScopes,
    reservation: &ReconReservation,
    budget: &ReconBudget,
    now: &str,
) -> MediaResult<Option<MediaReconReason>> {
    let existing_turn_media: i64 = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM media_recon_ledger WHERE scope_kind='turn' AND scope_id=?1 AND media_id=?2)",
        params![scopes.turn, reservation.media_id], |row| row.get(0),
    ).map_err(|_| MediaError::storage())?;
    let turn_media: i64 = tx.query_row(
        "SELECT COUNT(*) FROM media_recon_ledger WHERE scope_kind='turn' AND scope_id=?1",
        [&scopes.turn], |row| row.get(0),
    ).map_err(|_| MediaError::storage())?;
    if existing_turn_media == 0 && turn_media as u64 >= budget.max_media_per_turn as u64 {
        return Ok(Some(MediaReconReason::TurnQuota));
    }
    let turn = totals(tx, "turn", &scopes.turn)?;
    if exceeds(turn.audio_ms, reservation.audio_ms, budget.max_audio_ms_per_turn)
        || exceeds(turn.frames, reservation.frames, budget.max_frames_per_turn as u64)
        || exceeds(turn.jobs, reservation.jobs, budget.max_jobs_per_turn as u64)
    {
        return Ok(Some(MediaReconReason::TurnQuota));
    }
    let session = totals(tx, "session", &scopes.session)?;
    if exceeds(session.audio_ms, reservation.audio_ms, budget.max_audio_ms_per_session)
        || exceeds(session.frames, reservation.frames, budget.max_frames_per_session as u64)
        || exceeds(session.speech_calls, reservation.speech_calls, budget.max_speech_calls_per_session as u64)
        || exceeds(session.jobs, reservation.jobs, budget.max_jobs_per_session as u64)
    {
        return Ok(Some(MediaReconReason::SessionQuota));
    }
    tx.execute(
        "INSERT INTO media_recon_ledger(scope_kind,scope_id,media_id,audio_ms,frames,speech_calls,jobs,media,observations,updated_at) \
         VALUES ('turn',?1,?2,?3,?4,?5,?6,1,0,?7) \
         ON CONFLICT(scope_kind,scope_id,media_id) DO UPDATE SET \
           audio_ms=audio_ms+excluded.audio_ms, frames=frames+excluded.frames, \
           speech_calls=speech_calls+excluded.speech_calls, jobs=jobs+excluded.jobs, \
           media=1, updated_at=excluded.updated_at",
        params![
            scopes.turn, reservation.media_id, reservation.audio_ms as i64, reservation.frames as i64,
            reservation.speech_calls as i64, reservation.jobs as i64, now,
        ],
    ).map_err(|_| MediaError::write_failed())?;
    tx.execute(
        "INSERT INTO media_recon_ledger(scope_kind,scope_id,media_id,audio_ms,frames,speech_calls,jobs,media,observations,updated_at) \
         VALUES ('session',?1,'',?2,?3,?4,?5,0,0,?6) \
         ON CONFLICT(scope_kind,scope_id,media_id) DO UPDATE SET \
           audio_ms=audio_ms+excluded.audio_ms, frames=frames+excluded.frames, \
           speech_calls=speech_calls+excluded.speech_calls, jobs=jobs+excluded.jobs, \
           updated_at=excluded.updated_at",
        params![
            scopes.session, reservation.audio_ms as i64, reservation.frames as i64,
            reservation.speech_calls as i64, reservation.jobs as i64, now,
        ],
    ).map_err(|_| MediaError::write_failed())?;
    Ok(None)
}

/// Settle one accepted job exactly once. Unused audio/frame/speech-call reservations are
/// released down to actual usage; observations accumulate actual output; jobs/media stay charged
/// for the accepted attempt (so failures and cancellations cannot create an automatic retry
/// storm). A deferred/quota-rejected job carries a marker instead of a reservation and is skipped.
pub(super) fn settle_tx(tx: &Connection, job_id: &str, actual: ReconActual, now: &str) -> MediaResult<()> {
    let reserved: Option<String> = tx.query_row(
        "SELECT reserved_json FROM media_recon_jobs WHERE job_id=?1", [job_id], |row| row.get(0),
    ).optional().map_err(|_| MediaError::storage())?;
    let Some(reserved) = reserved else { return Ok(()); };
    let Ok(reservation) = serde_json::from_str::<ReconReservation>(&reserved) else { return Ok(()); };
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO media_recon_ledger_settlements(job_id,actual_audio_ms,actual_frames,actual_speech_calls,actual_observations,settled_at) \
         VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            job_id, actual.audio_ms as i64, actual.frames as i64,
            actual.speech_calls as i64, actual.observations as i64, now,
        ],
    ).map_err(|_| MediaError::write_failed())?;
    if inserted == 0 { return Ok(()); }
    let unused_audio = reservation.audio_ms.saturating_sub(actual.audio_ms);
    let unused_frames = reservation.frames.saturating_sub(actual.frames);
    let unused_speech = reservation.speech_calls.saturating_sub(actual.speech_calls);
    for (scope_kind, scope_id, media_id) in [
        ("turn", reservation.turn_scope.as_str(), reservation.media_id.as_str()),
        ("session", reservation.session_scope.as_str(), ""),
    ] {
        tx.execute(
            "UPDATE media_recon_ledger SET \
               audio_ms=MAX(0,audio_ms-?1), frames=MAX(0,frames-?2), speech_calls=MAX(0,speech_calls-?3), \
               observations=observations+?4, updated_at=?5 \
             WHERE scope_kind=?6 AND scope_id=?7 AND media_id=?8",
            params![
                unused_audio as i64, unused_frames as i64, unused_speech as i64,
                actual.observations as i64, now, scope_kind, scope_id, media_id,
            ],
        ).map_err(|_| MediaError::write_failed())?;
    }
    Ok(())
}

pub(super) fn deferred_marker(scopes: &QuotaScopes) -> String {
    serde_json::json!({ "deferredTurnScope": scopes.turn }).to_string()
}

pub(super) fn deferred_turn_scope(reserved_json: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(reserved_json).ok()?;
    value.get("deferredTurnScope")?.as_str().map(str::to_string)
}
