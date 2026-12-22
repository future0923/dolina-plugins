//! Test Lab storage. ReportReader only opens standalone read-only snapshots.
//! Writer ownership and the live database are isolated in [handoff].
pub mod handoff;
pub mod step;
use chrono::{DateTime, Utc};
use indexmap::IndexMap;
use percent_encoding::{CONTROLS, percent_encode};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Deserialize;
use std::{
    cell::OnceCell,
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ReadError {
    #[error("expected an isolated regular SQLite file without a WAL or journal")]
    InvalidSnapshot,
    #[error("project identity is absent or does not match")]
    WrongProject,
    #[error("invalid run metadata or event")]
    InvalidRecord,
    #[error("page size must be between 1 and 100")]
    InvalidLimit,
    #[error("cursor belongs to a different snapshot or filter")]
    InvalidCursor,
    #[error("unable to read report snapshot")]
    Database(#[from] rusqlite::Error),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Filter {
    #[default]
    All,
    Failed,
    Running,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SnapshotIdentity {
    project: PathBuf,
    path: PathBuf,
    length: u64,
    modified: SystemTime,
    #[cfg(unix)]
    file: (u64, u64),
}

impl SnapshotIdentity {
    fn read(path: &Path, project: &Path) -> Result<Self, ReadError> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        let metadata = path
            .symlink_metadata()
            .map_err(|_| ReadError::InvalidSnapshot)?;
        if !path.is_absolute() || !metadata.is_file() {
            return Err(ReadError::InvalidSnapshot);
        }
        Ok(Self {
            project: project.to_owned(),
            path: path
                .canonicalize()
                .map_err(|_| ReadError::InvalidSnapshot)?,
            length: metadata.len(),
            modified: metadata
                .modified()
                .map_err(|_| ReadError::InvalidSnapshot)?,
            #[cfg(unix)]
            file: (metadata.dev(), metadata.ino()),
        })
    }
}

#[derive(Debug, Clone)]
pub struct Cursor {
    snapshot: SnapshotIdentity,
    filter: Filter,
    before: i64,
    window: Arc<Window>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub all: usize,
    pub failed: usize,
    pub running: usize,
}

#[derive(Debug, Clone)]
pub struct DashboardModel {
    pub runs: Vec<RunSummary>,
    pub counts: Counts,
    /// Unfiltered, independent of the current page and shared when paging.
    pub pulse: Arc<Pulse>,
    pub next: Option<Cursor>,
}

/// The same completed runs feed all four statistics in the legacy dashboard.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Pulse {
    /// Oldest to newest, including failed runs and infrastructure errors.
    pub bars: Vec<PulseBar>,
    pub passed: usize,
    pub mean_ms: Option<i64>,
    pub latest_title: Option<String>,
    pub unstable: BTreeSet<String>,
    pub first_flaky_run_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PulseBar {
    pub run_id: String,
    pub passed: usize,
    pub total: usize,
}

impl Pulse {
    fn from_recent(recent: &BTreeMap<i64, RunSummary>) -> Self {
        let mut pulse = Self::default();
        let mut elapsed_ms = 0;
        // Ascending rowid gives chart order. The last title and last flaky run
        // therefore point to the most recent matching run.
        for run in recent.values() {
            pulse.bars.push(PulseBar {
                run_id: run.run_id.clone(),
                passed: run.platforms.iter().map(|p| p.passed).sum(),
                total: run.platforms.iter().map(|p| p.total).sum(),
            });
            pulse.passed += usize::from(run.state == "passed");
            if let Some(end) = run.ended_at {
                elapsed_ms += (end - run.started_at).num_milliseconds();
            }
            if !run.flaky.is_empty() {
                pulse.unstable.extend(run.flaky.iter().cloned());
                pulse.first_flaky_run_id = Some(run.run_id.clone());
            }
        }
        pulse.latest_title = recent.last_key_value().map(|(_, run)| run.title.clone());
        // Legacy pulse includes completions without an end time in the divisor.
        pulse.mean_ms = elapsed_ms.checked_div(recent.len() as i64);
        pulse
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunSummary {
    pub run_id: String,
    pub state: String,
    pub title: String,
    pub environment: String,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub source_conversation: Option<String>,
    pub source_plan: Option<String>,
    pub platforms: Vec<PlatformSummary>,
    pub flaky: Vec<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PlatformSummary {
    pub name: String,
    pub total: usize,
    pub passed: usize,
    pub failed: usize,
    /// The first 24 case outcomes, in first-seen order, as in the legacy dashboard.
    pub results: Vec<String>,
}

#[derive(Deserialize)]
struct RunParams {
    projects: Vec<String>,
    #[serde(default)]
    environment: String,
    grep: Option<String>,
}

pub struct ReportReader {
    db: Connection,
    snapshot: SnapshotIdentity,
    window: OnceCell<Arc<Window>>,
    run_query: String,
    retention: bool,
}

const HISTORY_LIMIT: usize = 100;
const PULSE_LIMIT: usize = 14;

// Snapshot-scoped index shared by a reader and its cursors. Retain at most 14
// summaries so a page overlapping the chart never needs to scan their events again.
struct Window {
    all: Vec<i64>,
    failed: Vec<i64>,
    running: Vec<i64>,
    recent: BTreeMap<i64, RunSummary>,
    pulse: Arc<Pulse>,
}

impl std::fmt::Debug for Window {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Window").finish_non_exhaustive()
    }
}

impl ReportReader {
    /// Both paths come from the host's snapshot callback. The project may have been
    /// moved offline, so never resolve or access it. Compare the stored root literally.
    pub fn open(snapshot: &Path, expected_project_root: &Path) -> Result<Self, ReadError> {
        Self::open_checked(snapshot, expected_project_root, false)
    }

    // The legacy run_start path does not persist a project binding. Only a
    // checkpoint validated against its canonical, hashed project directory
    // by Handoff can be replayed without a saved binding.
    fn open_checked(
        snapshot: &Path,
        expected_project_root: &Path,
        verified_directory: bool,
    ) -> Result<Self, ReadError> {
        let identity = SnapshotIdentity::read(snapshot, expected_project_root)?;
        let db = open_snapshot(&identity.path)?;
        let table = |name: &str| -> rusqlite::Result<bool> {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
                [name],
                |r| r.get(0),
            )
        };
        if !expected_project_root.is_absolute() || !table("project_info")? {
            return Err(ReadError::WrongProject);
        }
        let stored: Option<String> = db
            .query_row("SELECT root FROM project_info WHERE id=1", [], |r| r.get(0))
            .optional()?;
        if stored.as_deref().map_or(!verified_directory, |root| {
            Some(root) != expected_project_root.to_str()
        }) {
            return Err(ReadError::WrongProject);
        }
        if !table("runs")? || !table("events")? {
            return Err(ReadError::InvalidSnapshot);
        }
        let conversation = if table("run_origins")? {
            "(SELECT conversation FROM run_origins WHERE run=r.id)"
        } else {
            "NULL"
        };
        let plan = if table("plan_origins")? {
            "(SELECT plan FROM plan_origins WHERE run=r.id)"
        } else {
            "NULL"
        };
        let run_query = format!(
            "SELECT r.id,r.params,r.state,r.started,r.ended,{conversation},{plan}
             FROM runs r WHERE r.rowid=?1"
        );
        if identity != SnapshotIdentity::read(snapshot, expected_project_root)? {
            return Err(ReadError::InvalidSnapshot);
        }
        Ok(Self {
            window: OnceCell::new(),
            run_query,
            retention: table("runtime_options")?,
            db,
            snapshot: identity,
        })
    }

    /// The legacy service uses descending insertion order, not the display timestamp.
    /// SQLite rowids are stable only within a single immutable snapshot. Use run_id for links.
    pub fn dashboard(
        &self,
        filter: Filter,
        cursor: Option<&Cursor>,
        limit: usize,
    ) -> Result<DashboardModel, ReadError> {
        if !(1..=HISTORY_LIMIT).contains(&limit) {
            return Err(ReadError::InvalidLimit);
        }
        if let Some(token) = cursor
            && (self.snapshot != token.snapshot || token.filter != filter)
        {
            return Err(ReadError::InvalidCursor);
        }
        let window = if let Some(window) = self.window.get() {
            window
        } else {
            let window = match cursor {
                Some(token) => Arc::clone(&token.window),
                None => Arc::new(self.read_window()?),
            };
            self.window.get_or_init(|| window)
        };
        let ids = match filter {
            Filter::All => &window.all,
            Filter::Failed => &window.failed,
            Filter::Running => &window.running,
        };
        let first = cursor.map_or(0, |token| ids.partition_point(|&id| id > token.before));
        let mut page = ids[first..].iter().copied();
        let runs = page
            .by_ref()
            .take(limit)
            .map(|id| match window.recent.get(&id) {
                Some(run) => Ok(run.clone()),
                None => self.read_run(id),
            })
            .collect::<Result<Vec<_>, ReadError>>()?;
        let next = page.next().map(|before| Cursor {
            snapshot: self.snapshot.clone(),
            filter,
            before,
            window: Arc::clone(window),
        });
        if self.snapshot != SnapshotIdentity::read(&self.snapshot.path, &self.snapshot.project)? {
            return Err(ReadError::InvalidSnapshot);
        }
        Ok(DashboardModel {
            runs,
            counts: Counts {
                all: window.all.len(),
                failed: window.failed.len(),
                running: window.running.len(),
            },
            pulse: Arc::clone(&window.pulse),
            next,
        })
    }

    fn read_window(&self) -> Result<Window, ReadError> {
        let mut all = Vec::new();
        let mut failed = Vec::new();
        let mut running = Vec::new();
        let mut recent = BTreeMap::new();
        let mut stmt = self.db.prepare(if self.retention {
            "SELECT rowid,state FROM runs WHERE NOT EXISTS
             (SELECT 1 FROM runtime_options WHERE name='archived:'||runs.id)
             ORDER BY rowid DESC LIMIT ?1"
        } else {
            "SELECT rowid,state FROM runs ORDER BY rowid DESC LIMIT ?1"
        })?;
        let mut rows = stmt.query([HISTORY_LIMIT])?;
        while let Some(row) = rows.next()? {
            let id = row.get(0)?;
            let state: String = row.get(1)?;
            all.push(id);
            match state.as_str() {
                "failed" | "error" => failed.push(id),
                "queued" | "building" | "running" | "cancelling" => running.push(id),
                _ => {}
            }
            if recent.len() < PULSE_LIMIT && matches!(state.as_str(), "passed" | "failed" | "error")
            {
                recent.insert(id, self.read_run(id)?);
            }
        }
        Ok(Window {
            all,
            failed,
            running,
            pulse: Arc::new(Pulse::from_recent(&recent)),
            recent,
        })
    }

    fn read_run(&self, rowid: i64) -> Result<RunSummary, ReadError> {
        let mut stmt = self.db.prepare_cached(&self.run_query)?;
        let mut rows = stmt.query([rowid])?;
        let row = rows.next()?.ok_or(ReadError::InvalidRecord)?;
        let run_id = row.get::<_, String>(0)?;
        let input: RunParams = serde_json::from_str(&row.get::<_, String>(1)?)
            .map_err(|_| ReadError::InvalidRecord)?;
        let title = input
            .grep
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("{} 回归", input.projects.join(" · ")));
        let mut run = RunSummary {
            run_id,
            title,
            state: row.get(2)?,
            environment: input.environment,
            started_at: timestamp(row.get(3)?)?,
            ended_at: row
                .get::<_, Option<String>>(4)?
                .map(timestamp)
                .transpose()?,
            source_conversation: row.get(5)?,
            source_plan: row.get(6)?,
            platforms: input
                .projects
                .into_iter()
                .map(|name| PlatformSummary {
                    name,
                    ..Default::default()
                })
                .collect(),
            flaky: vec![],
        };
        self.populate_cases(&mut run)?;
        Ok(run)
    }

    fn populate_cases(&self, run: &mut RunSummary) -> Result<(), ReadError> {
        let mut stmt = self.db.prepare_cached(
            "SELECT json_extract(body,'$.kind'), json_extract(body,'$.caseId'),
                    json_extract(body,'$.project'), json_extract(body,'$.title'),
                    json_extract(body,'$.outcome')
             FROM events WHERE run=?1 AND json_extract(body,'$.kind') IN ('case.begin','case.end')
             ORDER BY seq",
        )?;
        let mut rows = stmt.query([&run.run_id])?;
        // A retry replaces its previous outcome, without moving its progress bar.
        let mut cases = IndexMap::<String, (Option<String>, String, String)>::new();
        while let Some(row) = rows.next()? {
            let id = row.get::<_, String>(1)?;
            if row.get::<_, String>(0)? == "case.begin" {
                cases.insert(id, (row.get(2)?, row.get(3)?, "running".into()));
            } else if let Some((_, _, status)) = cases.get_mut(&id) {
                let outcome = row.get::<_, String>(4)?;
                *status = match outcome.as_str() {
                    "expected" => "passed".into(),
                    "unexpected" => "failed".into(),
                    _ => outcome,
                };
            }
        }
        for (project, title, status) in cases.into_values() {
            if status == "flaky" {
                run.flaky.push(title);
            }
            // A reporter without a Playwright project can still identify flaky cases.
            if let Some(project) = project
                && let Some(p) = run.platforms.iter_mut().find(|p| p.name == project)
            {
                p.total += 1;
                p.passed += usize::from(matches!(status.as_str(), "passed" | "flaky"));
                p.failed += usize::from(status == "failed");
                if p.results.len() < 24 {
                    p.results.push(status);
                }
            }
        }
        Ok(())
    }
}

fn timestamp(value: String) -> Result<DateTime<Utc>, ReadError> {
    value.parse().map_err(|_| ReadError::InvalidRecord)
}

fn open_snapshot(path: &Path) -> Result<Connection, ReadError> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sibling = path.as_os_str().to_owned();
        sibling.push(suffix);
        match std::fs::symlink_metadata(sibling) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            _ => return Err(ReadError::InvalidSnapshot),
        }
    }
    // The snapshot identity already contains the canonical path. Do not
    // canonicalize it a second time before SQLITE_OPEN_NOFOLLOW checks it.
    // URI mode is necessary for immutable=1, which prevents SQLite from creating
    // WAL/SHM sidecars, even for snapshots whose header retains WAL mode.
    const RESERVED: &percent_encoding::AsciiSet = &CONTROLS.add(b'%').add(b'#').add(b'?');
    let escaped = percent_encode(path.as_os_str().as_encoded_bytes(), RESERVED);
    let db = Connection::open_with_flags(
        format!("file:{escaped}?mode=ro&immutable=1"),
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA query_only=ON;")?;
    Ok(db)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_itself_rejects_writes_even_after_disabling_query_only() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("静态 #1?mode=rwc%20.sqlite");
        Connection::open(&path)
            .unwrap()
            .execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE data(id INTEGER);")
            .unwrap();
        let before = std::fs::read(&path).unwrap();
        let db = open_snapshot(&path.canonicalize().unwrap()).unwrap();
        assert!(db.is_readonly(rusqlite::MAIN_DB).unwrap());
        db.execute_batch("PRAGMA query_only=OFF;").unwrap();
        assert_eq!(
            db.execute("INSERT INTO data VALUES (1)", [])
                .unwrap_err()
                .sqlite_error_code(),
            Some(rusqlite::ErrorCode::ReadOnly)
        );
        drop(db);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert_eq!(std::fs::read(path).unwrap(), before);
    }
}
