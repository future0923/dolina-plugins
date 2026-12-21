//! Integration against the real host services without launching a desktop or a model.
#[cfg(test)]
mod tests {
    use dolina::NativeFixture;
    use dolina_plugin_sdk::project::{Project, ReadError};
    use rusqlite::Connection;
    use smol::block_on;
    use testlab_plugin::{DashboardError, Filter, ID, dashboard};

    const DDL: &str = include_str!("../../../crates/testlab-storage/tests/fixtures/runs.sql");
    const SAMPLES: [&str; 2] = [
        include_str!("../../../crates/testlab-storage/tests/fixtures/project-0.sql"),
        include_str!("../../../crates/testlab-storage/tests/fixtures/project-1.sql"),
    ];

    #[test]
    fn legacy_links_and_comparison_keep_the_correct_attempt_and_snapshot() {
        use testlab_plugin::evidence::{
            EvidenceError, Screenshot, StepError, compare, open, open_legacy,
        };
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let project = Project {
            root: root.clone(),
            name: "同名项目".into(),
            extra_dirs: vec![],
        };
        let host = NativeFixture::new(ID, Some(project.clone())).unwrap();
        let other = NativeFixture::new(ID, Some(project)).unwrap();
        let refs = host.references.clone();
        let path = host.snapshot_path("runs.sqlite").unwrap();
        let db = Connection::open(&path).unwrap();
        db.execute_batch(DDL).unwrap();
        db.execute_batch(SAMPLES[0]).unwrap();
        // Replay two runs in one *synthetic* project. Give run 2 its own
        // globally unique artifact and request ids. Step and case ids overlap.
        let second = SAMPLES[1]
            .lines()
            .filter(|s| {
                !s.starts_with("INSERT INTO project_info")
                    && !s.starts_with("INSERT INTO platform_sources")
            })
            .collect::<Vec<_>>()
            .join("\n")
            .replace("same-request", "other-request")
            .replace("-shot", "-shot-current");
        db.execute_batch(&second).unwrap();
        db.execute("UPDATE project_info SET root=?1", [root.to_str().unwrap()])
            .unwrap();
        drop(db);
        let before = std::fs::read(&path).unwrap();
        let requests: serde_json::Value = serde_json::from_str(include_str!(
            "../../../crates/testlab-storage/tests/fixtures/requests.json"
        ))
        .unwrap();
        let legacy = |json| block_on(open_legacy(&refs, serde_json::from_value(json).unwrap()));
        assert!(matches!(
            legacy(requests[0]["link"].clone()),
            Err(EvidenceError::Host(ReadError::OutsideScope))
        ));
        let [left, right] = [0, 1].map(|n: usize| {
            let mut old = requests[n]["link"].clone();
            old["project"] = serde_json::json!(root);
            let (link, detail) = legacy(old).unwrap();
            assert!(!link.resource.contains(root.to_str().unwrap()));
            assert_eq!(block_on(open(&refs, &link)).unwrap(), detail);
            link
        });
        let [base, head] = block_on(compare(&refs, &left, &right)).unwrap();
        assert_eq!(base.checks[0]["actual"], 900);
        assert_eq!(head.checks[0]["actual"], 1000);
        assert!(matches!(&base.screenshots[..], [Screenshot::Purged{id}] if id=="ios-shot"));
        assert!(
            matches!(&head.screenshots[..], [Screenshot::Available{id,bytes,..}] if id=="ios-shot-current" && bytes.len()==68)
        );
        assert_eq!(
            block_on(compare(&refs, &right, &left)).unwrap(),
            [head, base]
        );
        let mut stale = left.clone();
        stale.resource = stale.resource.replace("\"attempt\":0", "\"attempt\":1");
        assert!(matches!(
            block_on(compare(&refs, &stale, &right)),
            Err(EvidenceError::Step(StepError::NotFound))
        ));
        assert!(matches!(
            block_on(open(&other.references, &left)),
            Err(EvidenceError::Host(ReadError::OutsideScope))
        ));
        assert_eq!(std::fs::read(&path).unwrap(), before);
        drop(host);
        assert!(matches!(
            block_on(open(&refs, &left)),
            Err(EvidenceError::Host(ReadError::Revoked))
        ));
    }

    #[test]
    fn reads_both_legacy_reports_through_the_hosts_project_grant() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let project = Project {
            root: root.clone(),
            name: "同名项目".into(),
            extra_dirs: vec![],
        };
        let host = NativeFixture::new(ID, Some(project)).unwrap();
        let storage = host.storage.clone();
        let load = |filter| block_on(dashboard(&storage, filter, None, 1));
        assert!(matches!(
            load(Filter::All),
            Err(DashboardError::Host(ReadError::SnapshotMissing))
        ));
        let path = host.snapshot_path("runs.sqlite").unwrap();
        assert!(!path.exists());
        for (index, sample) in SAMPLES.iter().enumerate() {
            let db = Connection::open(&path).unwrap();
            db.execute_batch(DDL).unwrap();
            db.execute_batch(sample).unwrap();
            drop(db);
            assert!(matches!(
                load(Filter::All),
                Err(DashboardError::Snapshot(_))
            ));
            let db = Connection::open(&path).unwrap();
            db.execute("UPDATE project_info SET root=?1", [root.to_str().unwrap()])
                .unwrap();
            drop(db);
            let before = std::fs::read(&path).unwrap();
            let model = load(Filter::All).unwrap();
            assert_eq!(model.counts.all, 1);
            assert_eq!(model.counts.failed, 1 - index);
            let run = &model.runs[0];
            assert_eq!(run.state, ["failed", "passed"][index]);
            assert_eq!(
                run.platforms
                    .iter()
                    .find(|p| p.name == "ios")
                    .unwrap()
                    .failed,
                1 - index
            );
            assert_eq!(
                run.platforms
                    .iter()
                    .find(|p| p.name == "android")
                    .unwrap()
                    .passed,
                1
            );
            assert_eq!(load(Filter::Failed).unwrap().runs.len(), 1 - index);
            assert!(load(Filter::Running).unwrap().runs.is_empty());
            assert_eq!(std::fs::read(&path).unwrap(), before);
            std::fs::remove_file(&path).unwrap();
        }
        drop(host);
        assert!(matches!(
            load(Filter::All),
            Err(DashboardError::Host(ReadError::Revoked))
        ));
    }
}

#[cfg(test)]
mod sources {
    use dolina::NativeFixture;
    use dolina_plugin_sdk::project::{Project, ReadError, Revision};
    use smol::block_on;
    use std::{path::Path, process::Command};
    use testlab_plugin::{
        ID,
        source::{PinError, Selection, inventory, pin},
    };

    fn git(path: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .current_dir(path)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("HOME", path)
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap().trim().into()
    }

    #[test]
    fn pins_every_selected_repository_without_implicit_fallback() {
        let main = tempfile::tempdir().unwrap();
        let ios = tempfile::tempdir().unwrap();
        let android = tempfile::tempdir().unwrap();
        for (directory, label) in [(ios.path(), "ios"), (android.path(), "android")] {
            git(directory, &["init", "-q", "-b", "main"]);
            git(directory, &["commit", "-q", "--allow-empty", "-m", label]);
        }
        git(ios.path(), &["tag", "qa-source-v1"]);
        let old = git(ios.path(), &["rev-parse", "HEAD"]);
        git(
            ios.path(),
            &["commit", "-q", "--allow-empty", "-m", "current"],
        );
        let current = git(ios.path(), &["rev-parse", "HEAD"]);
        let android_head = git(android.path(), &["rev-parse", "HEAD"]);
        let host = NativeFixture::new(
            ID,
            Some(Project {
                name: "Demo".into(),
                root: main.path().to_owned(),
                extra_dirs: vec![ios.path().into(), android.path().into(), ios.path().into()],
            }),
        )
        .unwrap();
        let sources = block_on(inventory(&*host.projects, &*host.git)).unwrap();
        assert_eq!(sources.len(), 3);
        assert_eq!(sources[0].repository, Err(ReadError::NotRepository));
        let mut selection = [
            Selection {
                role: "ios",
                repository: sources[1].repository.as_ref().unwrap(),
                revision: Revision::Tag("qa-source-v1".into()),
            },
            Selection {
                role: "android",
                repository: sources[2].repository.as_ref().unwrap(),
                revision: Revision::Tag("qa-source-v1".into()),
            },
        ];
        assert_eq!(
            block_on(pin(&*host.git, &selection)),
            Err(PinError::Resolution {
                role: "android".into(),
                error: ReadError::RevisionNotFound
            })
        );
        selection[1].revision = Revision::Head;
        let resolved = block_on(pin(&*host.git, &selection)).unwrap();
        assert_eq!(resolved[0].resolved.commit, old);
        assert_eq!(resolved[1].resolved.commit, android_head);
        assert_eq!(git(ios.path(), &["rev-parse", "HEAD"]), current);
        let git_handle = host.git.clone();
        drop(host);
        assert!(matches!(
            block_on(pin(&*git_handle, &selection)),
            Err(PinError::Resolution {
                error: ReadError::Revoked,
                ..
            })
        ));
    }
}
