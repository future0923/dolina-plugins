use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf, process::Command};
use testlab_storage::{
    Filter, ReportReader,
    handoff::{Handoff, HandoffError, Phase},
};

const RUN: &str = "34d77c37-5abc-4d85-8c84-436c51f73c60";
const CLI: &str = env!("CARGO_BIN_EXE_testlab-handoff");
struct Project {
    _tmp: tempfile::TempDir,
    project: PathBuf,
    dir: PathBuf,
    db: Connection,
}
impl Project {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().canonicalize().unwrap();
        let dir = project.join(format!(
            "{:x}",
            Sha256::digest(project.as_os_str().as_encoded_bytes())
        ));
        fs::create_dir(&dir).unwrap();
        let db = Connection::open(dir.join("runs.sqlite")).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0")
            .unwrap();
        db.execute_batch(include_str!("fixtures/runs.sql")).unwrap();
        db.execute_batch(include_str!("fixtures/project-0.sql"))
            .unwrap();
        db.execute(
            "UPDATE project_info SET root=?1",
            [project.to_str().unwrap()],
        )
        .unwrap();
        Self {
            _tmp: tmp,
            project,
            dir,
            db,
        }
    }
    fn open(&self) -> Handoff {
        Handoff::open(&self.project, &self.dir).unwrap()
    }
    fn cli(&self, op: &str) -> serde_json::Value {
        let out = Command::new(CLI)
            .arg(op)
            .arg(&self.project)
            .arg(&self.dir)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    }
}

#[test]
fn writer_respects_node_lock_sees_final_wal_and_preserves_history() {
    let p = Project::new();
    let owner = Connection::open(p.dir.join("daemon.lock.sqlite")).unwrap();
    owner.execute_batch("BEGIN IMMEDIATE").unwrap();
    let before = p.cli("status");
    assert_eq!(before["phase"], "legacy");
    assert!(!p.dir.join("writer.sqlite").exists());
    assert_eq!(p.cli("drain")["phase"], "draining");
    assert!(matches!(p.open().verify(), Err(HandoffError::Busy)));
    assert_eq!(p.open().status().unwrap().phase, Phase::Draining);
    // Last committed changes are in WAL, not the main file.
    p.db.execute("INSERT INTO plan_origins VALUES(?1,'scheduled')", [RUN])
        .unwrap();
    p.db.execute(
        "INSERT INTO artifacts VALUES('expired',?1,'text/plain',X'616263',0)",
        [RUN],
    )
    .unwrap();
    assert!(p.dir.join("runs.sqlite-wal").metadata().unwrap().len() > 0);
    drop(owner);
    let verified = p.cli("verify");
    let path = PathBuf::from(verified["snapshot"].as_str().unwrap());
    let snapshot = ReportReader::open(&path, &p.project).unwrap();
    let dashboard = snapshot.dashboard(Filter::All, None, 10).unwrap();
    assert_eq!(dashboard.runs[0].source_plan.as_deref(), Some("scheduled"));
    let status_db = Connection::open(p.dir.join("writer.sqlite")).unwrap();
    let receipt: String = status_db
        .query_row("SELECT audit FROM checkpoints", [], |r| r.get(0))
        .unwrap();
    let audit: serde_json::Value = serde_json::from_str(&receipt).unwrap();
    assert_eq!(audit["digest"], verified["digest"]);
    assert_eq!(audit["rows"]["artifacts"], 3);
    assert_eq!(audit["artifacts"]["ios-shot"]["status"], "purged");
    assert_eq!(audit["artifacts"]["expired"]["status"], "expired");
    assert_eq!(
        audit["artifacts"]["expired"]["sha256"],
        format!("{:x}", Sha256::digest(b"abc"))
    );
    assert_eq!(audit["artifacts"]["android-shot"]["status"], "available");
    assert_eq!(audit["event_watermarks"][RUN], audit["rows"]["events"]);
    assert_eq!(p.cli("activate")["generation"], 1);
    let writer = p.open().writer().unwrap();
    assert_eq!(writer.generation(), 1);
    assert!(matches!(p.open().writer(), Err(HandoffError::Busy)));
    assert!(matches!(p.open().rollback(), Err(HandoffError::Busy)));
    let node = Connection::open(p.dir.join("daemon.lock.sqlite")).unwrap();
    node.busy_timeout(std::time::Duration::ZERO).unwrap();
    assert_eq!(
        node.execute_batch("BEGIN IMMEDIATE")
            .unwrap_err()
            .sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy)
    );
    drop(writer);
    assert_eq!(p.cli("rollback")["generation"], 2);
    assert_eq!(p.cli("status")["phase"], "legacy");
    assert!(matches!(p.open().writer(), Err(HandoffError::State)));
    assert_eq!(
        p.db.query_row(
            "SELECT count(*) FROM artifacts WHERE bytes IS NULL",
            [],
            |r| r.get::<_, u64>(0)
        )
        .unwrap(),
        1
    );
    p.cli("drain");
    assert_eq!(p.cli("activate")["generation"], 3);
}

#[test]
fn names_and_project_identity_are_not_interchangeable() {
    let p = Project::new();
    let other = Project::new();
    assert!(matches!(
        Handoff::open(&other.project, &p.dir),
        Err(HandoffError::WrongProject)
    ));
    p.db.execute("UPDATE project_info SET root='/elsewhere'", [])
        .unwrap();
    assert!(matches!(
        Handoff::open(&p.project, &p.dir),
        Err(HandoffError::WrongProject)
    ));
    assert!(!p.dir.join("writer.sqlite").exists());
}

#[test]
fn unfinished_work_and_invalid_evidence_prevent_verification() {
    let p = Project::new();
    let h = p.open();
    h.drain().unwrap();
    for (sql, active) in [
        ("UPDATE runs SET ended=NULL", true),
        (
            "INSERT INTO explorations VALUES ('busy','{\"state\":\"active\"}')",
            true,
        ),
        ("DELETE FROM artifacts WHERE id='ios-shot'", false),
        (
            "UPDATE artifacts SET bytes=zeroblob(68) WHERE id='android-shot'",
            false,
        ),
        ("UPDATE events SET body='broken' WHERE seq=1", false),
        ("UPDATE runs SET params='{}'", false),
    ] {
        p.db.execute_batch(sql).unwrap();
        let Err(error) = h.verify() else {
            panic!("accepted {sql}")
        };
        assert_eq!(active, matches!(error, HandoffError::Active), "{error:?}");
        assert_eq!(h.status().unwrap().phase, Phase::Draining);
        p.db.execute_batch("DELETE FROM events; DELETE FROM runs; DELETE FROM explorations;
            DELETE FROM artifacts; DELETE FROM project_info; DELETE FROM platform_sources; DELETE FROM run_origins;").unwrap();
        p.db.execute_batch(include_str!("fixtures/project-0.sql"))
            .unwrap();
        p.db.execute(
            "UPDATE project_info SET root=?1",
            [p.project.to_str().unwrap()],
        )
        .unwrap();
    }
    assert_eq!(h.rollback().unwrap().phase, Phase::Legacy);
}

#[test]
fn changes_after_verification_cannot_be_published_or_discarded() {
    let p = Project::new();
    let h = p.open();
    h.drain().unwrap();
    h.verify().unwrap();
    // Same count and event cursor, different value.
    p.db.execute(
        "UPDATE platform_sources SET directory='/new' WHERE platform='ios'",
        [],
    )
    .unwrap();
    assert!(matches!(h.activate(), Err(HandoffError::Changed)));
    assert!(matches!(h.rollback(), Err(HandoffError::Changed)));
    assert_eq!(h.status().unwrap().phase, Phase::ReadOnly);
    assert!(h.writer().is_err());
    assert!(h.drain().is_err());
    assert_eq!(
        p.db.query_row(
            "SELECT directory FROM platform_sources WHERE platform='ios'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "/new"
    );
}

#[test]
fn interrupted_verification_and_native_commits_recover_without_overwrite() {
    const CHILD: &str = "TESTLAB_STORAGE_HANDOFF_CRASH_PROJECT";
    if let Some(root) = std::env::var_os(CHILD) {
        let project = PathBuf::from(root);
        let dir = project.join(format!(
            "{:x}",
            Sha256::digest(project.as_os_str().as_encoded_bytes())
        ));
        let h = Handoff::open(&project, &dir).unwrap();
        if h.status().unwrap().phase == Phase::Draining {
            // Crash after writing an unpublished snapshot but before committing the marker.
            let owner = Connection::open(dir.join("daemon.lock.sqlite")).unwrap();
            owner.execute_batch("BEGIN IMMEDIATE").unwrap();
            let marker = Connection::open(dir.join("writer.sqlite")).unwrap();
            marker.execute_batch("BEGIN IMMEDIATE; UPDATE writer SET phase='verified', snapshot='checkpoint-lost.sqlite'").unwrap();
            fs::write(dir.join("checkpoint-lost.sqlite"), b"incomplete").unwrap();
            std::process::exit(73);
        }
        let mut writer = h.writer().unwrap();
        writer
            .transaction(|tx| tx.execute("INSERT INTO runtime_options VALUES('recorded',1)", []))
            .unwrap();
        writer
            .connection()
            .execute_batch("BEGIN IMMEDIATE; INSERT INTO runtime_options VALUES('incomplete',1)")
            .unwrap();
        std::process::exit(74);
    }
    let p = Project::new();
    let crash = || {
        Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "interrupted_verification_and_native_commits_recover_without_overwrite",
            ])
            .env(CHILD, &p.project)
            .status()
            .unwrap()
            .code()
            .unwrap()
    };
    p.cli("drain");
    assert_eq!(crash(), 73);
    assert_eq!(p.cli("status")["phase"], "draining");
    let native = p.cli("activate");
    assert_ne!(
        native["snapshot"].as_str().unwrap(),
        p.dir.join("checkpoint-lost.sqlite").to_str().unwrap()
    );
    assert_eq!(crash(), 74);
    let h = p.open();
    let mut recovered = h.writer().unwrap();
    assert_eq!(recovered.generation(), 1);
    assert_eq!(
        recovered
            .connection()
            .query_row("SELECT group_concat(name) FROM runtime_options", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
        "recorded"
    );
    drop(recovered);
    assert!(matches!(h.rollback(), Err(HandoffError::Changed)));
    assert_eq!(h.status().unwrap().phase, Phase::ReadOnly);
    assert_eq!(
        p.db.query_row("SELECT count(*) FROM runtime_options", [], |r| r
            .get::<_, u64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn empty_project_and_direct_run_do_not_require_restoring_forgotten_binding() {
    let p = Project::new();
    p.db.execute("DELETE FROM project_info", []).unwrap();
    let before = p.cli("audit");
    assert!(!p.dir.join("writer.sqlite").exists());
    assert_eq!(before["inventory"]["recent_reports"][0]["run"], RUN);
    assert_eq!(before["inventory"]["rows"]["project_info"], 0);
    assert!(
        before["inventory"]["key_digests"]["runs"]
            .as_str()
            .is_some()
    );
    let h = p.open();
    h.drain().unwrap();
    let native = h.activate().unwrap();
    // The public reader still rejects unbound snapshots.
    assert!(ReportReader::open(native.snapshot.as_ref().unwrap(), &p.project).is_err());
    assert_eq!(p.cli("audit")["inventory"], before["inventory"]);
    h.rollback().unwrap();
    p.db.execute_batch(
        "DELETE FROM events; DELETE FROM artifacts; DELETE FROM runs; DELETE FROM run_origins;",
    )
    .unwrap();
    let audit = p.cli("audit");
    assert_eq!(audit["inventory"]["rows"]["runs"], 0);
    h.drain().unwrap();
    h.activate().unwrap();
    assert_eq!(p.cli("audit")["inventory"], audit["inventory"]);
    let other = Project::new();
    assert!(Handoff::open(&other.project, &p.dir).is_err());
}

#[test]
fn readable_reports_with_an_incompatible_writer_schema_cannot_be_activated() {
    let p = Project::new();
    let h = p.open();
    p.db.execute_batch("ALTER TABLE devices RENAME COLUMN model TO old_model;")
        .unwrap();
    assert!(matches!(h.audit(), Err(HandoffError::Invalid("devices"))));
    h.drain().unwrap();
    assert!(matches!(
        h.activate(),
        Err(HandoffError::Invalid("devices"))
    ));
    p.db.execute_batch("ALTER TABLE devices RENAME COLUMN old_model TO model;")
        .unwrap();
    h.activate().unwrap();
    // The writer also checks its actual schema again when taking ownership.
    p.db.execute_batch("ALTER TABLE events ADD COLUMN extra TEXT;")
        .unwrap();
    assert!(matches!(h.writer(), Err(HandoffError::Invalid("events"))));
}

#[test]
fn busy_during_project_check_is_retryable_but_a_bad_phase_is_not() {
    let p = Project::new();
    let verify = || {
        Command::new(CLI)
            .arg("verify")
            .arg(&p.project)
            .arg(&p.dir)
            .output()
            .unwrap()
            .status
            .code()
    };
    p.db.execute_batch("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE")
        .unwrap();
    assert_eq!(verify(), Some(75));
    p.db.execute_batch("ROLLBACK").unwrap();
    assert_eq!(p.cli("status")["phase"], "legacy");
    assert_eq!(verify(), Some(1));
}

#[test]
fn future_run_database_is_readable_but_never_claimed_without_a_marker() {
    for pragma in [
        "PRAGMA user_version=1",
        "PRAGMA application_id=123",
        "PRAGMA user_version=-1; PRAGMA application_id=345",
    ] {
        let p = Project::new();
        let h = p.open();
        p.db.execute_batch(pragma).unwrap();
        assert_eq!(h.status().unwrap().phase, Phase::ReadOnly);
        h.audit().unwrap();
        for result in [h.drain(), h.verify(), h.activate(), h.rollback()] {
            assert!(matches!(result, Err(HandoffError::Invalid(_))));
        }
        assert!(matches!(h.writer(), Err(HandoffError::Invalid(_))));
        assert!(!p.dir.join("writer.sqlite").exists());
        assert!(!p.dir.join("daemon.lock.sqlite").exists());

        let snapshot = p.project.join("read-only.sqlite");
        p.db.backup("main", &snapshot, None).unwrap();
        let reader = ReportReader::open(&snapshot, &p.project).unwrap();
        assert!(
            !reader
                .dashboard(Filter::All, None, 14)
                .unwrap()
                .runs
                .is_empty()
        );
    }
}

#[test]
fn unknown_headers_are_rechecked_at_each_transition_and_inside_write_transactions() {
    let p = Project::new();
    let h = p.open();
    h.drain().unwrap();
    p.db.execute_batch("PRAGMA user_version=23").unwrap();
    assert!(matches!(h.verify(), Err(HandoffError::Invalid(_))));
    p.db.execute_batch("PRAGMA user_version=0").unwrap();
    assert_eq!(h.status().unwrap().phase, Phase::Draining);
    h.verify().unwrap();
    p.db.execute_batch("PRAGMA application_id=12").unwrap();
    assert!(matches!(h.activate(), Err(HandoffError::Invalid(_))));
    p.db.execute_batch("PRAGMA application_id=0").unwrap();
    assert_eq!(h.status().unwrap().phase, Phase::Verified);
    h.activate().unwrap();
    let mut writer = h.writer().unwrap();
    p.db.execute_batch("PRAGMA user_version=33").unwrap();
    let result = writer.transaction::<()>(|_| panic!("refuse writes before calling the closure"));
    assert!(matches!(result, Err(HandoffError::Invalid(_))));
    drop(writer);
    assert!(matches!(h.writer(), Err(HandoffError::Invalid(_))));
    assert!(matches!(h.rollback(), Err(HandoffError::Invalid(_))));
    p.db.execute_batch("PRAGMA user_version=0").unwrap();
    assert_eq!(h.status().unwrap().phase, Phase::Native);
}

#[test]
fn future_marker_cannot_be_initialized_as_legacy() {
    let p = Project::new();
    let h = p.open();
    let marker = p.dir.join("writer.sqlite");
    let db = Connection::open(&marker).unwrap();
    db.execute_batch("PRAGMA application_id=37").unwrap();
    drop(db);
    let bytes = fs::read(&marker).unwrap();
    assert_eq!(h.status().unwrap().phase, Phase::ReadOnly);
    assert!(matches!(h.drain(), Err(HandoffError::Invalid(_))));
    assert!(matches!(h.activate(), Err(HandoffError::Invalid(_))));
    assert_eq!(fs::read(&marker).unwrap(), bytes);
    assert!(!p.dir.join("daemon.lock.sqlite").exists());
}
