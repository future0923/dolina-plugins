//! Run explicitly with local Node and installed @playwright/test dependencies.
use dolina::NativeFixture;
use dolina_plugin_sdk::project::Project;
use smol::block_on;
use std::{path::Path, process::Command};
use testlab_plugin::{
    Filter, ID, dashboard,
    evidence::{Screenshot, compare, reference},
};

#[test]
#[ignore = "requires local Node 24+ and the legacy Playwright dependencies"]
fn offline_playwright_retry_survives_native_replay() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().canonicalize().unwrap();
    let host = NativeFixture::new(
        ID,
        Some(Project {
            root: root.clone(),
            name: "隔离回放".into(),
            extra_dirs: vec![],
        }),
    )
    .unwrap();
    let path = host.snapshot_path("runs.sqlite").unwrap();
    let run = Command::new("node")
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("playwright.mjs"))
        .arg(&root)
        .arg(&path)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("HOME", &root)
        .env("TMPDIR", &root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .current_dir(&root)
        .output()
        .unwrap();
    assert!(
        run.status.success(),
        "{}",
        String::from_utf8_lossy(&run.stderr)
    );
    let attempts: [serde_json::Value; 2] = serde_json::from_slice(&run.stdout).unwrap();
    let before = std::fs::read(&path).unwrap();
    let model = block_on(dashboard(&host.storage, Filter::All, None, 10)).unwrap();
    assert_eq!(model.counts.all, 1);
    assert_eq!(model.runs[0].flaky.len(), 1);
    let [left, right] = attempts.each_ref().map(|item| {
        let key = serde_json::from_value(item["key"].clone()).unwrap();
        block_on(reference(&host.references, &key, "金额核对".into())).unwrap()
    });
    let results = block_on(compare(&host.references, &left, &right)).unwrap();
    for (i, side) in results.iter().enumerate() {
        assert_eq!(side.checks[0]["actual"], [900, 1000][i]);
        assert_eq!(side.error.is_some(), i == 0);
        assert!(
            matches!(&side.screenshots[..],[Screenshot::Available{id,bytes,..}]
            if attempts[i]["image"]==*id && bytes.len()==68)
        );
    }
    assert_eq!(std::fs::read(&path).unwrap(), before);
}
