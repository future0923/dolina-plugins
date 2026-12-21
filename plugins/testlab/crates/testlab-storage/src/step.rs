//! Read one exact legacy report reference. Never consult another attempt or a live service.
use crate::{ReportReader, SnapshotIdentity};
use rusqlite::{OptionalExtension, params, types::ValueRef};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    time::{SystemTime, UNIX_EPOCH},
};
use thiserror::Error;

const MAX_IMAGE: usize = 2 * 1024 * 1024; // reporter.mjs capture limit
const MAX_IMAGES: usize = 8 * 1024 * 1024;
const MAX_EVENT_DATA: usize = 16 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct StepKey {
    pub run: String,
    pub case: String,
    /// Zero-based index of case.begin for this case, as in the original report.
    pub attempt: u32,
    pub step: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StepDetail {
    pub title: String,
    pub duration_ms: Option<u64>,
    pub error: Option<String>,
    pub checks: Vec<Value>,
    /// Empty if neither the step nor its ancestors captured a screenshot.
    pub screenshots: Vec<Screenshot>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Screenshot {
    Available {
        id: String,
        mime: String,
        bytes: Vec<u8>,
    },
    Purged {
        id: String,
    },
    Expired {
        id: String,
    },
}

#[derive(Debug, Error)]
pub enum StepError {
    #[error("report step not found")]
    NotFound,
    #[error("invalid report step or screenshot binding")]
    InvalidRecord,
    #[error("report step exceeds read limit")]
    TooLarge,
    #[error("unable to read report snapshot")]
    Database(#[from] rusqlite::Error),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    kind: String,
    case_id: Option<String>,
    attempt: Option<u32>,
    step_id: Option<String>,
    parent_id: Option<String>,
    title: Option<String>,
    duration_ms: Option<u64>,
    error: Option<String>,
    evidence: Option<Vec<Value>>,
    evidence_step_id: Option<String>,
    artifact_id: Option<String>,
    blob_id: Option<String>,
    content_type: Option<String>,
    bytes: Option<usize>,
}

struct Image {
    blob_id: Option<String>,
    id: String,
    mime: String,
    length: Option<usize>,
}

struct Frame {
    parent: Option<String>,
    images: Vec<Image>,
    ended: bool,
}

impl ReportReader {
    pub fn step(&self, key: &StepKey) -> Result<StepDetail, StepError> {
        use StepError::{InvalidRecord, NotFound, TooLarge};
        if key.run.is_empty() || key.case.is_empty() || key.step.is_empty() {
            return Err(InvalidRecord);
        }
        self.check_step_snapshot()?;
        // Include other cases' artifact events to detect an ID reused across
        // owners. The legacy artifacts table alone only identifies the run.
        let mut query = self.db.prepare_cached(
            "SELECT body FROM events WHERE run=?1 AND EXISTS(SELECT 1 FROM runs WHERE id=?1)
             AND (json_extract(body,'$.kind')='artifact' OR
                  (json_extract(body,'$.caseId')=?2 AND json_extract(body,'$.kind')
                   IN ('case.begin','case.end','step.begin','step.end'))) ORDER BY seq",
        )?;
        let mut rows = query.query([&key.run, &key.case])?;
        let mut next = 0u32;
        let mut active = None;
        let mut steps = HashMap::<String, Frame>::new();
        let mut owners = HashSet::new();
        let mut detail = None;
        let mut budget = MAX_EVENT_DATA;
        while let Some(row) = rows.next()? {
            let ValueRef::Text(body) = row.get_ref(0)? else {
                return Err(InvalidRecord);
            };
            budget = budget.checked_sub(body.len()).ok_or(TooLarge)?;
            let event: Event = serde_json::from_slice(body).map_err(|_| InvalidRecord)?;
            if let Some(id) = &event.artifact_id
                && event.kind == "artifact"
                && !owners.insert(id.clone())
            {
                return Err(InvalidRecord);
            }
            if event.case_id.as_ref() != Some(&key.case) {
                continue;
            }
            if event.kind == "case.begin" {
                if active.replace(next).is_some() {
                    return Err(InvalidRecord);
                }
                next = next.checked_add(1).ok_or(TooLarge)?;
            }
            let attempt = active.ok_or(InvalidRecord)?;
            if event.attempt.is_some_and(|id| id != attempt) {
                return Err(InvalidRecord);
            }
            if event.kind == "case.end" {
                active = None;
            }
            if attempt != key.attempt {
                continue;
            }

            match event.kind.as_str() {
                "step.begin" => {
                    let id = event
                        .step_id
                        .filter(|s| !s.is_empty())
                        .ok_or(InvalidRecord)?;
                    // A parent must already exist, so cycles, forward references
                    // and duplicate step IDs are impossible in a valid chain.
                    if steps.contains_key(&id)
                        || event
                            .parent_id
                            .as_ref()
                            .is_some_and(|p| !steps.contains_key(p))
                    {
                        return Err(InvalidRecord);
                    }
                    if id == key.step {
                        detail = Some(StepDetail {
                            title: event.title.ok_or(InvalidRecord)?,
                            duration_ms: None,
                            error: None,
                            checks: vec![],
                            screenshots: vec![],
                        });
                    }
                    steps.insert(
                        id,
                        Frame {
                            parent: event.parent_id,
                            images: vec![],
                            ended: false,
                        },
                    );
                }
                "step.end" => {
                    let id = event.step_id.ok_or(InvalidRecord)?;
                    let frame = steps.get_mut(&id).ok_or(InvalidRecord)?;
                    if frame.ended {
                        return Err(InvalidRecord);
                    }
                    frame.ended = true;
                    if id == key.step {
                        let target = detail.as_mut().ok_or(InvalidRecord)?;
                        target.duration_ms = event.duration_ms;
                        target.error = event.error;
                    }
                    // Playwright's test.attach closes on a helper step but
                    // explicitly assigns its evidence to the business step.
                    let owner = event.evidence_step_id.as_ref().unwrap_or(&id);
                    if !steps.contains_key(owner) {
                        return Err(InvalidRecord);
                    }
                    if *owner == key.step {
                        for mut record in event.evidence.unwrap_or_default() {
                            if record["kind"] == "check" {
                                if !record["data"].is_object() {
                                    return Err(InvalidRecord);
                                }
                                detail
                                    .as_mut()
                                    .ok_or(InvalidRecord)?
                                    .checks
                                    .push(record["data"].take());
                            }
                        }
                    }
                }
                "artifact" => {
                    // Attachments without stepId belong to the whole attempt.
                    let Some(id) = event.step_id else { continue };
                    let mime = event.content_type.ok_or(InvalidRecord)?;
                    if !matches!(mime.as_str(), "image/png" | "image/jpeg") {
                        continue;
                    }
                    steps.get_mut(&id).ok_or(InvalidRecord)?.images.push(Image {
                        blob_id: event.blob_id,
                        id: event
                            .artifact_id
                            .filter(|s| !s.is_empty())
                            .ok_or(InvalidRecord)?,
                        mime,
                        length: event.bytes,
                    });
                }
                _ => {}
            }
        }
        let mut detail = detail.ok_or(NotFound)?;
        let mut frame = steps.remove(&key.step).ok_or(NotFound)?;
        while frame.images.is_empty() {
            let Some(parent) = frame.parent else { break };
            frame = steps.remove(&parent).ok_or(InvalidRecord)?;
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| InvalidRecord)?
            .as_millis() as i64;
        let mut remaining = MAX_IMAGES;
        for image in frame.images {
            let screenshot = self.screenshot(&key.run, image, now, remaining)?;
            if let Screenshot::Available { bytes, .. } = &screenshot {
                remaining -= bytes.len();
            }
            detail.screenshots.push(screenshot);
        }
        self.check_step_snapshot()?;
        Ok(detail)
    }

    fn check_step_snapshot(&self) -> Result<(), StepError> {
        let identity = SnapshotIdentity::read(&self.snapshot.path, &self.snapshot.project)
            .map_err(|_| StepError::InvalidRecord)?;
        if identity != self.snapshot {
            return Err(StepError::InvalidRecord);
        }
        Ok(())
    }

    fn screenshot(
        &self,
        run: &str,
        image: Image,
        now: i64,
        remaining: usize,
    ) -> Result<Screenshot, StepError> {
        use StepError::{InvalidRecord, TooLarge};
        let Image { id, blob_id, mime, length } = image;
        let limit = remaining.min(MAX_IMAGE);
        // Do not materialize purged, expired or oversized BLOBs in Rust.
        let mut stmt = self.db.prepare_cached(
            "SELECT mime,expires,length(bytes),CASE WHEN expires>?3 AND typeof(bytes)='blob'
                AND length(bytes) BETWEEN 1 AND ?4 THEN bytes END
             FROM artifacts WHERE run=?1 AND id=?2",
        )?;
        let (stored_mime, expires, size, bytes) = stmt
            .query_row(params![run, blob_id.as_ref().unwrap_or(&id), now, limit], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<usize>>(2)?,
                    row.get::<_, Option<Vec<u8>>>(3)?,
                ))
            })
            .optional()?
            .ok_or(InvalidRecord)?;
        if mime != stored_mime {
            return Err(InvalidRecord);
        }
        let Some(size) = size else {
            return Ok(Screenshot::Purged { id });
        };
        if expires <= now {
            return Ok(Screenshot::Expired { id });
        }
        if size > limit {
            return Err(TooLarge);
        }
        let bytes = bytes.ok_or(InvalidRecord)?;
        if length.is_some_and(|n| n != size)
            || !match mime.as_str() {
                "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
                _ => false,
            }
        {
            return Err(InvalidRecord);
        }
        Ok(Screenshot::Available { id, mime, bytes })
    }
}
