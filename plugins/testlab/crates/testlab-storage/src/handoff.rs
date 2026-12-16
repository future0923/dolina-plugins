//! Per-project change of writer. The Node daemon and this module both hold
//! BEGIN IMMEDIATE on daemon.lock.sqlite for the lifetime of a writer.
//! writer.sqlite is separate so a drain can be requested while the daemon
//! is busy. We never remove the socket, edit the old schema, or copy a
//! backup over the current database.
mod audit;
pub use audit::Inventory;

use crate::ReadError;
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum HandoffError {
    #[error("project root, data directory or stored project does not match")]
    WrongProject,
    #[error("project still has an active run or exploration")]
    Active,
    #[error("another writer or migration holds the project lock")]
    Busy,
    #[error("invalid writer state or transition")]
    State,
    #[error("data changed or could not be verified; previous snapshot was not restored")]
    Changed,
    #[error("unsupported or inconsistent legacy database: {0}")]
    Invalid(&'static str),
    #[error("snapshot replay failed: {0}")]
    Replay(#[from] ReadError),
    #[error("SQLite operation failed: {0}")]
    Database(#[source] rusqlite::Error),
    #[error("file operation failed: {0}")]
    File(#[from] std::io::Error),
}

type Result<T> = std::result::Result<T, HandoffError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Legacy,
    Draining,
    Verified,
    Native,
    ReadOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Status {
    pub phase: Phase,
    pub generation: u64,
    pub snapshot: Option<PathBuf>,
    pub digest: Option<String>,
}

pub struct Handoff {
    root: PathBuf,
    dir: PathBuf,
}

/// Drop the database connection before releasing the daemon's lock.
pub struct NativeWriter {
    db: Connection,
    _guard: Connection,
    generation: u64,
}

impl NativeWriter {
    pub fn generation(&self) -> u64 {
        self.generation
    }
    pub fn connection(&mut self) -> &mut Connection {
        &mut self.db
    }
    pub fn transaction<T>(
        &mut self,
        f: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<T>,
    ) -> Result<T> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_writable(&tx)?;
        let result = f(&tx)?;
        tx.commit()?;
        Ok(result)
    }
}

// Legacy databases and handoff metadata were created with SQLite's 0/0
// defaults. Never infer compatibility merely from readable tables or a
// missing writer marker. Query SQLite so committed WAL frames are visible.
fn supported(db: &Connection) -> Result<bool> {
    let version: i64 = db
        .prepare_cached("PRAGMA main.user_version")?
        .query_row([], |row| row.get(0))?;
    let application: i64 = db
        .prepare_cached("PRAGMA main.application_id")?
        .query_row([], |row| row.get(0))?;
    Ok(version == 0 && application == 0)
}

/// Validate the SQLite version markers on the current connection. The caller
/// must still hold the project writer lease and check within the transaction
/// that performs the mutation. Rollbacks must remain possible on errors.
pub fn require_writable(db: &Connection) -> Result<()> {
    if !supported(db)? {
        return Err(HandoffError::Invalid(
            "unsupported SQLite user_version or application_id",
        ));
    }
    Ok(())
}

fn open(path: &Path, flags: OpenFlags) -> Result<Connection> {
    if path.is_symlink() || (path.try_exists()? && !path.is_file()) {
        return Err(HandoffError::Invalid("expected a regular file"));
    }
    if flags.contains(WRITE) && path.try_exists()? {
        require_writable(&open(path, READ)?)?;
    }
    let db = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
    db.busy_timeout(Duration::ZERO)?;
    if flags.contains(WRITE) {
        require_writable(&db)?;
    }
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL")?;
    Ok(db)
}

const READ: OpenFlags = OpenFlags::SQLITE_OPEN_READ_ONLY;
const WRITE: OpenFlags = OpenFlags::SQLITE_OPEN_READ_WRITE;
const CREATE: OpenFlags = WRITE.union(OpenFlags::SQLITE_OPEN_CREATE);
// The previous service can be checkpointing its last WAL connection while
// we read project_info, before we even attempt BEGIN IMMEDIATE.
impl From<rusqlite::Error> for HandoffError {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => {
                Self::Busy
            }
            _ => Self::Database(error),
        }
    }
}

fn lock(db: &Connection) -> Result<()> {
    db.execute_batch("BEGIN IMMEDIATE")?;
    require_writable(db)
}

impl Handoff {
    /// Both arguments are authorized by the caller. Match the legacy
    /// realpath + SHA-256 convention before opening any file for writing.
    pub fn open(project: &Path, dir: &Path) -> Result<Self> {
        let root = project.canonicalize()?;
        let hash = format!("{:x}", Sha256::digest(root.as_os_str().as_encoded_bytes()));
        if !root.is_dir()
            || !dir.is_dir()
            || dir.is_symlink()
            || dir.file_name().and_then(|x| x.to_str()) != Some(&hash)
        {
            return Err(HandoffError::WrongProject);
        }
        let this = Self {
            root,
            dir: dir.canonicalize()?,
        };
        this.database(READ)?;
        Ok(this)
    }

    fn database(&self, flags: OpenFlags) -> Result<Connection> {
        let db = open(&self.dir.join("runs.sqlite"), flags)?;
        let root: Option<String> = db
            .query_row("SELECT root FROM project_info WHERE id=1", [], |row| {
                row.get(0)
            })
            .optional()?;
        // run_start without project_inspect and project_forget both leave
        // this optional row absent. Never recreate a forgotten association.
        if root
            .as_deref()
            .is_some_and(|s| Some(s) != self.root.to_str())
        {
            return Err(HandoffError::WrongProject);
        }
        Ok(db)
    }

    /// Read a consistent inventory without creating a marker, acquiring the
    /// daemon lock, expiring artifacts, or initializing the legacy service.
    pub fn audit(&self) -> Result<Inventory> {
        audit::inspect(&self.database(READ)?)
    }

    fn preflight(&self) -> Result<()> {
        require_writable(&self.database(READ)?)?;
        if self.state_path().try_exists()? {
            require_writable(&open(&self.state_path(), READ)?)?;
        }
        Ok(())
    }

    fn daemon_lock(&self) -> Result<Connection> {
        self.preflight()?;
        let guard = open(&self.dir.join("daemon.lock.sqlite"), CREATE)?;
        lock(&guard)?;
        Ok(guard)
    }

    fn state_path(&self) -> PathBuf {
        self.dir.join("writer.sqlite")
    }

    pub fn status(&self) -> Result<Status> {
        // Read-only protection is computed, never published into a future DB.
        let uninitialized = |phase| Status {
            phase,
            generation: 0,
            snapshot: None,
            digest: None,
        };
        if !supported(&self.database(READ)?)? {
            return Ok(uninitialized(Phase::ReadOnly));
        }
        if !self.state_path().try_exists()? && !self.state_path().is_symlink() {
            return Ok(uninitialized(Phase::Legacy));
        }
        let db = open(&self.state_path(), READ)?;
        if !supported(&db)? {
            return Ok(uninitialized(Phase::ReadOnly));
        }
        self.read_state(&db)
    }

    fn read_state(&self, db: &Connection) -> Result<Status> {
        let (phase, generation, snapshot, digest, root): (
            String,
            u64,
            Option<String>,
            Option<String>,
            String,
        ) = db.query_row(
            "SELECT phase,generation,snapshot,digest,project FROM writer WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;
        let phase = match phase.as_str() {
            "legacy" => Phase::Legacy,
            "draining" => Phase::Draining,
            "verified" => Phase::Verified,
            "native" => Phase::Native,
            "read_only" => Phase::ReadOnly,
            _ => return Err(HandoffError::State),
        };
        let certified = matches!(phase, Phase::Verified | Phase::Native | Phase::ReadOnly);
        if self.root != Path::new(&root)
            || certified != snapshot.is_some()
            || certified != digest.is_some()
            || snapshot.as_deref().is_some_and(|s| {
                !s.starts_with("checkpoint-")
                    || !s.ends_with(".sqlite")
                    || Path::new(s).file_name() != Some(s.as_ref())
            })
        {
            return Err(HandoffError::State);
        }
        Ok(Status {
            phase,
            generation,
            snapshot: snapshot.map(|s| self.dir.join(s)),
            digest,
        })
    }

    /// Freeze new legacy work. Active jobs are drained by the daemon, never killed.
    pub fn drain(&self) -> Result<Status> {
        self.preflight()?;
        let db = open(&self.state_path(), CREATE)?;
        lock(&db)?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS writer(
            id INTEGER PRIMARY KEY CHECK(id=1), project TEXT NOT NULL,
            phase TEXT NOT NULL CHECK(phase IN('legacy','draining','verified','native','read_only')),
            generation INTEGER NOT NULL CHECK(generation>=0), snapshot TEXT, digest TEXT);
            CREATE TABLE IF NOT EXISTS checkpoints(
            snapshot TEXT PRIMARY KEY, generation INTEGER NOT NULL, digest TEXT NOT NULL, audit TEXT NOT NULL)")?;
        db.execute(
            "INSERT OR IGNORE INTO writer VALUES (1,?1,'legacy',0,NULL,NULL)",
            [self.root.to_str().ok_or(HandoffError::WrongProject)?],
        )?;
        let state = self.read_state(&db)?;
        if !matches!(state.phase, Phase::Legacy | Phase::Draining) {
            return Err(HandoffError::State);
        }
        db.execute("UPDATE writer SET phase='draining' WHERE id=1", [])?;
        self.publish(db)
    }

    fn publish(&self, db: Connection) -> Result<Status> {
        require_writable(&self.database(READ)?)?;
        let state = self.read_state(&db)?;
        db.execute_batch("COMMIT")?;
        Ok(state)
    }

    fn migration(&self) -> Result<(Connection, Status)> {
        let db = open(&self.state_path(), WRITE)?;
        lock(&db)?;
        let state = self.read_state(&db)?;
        Ok((db, state))
    }

    /// Re-run after a crash in draining. The final pinned backup contains
    /// committed WAL frames, including work finished after the drain request.
    pub fn verify(&self) -> Result<Status> {
        let _guard = self.daemon_lock()?;
        let (db, state) = self.migration()?;
        if state.phase != Phase::Draining {
            return Err(HandoffError::State);
        }
        let source = self.database(READ)?;
        let (file, hash, inventory) = audit::backup(&source, &self.root, &self.dir)?;
        db.execute(
            "INSERT INTO checkpoints VALUES(?1,?2,?3,?4)",
            params![file, state.generation, hash, inventory],
        )?;
        db.execute(
            "UPDATE writer SET phase='verified',snapshot=?1,digest=?2 WHERE id=1",
            params![file, hash],
        )?;
        self.publish(db)
    }

    fn check(&self, state: &Status) -> Result<()> {
        let snapshot = state.snapshot.as_deref().ok_or(HandoffError::State)?;
        let hash = state.digest.as_deref().ok_or(HandoffError::State)?;
        audit::validate(&self.database(READ)?, snapshot, &self.root, hash)
    }

    pub fn activate(&self) -> Result<Status> {
        if self.status()?.phase == Phase::Draining {
            self.verify()?;
        }
        let _guard = self.daemon_lock()?;
        let (db, state) = self.migration()?;
        if state.phase == Phase::Native {
            return Ok(state);
        }
        if state.phase != Phase::Verified {
            return Err(HandoffError::State);
        }
        self.check(&state)?;
        db.execute(
            "UPDATE writer SET phase='native',generation=generation+1 WHERE id=1",
            [],
        )?;
        self.publish(db)
    }

    pub fn writer(&self) -> Result<NativeWriter> {
        let guard = self.daemon_lock()?;
        let state = self.status()?;
        if state.phase != Phase::Native {
            return Err(HandoffError::State);
        }
        let db = self.database(WRITE)?;
        audit::schema(&db)?;
        Ok(NativeWriter {
            db,
            _guard: guard,
            generation: state.generation,
        })
    }

    /// Re-enable legacy code on the *same* database only if we can prove
    /// that no new data have to be reconciled. No snapshot is ever restored.
    pub fn rollback(&self) -> Result<Status> {
        let _guard = self.daemon_lock()?;
        let (db, state) = self.migration()?;
        match state.phase {
            Phase::Legacy => return Ok(state),
            Phase::ReadOnly => return Err(HandoffError::Changed),
            Phase::Native | Phase::Verified if self.check(&state).is_err() => {
                db.execute("UPDATE writer SET phase='read_only' WHERE id=1", [])?;
                self.publish(db)?;
                return Err(HandoffError::Changed);
            }
            _ => {}
        }
        db.execute("UPDATE writer SET phase='legacy',generation=generation+1,snapshot=NULL,digest=NULL WHERE id=1",[])?;
        self.publish(db)
    }
}
