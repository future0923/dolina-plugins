//! Frozen SQL and report JSON are independent copies of the 2026-12-12 compatibility fixtures.
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::{fs, path::Path};
use testlab_storage::{Counts, Filter, ReadError, ReportReader};

const DDL: &str = include_str!("fixtures/runs.sql");
const ROOT: &str = "/fixture/project-0";

fn seed(path: &Path, data: &str) -> Connection {
    let db = Connection::open(path).unwrap();
    db.execute_batch(DDL).unwrap();
    db.execute_batch(data).unwrap();
    db
}

#[test]
fn compares_both_projects_to_the_legacy_service_reports() {
    let fixtures = [
        (
            include_str!("fixtures/project-0.sql"),
            include_str!("fixtures/report-0.json"),
        ),
        (
            include_str!("fixtures/project-1.sql"),
            include_str!("fixtures/report-1.json"),
        ),
    ];
    for (n, (sql, serialized)) in fixtures.into_iter().enumerate() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("runs.sqlite");
        drop(seed(&path, sql));
        let expected: Value = serde_json::from_str(serialized).unwrap();
        let root = format!("/fixture/project-{n}");
        let reader = ReportReader::open(&path, Path::new(&root)).unwrap();
        let page = reader.dashboard(Filter::All, None, 10).unwrap();
        assert_eq!(page.counts.all, 1);
        assert!(page.next.is_none());
        assert_eq!(page.runs.len(), 1);
        let item = &page.runs[0];
        assert_eq!(item.run_id, expected["run"]["runId"]);
        assert_eq!(item.title, expected["run"]["title"]);
        assert_eq!(item.environment, expected["run"]["environment"]);
        assert_eq!(item.state, expected["run"]["state"]);
        assert_eq!(
            item.started_at
                .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true),
            expected["run"]["startedAt"]
        );
        assert_eq!(
            item.ended_at
                .unwrap()
                .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true),
            expected["run"]["endedAt"]
        );
        assert_eq!(
            item.source_conversation.as_deref(),
            expected["sourceConversation"].as_str()
        );
        assert_eq!(item.source_plan.as_deref(), expected["sourcePlan"].as_str());
        assert_eq!(item.platforms.len(), 2);
        for (index, platform) in item.platforms.iter().enumerate() {
            assert_eq!(platform.name, expected["run"]["projects"][index]);
            let case = expected["cases"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["project"] == platform.name)
                .unwrap();
            assert_eq!(platform.total, 1);
            assert_eq!(platform.passed, usize::from(case["result"] == "passed"));
            assert_eq!(platform.failed, usize::from(case["result"] == "failed"));
            assert_eq!(platform.results[0], case["result"]);
        }
        assert_eq!(
            reader
                .dashboard(Filter::Failed, None, 1)
                .unwrap()
                .runs
                .len(),
            usize::from(n == 0)
        );
        assert!(
            reader
                .dashboard(Filter::Running, None, 1)
                .unwrap()
                .runs
                .is_empty()
        );
        let other = format!("/fixture/project-{}", 1 - n);
        assert!(matches!(
            ReportReader::open(&path, Path::new(&other)),
            Err(ReadError::WrongProject)
        ));
    }
}

fn empty(path: &Path) -> Connection {
    seed(
        path,
        "INSERT INTO project_info VALUES(1,'/fixture/project-0','测试工程','[]');",
    )
}

fn insert(db: &Connection, id: &str, state: &str) {
    db.execute(
        "INSERT INTO runs VALUES(?1, ?1, ?2, ?3, 0, '2026-12-12T08:00:00.012+08:00', NULL)",
        params![id, json!({"projects":["api"]}).to_string(), state],
    )
    .unwrap();
}

#[test]
fn pagination_is_stable_for_same_timestamps_and_scoped_to_the_snapshot_and_filter() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("runs.sqlite");
    let db = empty(&path);
    for state in [
        "queued",
        "interrupted",
        "failed",
        "running",
        "error",
        "building",
        "passed",
        "cancelling",
    ] {
        insert(&db, state, state);
    }
    drop(db);
    let reader = ReportReader::open(&path, Path::new(ROOT)).unwrap();
    let first = reader.dashboard(Filter::Running, None, 2).unwrap();
    assert_eq!(
        first.counts,
        Counts {
            all: 8,
            running: 4,
            failed: 2
        }
    );
    let cursor = first.next.as_ref().unwrap();
    let ids = |page: &testlab_storage::DashboardModel| {
        page.runs
            .iter()
            .map(|run| run.run_id.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&first), ["cancelling", "building"]);
    drop(reader);
    let reader = ReportReader::open(&path, Path::new(ROOT)).unwrap();
    let second = reader.dashboard(Filter::Running, Some(cursor), 2).unwrap();
    assert_eq!(ids(&second), ["running", "queued"]);
    assert!(second.next.is_none());
    assert_eq!(
        ids(&reader.dashboard(Filter::Failed, None, 2).unwrap()),
        ["error", "failed"]
    );
    assert!(matches!(
        reader.dashboard(Filter::Failed, Some(cursor), 2),
        Err(ReadError::InvalidCursor)
    ));
    let replacement = dir.path().join("copy.sqlite");
    fs::copy(&path, &replacement).unwrap();
    fs::rename(replacement, &path).unwrap();
    assert!(matches!(
        reader.dashboard(Filter::Running, Some(cursor), 2),
        Err(ReadError::InvalidSnapshot)
    ));
    let other = ReportReader::open(&path, Path::new(ROOT)).unwrap();
    assert!(matches!(
        other.dashboard(Filter::Running, Some(cursor), 2),
        Err(ReadError::InvalidCursor)
    ));
    for limit in [0, 101] {
        assert!(matches!(
            reader.dashboard(Filter::All, None, limit),
            Err(ReadError::InvalidLimit)
        ));
    }
}

#[test]
fn retries_replace_previous_outcomes_and_keep_first_seen_order_and_full_totals() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("runs.sqlite");
    let db = empty(&path);
    db.execute_batch("DROP TABLE run_origins; DROP TABLE plan_origins;")
        .unwrap();
    insert(&db, "run", "running");
    let mut seq = 0;
    let mut record = |body: Value| {
        seq += 1;
        db.execute(
            "INSERT INTO events VALUES('run',?1,'',?2)",
            params![seq, body.to_string()],
        )
        .unwrap();
    };
    let begin = |n| json!({"kind":"case.begin","caseId":format!("{n}"),"project":"api","title":format!("case {n}")});
    let end =
        |n, outcome: &str| json!({"kind":"case.end","caseId":format!("{n}"),"outcome":outcome});
    record(end(99, "unexpected"));
    record(begin(1));
    record(end(1, "unexpected"));
    record(begin(2));
    record(begin(1));
    record(end(1, "flaky"));
    for n in 3..=28 {
        record(begin(n));
        record(end(n, "expected"));
    }
    drop(db);
    let reader = ReportReader::open(&path, Path::new(ROOT)).unwrap();
    let item = reader
        .dashboard(Filter::All, None, 1)
        .unwrap()
        .runs
        .remove(0);
    assert_eq!(
        item.started_at.to_rfc3339(),
        "2026-12-12T00:00:00.012+00:00"
    );
    assert!(
        item.ended_at.is_none() && item.source_plan.is_none() && item.source_conversation.is_none()
    );
    assert_eq!(item.flaky, ["case 1"]);
    let p = &item.platforms[0];
    assert_eq!((p.total, p.passed, p.failed), (28, 27, 0));
    assert_eq!(p.results.len(), 24);
    assert_eq!(&p.results[..3], ["flaky", "running", "passed"]);
}

#[test]
fn missing_incomplete_or_foreign_database_never_becomes_an_empty_dashboard() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("runs.sqlite");
    let open = || ReportReader::open(&path, Path::new(ROOT));
    assert!(matches!(open(), Err(ReadError::InvalidSnapshot)));
    assert!(!path.exists());
    drop(seed(&path, ""));
    assert!(matches!(open(), Err(ReadError::WrongProject)));
    let db = Connection::open(&path).unwrap();
    db.execute_batch("INSERT INTO project_info VALUES(1,'/fixture/project-0','测试工程','[]');")
        .unwrap();
    drop(db);
    let page = open().unwrap().dashboard(Filter::All, None, 1).unwrap();
    assert!(page.runs.is_empty());
    assert!(page.pulse.bars.is_empty());
    assert_eq!(page.pulse.mean_ms, None);
    let sidecar = dir.path().join("runs.sqlite-wal");
    fs::write(&sidecar, b"pending").unwrap();
    assert!(matches!(open(), Err(ReadError::InvalidSnapshot)));
    fs::remove_file(sidecar).unwrap();
    let db = Connection::open(&path).unwrap();
    insert(&db, "broken", "failed");
    db.execute_batch("UPDATE runs SET params='{'").unwrap();
    drop(db);
    assert!(matches!(
        open().unwrap().dashboard(Filter::All, None, 1),
        Err(ReadError::InvalidRecord)
    ));
    #[cfg(unix)]
    {
        let alias = dir.path().join("alias");
        std::os::unix::fs::symlink(&path, &alias).unwrap();
        assert!(matches!(
            ReportReader::open(&alias, Path::new(ROOT)),
            Err(ReadError::InvalidSnapshot)
        ));
    }
}

#[test]
fn only_the_latest_hundred_runs_feed_counts_filters_pages_and_pulse() {
    for excluded in ["failed", "running"] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("runs.sqlite");
        let db = empty(&path);
        insert(&db, "too old", excluded);
        for n in 1..=100 {
            let state = match n {
                1 => "error",
                2 => "queued",
                99 => "failed",
                100 => "running",
                _ => "interrupted",
            };
            insert(&db, &n.to_string(), state);
        }
        drop(db);

        let reader = ReportReader::open(&path, Path::new(ROOT)).unwrap();
        let first = reader.dashboard(Filter::All, None, 60).unwrap();
        assert_eq!(
            first.counts,
            Counts {
                all: 100,
                running: 2,
                failed: 2
            }
        );
        assert_eq!(first.runs.len(), 60);
        assert_eq!(first.runs[0].run_id, "100");
        assert_eq!(
            first
                .pulse
                .bars
                .iter()
                .map(|bar| bar.run_id.as_str())
                .collect::<Vec<_>>(),
            ["1", "99"]
        );
        drop(reader);

        let reader = ReportReader::open(&path, Path::new(ROOT)).unwrap();
        let last = reader
            .dashboard(Filter::All, first.next.as_ref(), 60)
            .unwrap();
        assert_eq!(last.counts, first.counts);
        assert_eq!(last.runs.len(), 40);
        assert_eq!(last.runs[0].run_id, "40");
        assert_eq!(last.runs[39].run_id, "1");
        assert!(last.next.is_none());
        assert!(std::sync::Arc::ptr_eq(&first.pulse, &last.pulse));
        for (filter, ids) in [
            (Filter::Failed, ["99", "1"]),
            (Filter::Running, ["100", "2"]),
        ] {
            let filtered = reader.dashboard(filter, None, 2).unwrap();
            assert_eq!(filtered.counts, first.counts);
            assert_eq!(
                filtered
                    .runs
                    .iter()
                    .map(|run| run.run_id.as_str())
                    .collect::<Vec<_>>(),
                ids
            );
            assert!(filtered.next.is_none());
            assert!(std::sync::Arc::ptr_eq(&filtered.pulse, &first.pulse));
        }
    }
}

#[test]
fn pulse_uses_fourteen_completions_even_when_the_visible_page_only_has_a_queued_run() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("runs.sqlite");
    let db = empty(&path);
    for n in 0..=14 {
        let state = match n {
            7 => "failed",
            14 => "error",
            _ => "passed",
        };
        insert(&db, &n.to_string(), state);
    }
    db.execute_batch("
        UPDATE runs SET ended='2026-12-12T00:00:01.012Z' WHERE id!='14';
        UPDATE runs SET params='{\"projects\":[\"api\",\"ios\"],\"grep\":\"最近完成\"}' WHERE id='14';
    ").unwrap();
    for (id, title, project, outcome) in [
        ("0", "outside", Some("api"), "flaky"),
        ("1", "shared", Some("api"), "flaky"),
        ("7", "unassigned", None, "flaky"),
        ("14", "shared", Some("ios"), "flaky"),
        ("14", "failed", Some("api"), "unexpected"),
    ] {
        let start = if title == "failed" { 3 } else { 1 };
        let mut begin = json!({"kind":"case.begin", "caseId":title, "title":title});
        if let Some(project) = project {
            begin["project"] = json!(project);
        }
        let end = json!({"kind":"case.end", "caseId":title, "outcome":outcome});
        db.execute(
            "INSERT INTO events VALUES(?1,?2,'',?3), (?1,?2+1,'',?4)",
            params![id, start, begin.to_string(), end.to_string()],
        )
        .unwrap();
    }
    for state in ["interrupted", "cancelled", "running", "queued"] {
        insert(&db, state, state);
    }
    drop(db);

    let reader = ReportReader::open(&path, Path::new(ROOT)).unwrap();
    let current = reader.dashboard(Filter::Running, None, 1).unwrap();
    assert_eq!(current.runs[0].run_id, "queued");
    let pulse = &current.pulse;
    assert_eq!(pulse.bars.len(), 14);
    assert_eq!(pulse.passed, 12);
    assert_eq!(pulse.mean_ms, Some(13_000 / 14));
    assert_eq!(pulse.latest_title.as_deref(), Some("最近完成"));
    assert_eq!(
        pulse.unstable,
        ["shared".to_string(), "unassigned".to_string()].into()
    );
    assert_eq!(pulse.first_flaky_run_id.as_deref(), Some("14"));
    assert_eq!(pulse.bars[0].run_id, "1");
    assert_eq!(pulse.bars[6].total, 0);
    let newest = &pulse.bars[13];
    assert_eq!(newest.run_id, "14");
    assert_eq!((newest.passed, newest.total), (1, 2));
    let failures = reader.dashboard(Filter::Failed, None, 1).unwrap();
    assert_eq!(failures.runs[0].run_id, "14");
    assert!(std::sync::Arc::ptr_eq(pulse, &failures.pulse));
}

#[test]
fn archived_runs_do_not_occupy_a_history_slot() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("runs.sqlite");
    let db = seed(&path, include_str!("fixtures/project-0.sql"));
    db.execute("INSERT INTO runtime_options SELECT 'archived:'||id,1 FROM runs", []).unwrap();
    drop(db);
    let reader = ReportReader::open(&path, Path::new(ROOT)).unwrap();
    let page = reader.dashboard(Filter::All, None, 10).unwrap();
    assert_eq!(page.counts.all, 0);
    assert!(page.runs.is_empty());
}
