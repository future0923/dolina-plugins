use rusqlite::{Connection, params};
use serde_json::json;
use std::path::Path;
use testlab_storage::{
    ReportReader,
    step::{Screenshot, StepError, StepKey},
};

fn key(n: usize) -> StepKey {
    StepKey {
        run: format!("34d77c37-5abc-4d85-8c84-436c51f73c6{n}"),
        case: "ios-case".into(),
        attempt: 0,
        step: "price".into(),
    }
}

fn with_snapshot(n: usize, modify: impl FnOnce(&Connection), read: impl FnOnce(&ReportReader)) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("runs.sqlite");
    let db = Connection::open(&path).unwrap();
    db.execute_batch(include_str!("fixtures/runs.sql")).unwrap();
    db.execute_batch(
        [
            include_str!("fixtures/project-0.sql"),
            include_str!("fixtures/project-1.sql"),
        ][n],
    )
    .unwrap();
    modify(&db);
    drop(db);
    let before = std::fs::read(&path).unwrap();
    let reader = ReportReader::open(&path, Path::new(&format!("/fixture/project-{n}"))).unwrap();
    read(&reader);
    drop(reader);
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn exact_legacy_step_in_each_project_keeps_its_own_assertion_and_parent_image() {
    for n in 0..2 {
        with_snapshot(
            n,
            |_| {},
            |reader| {
                let target = key(n);
                let mut encoded = serde_json::to_value(&target).unwrap();
                assert_eq!(
                    serde_json::from_value::<StepKey>(encoded.clone()).unwrap(),
                    target
                );
                encoded["project"] = json!("/other");
                assert!(serde_json::from_value::<StepKey>(encoded).is_err());

                let step = reader.step(&target).unwrap();
                assert_eq!(step.title, "金额核对");
                assert_eq!(step.duration_ms, Some(100));
                assert_eq!(step.error.as_deref(), (n == 0).then_some("金额不符"));
                assert_eq!(
                    step.checks,
                    [json!({"rule":"AMOUNT","expected":1000,"actual":([900,1000][n])})]
                );
                assert_eq!(step.screenshots.len(), 1);
                if n == 0 {
                    assert_eq!(
                        step.screenshots[0],
                        Screenshot::Purged {
                            id: "ios-shot".into()
                        }
                    );
                } else {
                    let Screenshot::Available { id, mime, bytes } = &step.screenshots[0] else {
                        panic!()
                    };
                    assert_eq!(id, "ios-shot");
                    assert_eq!(mime, "image/png");
                    assert_eq!(bytes.len(), 68);
                }
                for missing in [
                    key(1 - n),
                    StepKey {
                        attempt: 1,
                        ..target.clone()
                    },
                    StepKey {
                        step: "missing".into(),
                        ..target.clone()
                    },
                    StepKey {
                        case: "missing".into(),
                        ..target.clone()
                    },
                ] {
                    assert!(matches!(reader.step(&missing), Err(StepError::NotFound)));
                }
            },
        );
    }
}

fn retry(db: &Connection) {
    let events = [
        json!({"kind":"case.begin"}),
        json!({"kind":"step.begin","stepId":"page","title":"打开"}),
        json!({"kind":"step.begin","stepId":"price","title":"重试","parentId":"page"}),
        json!({"kind":"step.begin","stepId":"attach","title":"附件","parentId":"price"}),
        json!({"kind":"step.end","stepId":"attach","durationMs":1,"evidenceStepId":"price","evidence":[
            {"kind":"check","data":{"expected":{"cents":1000},"actual":{"cents":1000}}},
            {"kind":"observe","data":{"value":"not a check"}}
        ]}),
        json!({"kind":"step.end","stepId":"price","durationMs":9}),
        json!({"kind":"step.end","stepId":"page"}),
        json!({"kind":"case.end"}),
    ];
    for (seq, mut event) in events.into_iter().enumerate() {
        event["caseId"] = json!("ios-case");
        event["attempt"] = json!(1);
        db.execute(
            "INSERT INTO events VALUES (?1,?2,'',?3)",
            params![key(1).run, seq + 20, event.to_string()],
        )
        .unwrap();
    }
}

#[test]
fn retry_with_reused_step_ids_does_not_inherit_the_first_image_or_case_checks() {
    with_snapshot(1, retry, |reader| {
        let target = StepKey {
            attempt: 1,
            ..key(1)
        };
        let step = reader.step(&target).unwrap();
        assert_eq!(step.title, "重试");
        assert_eq!(step.duration_ms, Some(9));
        assert_eq!(
            step.checks,
            [json!({"expected":{"cents":1000},"actual":{"cents":1000}})]
        );
        assert!(step.screenshots.is_empty());
        let helper = reader
            .step(&StepKey {
                step: "attach".into(),
                ..target
            })
            .unwrap();
        assert!(helper.checks.is_empty());
        assert_eq!(reader.step(&key(1)).unwrap().screenshots.len(), 1);
    });
}

#[test]
fn expired_direct_capture_precedes_live_parent_and_never_returns_expired_bytes() {
    with_snapshot(
        1,
        |db| {
            db.execute(
                "INSERT INTO artifacts VALUES ('late',?1,'image/jpeg',X'ffd8ffe0ffd9',1)",
                [key(1).run],
            )
            .unwrap();
            let event = json!({"kind":"artifact","caseId":"ios-case","stepId":"price","artifactId":"late","contentType":"image/jpeg","bytes":6});
            db.execute("UPDATE events SET body=?1 WHERE seq=6", [event.to_string()])
                .unwrap();
        },
        |reader| {
            let step = reader.step(&key(1)).unwrap();
            assert_eq!(
                step.screenshots,
                [Screenshot::Expired { id: "late".into() }]
            );
            assert_eq!(step.checks.len(), 1);
        },
    );
}

#[test]
fn rejects_oversized_images_before_returning_a_blob() {
    with_snapshot(
        1,
        |db| {
            db.execute(
                "UPDATE artifacts SET bytes=zeroblob(2097153) WHERE id='ios-shot'",
                [],
            )
            .unwrap();
        },
        |reader| assert!(matches!(reader.step(&key(1)), Err(StepError::TooLarge))),
    );
}

#[test]
fn broken_links_and_duplicate_owners_never_fall_back_to_unrelated_images() {
    for sql in [
        "UPDATE events SET body=json_set(body,'$.parentId','price') WHERE seq=3",
        "UPDATE events SET body=json_set(body,'$.parentId','missing') WHERE seq=5",
        "UPDATE events SET body=json_set(body,'$.attempt',1) WHERE seq=4",
        "UPDATE events SET body=json_set(body,'$.artifactId','android-shot') WHERE seq=4",
        "UPDATE artifacts SET run='another' WHERE id='ios-shot'",
        "DELETE FROM artifacts WHERE id='ios-shot'",
        "UPDATE artifacts SET mime='image/jpeg' WHERE id='ios-shot'",
        "UPDATE artifacts SET bytes=zeroblob(68) WHERE id='ios-shot'",
    ] {
        with_snapshot(
            1,
            |db| {
                db.execute(sql, []).unwrap();
            },
            |reader| {
                assert!(
                    matches!(reader.step(&key(1)), Err(StepError::InvalidRecord)),
                    "{sql}"
                );
            },
        );
    }
}

#[test]
fn shared_frame_keeps_its_own_step_attachment_identity() {
    with_snapshot(0, |db| {
        db.execute_batch("UPDATE events SET body=json_set(body,'$.blobId','ios-shot','$.artifactId','shared-copy') WHERE seq=4").unwrap();
    }, |reader| {
        let frame = reader.step(&key(0)).unwrap();
        assert_eq!(frame.screenshots, [Screenshot::Purged { id: "shared-copy".into() }]);
    });
}
