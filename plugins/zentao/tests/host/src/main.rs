//! Separate executable per composition so a process cannot carry a session
//! into the other implementation. Only an isolated local test server is used.
use dolina::TaskFixture;
use serde_json::{Value, json};
use std::{fs, path::PathBuf, process::Command};

const SOURCE: &str = "zentao";
fn main() -> Result<(), String> {
    // Windows and Linux relaunch the current executable to confine the Worker.
    if std::env::args_os().nth(1).is_some_and(|arg| arg == dolina_sandbox::FLAG) {
        let rules = std::env::args().nth(2).unwrap_or_default();
        std::process::exit(dolina_sandbox::run(&rules));
    }
    let mut args = std::env::args().skip(1);
    let mode = args.next().unwrap();
    let port = args.next().unwrap().parse::<u16>().unwrap();
    let base = format!("http://127.0.0.1:{port}");
    let control = |verb: &str, path: &str| {
        #[cfg(windows)]
        let curl = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join(r"System32\curl.exe");
        #[cfg(not(windows))]
        let curl = "/usr/bin/curl";
        let output = Command::new(curl)
            .args([
                "-q",
                "--max-time",
                "3",
                "--noproxy",
                "*",
                "-fsS",
                "-X",
                verb,
                &format!("{base}/{path}"),
            ])
            .output()
            .unwrap();
        assert!(output.status.success());
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let stats = || control("GET", "__count");
    let worker = mode == "legacy";
    let f = TaskFixture::open(if worker {
        &[]
    } else {
        &[dolina_zentao::ADAPTER]
    })?;
    let fixtures = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let legacy = fixtures.join("../legacy-worker");
    let package = if matches!(mode.as_str(), "read" | "legacy" | "restore") {
        legacy.clone()
    } else {
        fixtures.join("../../plugin")
    };
    if mode == "preview" {
        let before = stats();
        for (id, label) in [
            ("4790", "窄窗下导出按钮被遮挡"),
            ("4812", "导出 200 万行 CSV 超时"),
        ] {
            let title = format!("核对 Bug {id} 的标题并起草备注");
            let note = format!("已核对 Bug {id}，标题为「{label}」。");
            f.agent(
                SOURCE,
                "propose_writeback",
                json!({
                    "kind":"bug","id":id,"operation":"comment","note":note
                }),
            )?;
            f.stage_draft(
                SOURCE,
                &title,
                "已核对标题。请确认是否将以下备注提交到本机模拟站。",
            )?;
        }
        assert_eq!(before["submissions"], stats()["submissions"]);
        return Ok(());
    }
    let settings = json!({"url":base,"account":"qa"});
    let connect = || f.connect(SOURCE, settings.clone(), "qa-secret");
    if mode == "no-node" {
        f.install(&package, true, &[SOURCE, "pick"])?;
        assert_eq!(connect()?, 4);
        assert!(f.revision(SOURCE)?.1);
        assert_eq!(f.detail(SOURCE, "bug", "4812")?["loaded"], 1);
        assert_eq!(f.detail(SOURCE, "story", "58")?["task"]["kind"], "story");
        assert_eq!(f.detail(SOURCE, "task", "311")?["task"]["kind"], "task");
        let proposal = json!({"kind":"bug","id":"4812","operation":"comment","note":"隔离测试"});
        let before = stats()["submissions"].as_u64().unwrap();
        f.agent(SOURCE, "propose_writeback", proposal)?;
        assert_eq!(stats()["submissions"], before);
        assert_eq!(f.confirm(SOURCE)?, "Done");
        assert!(f.confirm(SOURCE).is_err());
        assert_eq!(stats()["submissions"], before + 1);
        println!("ZenTao native login, reads and confirmed write verified without Node");
        return Ok(());
    }
    if matches!(mode.as_str(), "stage" | "install" | "read" | "contract") {
        f.install(&package, true, &[SOURCE, "pick"])?;
        // Pair a second source with our own reviewed SDK in the isolated
        // profile. It has no network capability and no host-example dependency.
        let peer = PathBuf::from(std::env::var_os("DOLINA_DATA_DIR").unwrap()).join("peer");
        fs::create_dir(&peer).map_err(|e| e.to_string())?;
        for name in ["dolina-plugin.json", "main.mjs", "sdk.mjs"] {
            let source = if name == "sdk.mjs" {
                legacy.join(name)
            } else {
                fixtures.join("peer").join(name)
            };
            fs::copy(source, peer.join(name)).map_err(|e| e.to_string())?;
        }
        f.install(&peer, false, &["incidents", "pickIncident"])?;
        if mode == "install" {
            return Ok(());
        }
    }
    if matches!(mode.as_str(), "legacy" | "restore") {
        assert!(f.revision(SOURCE).is_err());
        let before = stats();
        assert!(f.connect(SOURCE, settings.clone(), "").is_err());
        assert_eq!(stats(), before);
    }
    assert_eq!(connect()?, 4);
    let (revision, native) = f.revision(SOURCE)?;
    assert_eq!(native, !worker);
    let desk = json!({"url":"http://127.0.0.1/","account":"qa","fields":{"team":"值班组"},"allow_write":true,"write_id":"42"});
    f.connect("incidents", desk, "mock-only")?;
    if mode == "stage" {
        return Ok(());
    }
    let read = || f.detail(SOURCE, "bug", "4812").unwrap();
    let old = stats();
    assert_eq!(read()["loaded"], 1);
    assert_eq!(f.detail(SOURCE, "story", "58")?["task"]["kind"], "story");
    assert_eq!(f.detail(SOURCE, "task", "311")?["task"]["kind"], "task");
    assert_eq!(
        f.detail("incidents", "incident", "42")?["task"]["fields"][0][1],
        "值班组"
    );
    assert!(f.detail(SOURCE, "bug", "701").is_err());
    assert_eq!(old, stats());
    if mode != "contract" {
        println!("{mode} verified, native={native}");
        return Ok(());
    }
    control("POST", "__expire");
    std::thread::scope(|s| {
        for _ in 0..6 {
            s.spawn(|| assert_eq!(read()["loaded"], 1));
        }
    });
    assert_eq!(stats()["logins"], old["logins"].as_u64().unwrap() + 1);
    assert!(f.connect(SOURCE, settings.clone(), "wrong").is_err());
    assert_eq!(f.revision(SOURCE)?.0, revision);
    let logins = stats()["logins"].clone();
    assert_eq!(read()["loaded"], 1);
    assert_eq!(stats()["logins"], logins);
    let lookup = f
        .agent(SOURCE, "find_task", json!({"id":"588"}))?
        .to_string();
    assert!(lookup.contains("已关闭的登录 Bug") && lookup.contains("其他执行的已关闭任务"));
    let issue = json!({"kind":"incident","id":"INC-42","operation":"handoff","note":"移交","fields":{"ownerId":"7"}});
    f.agent("incidents", "propose_writeback", issue)?;
    assert!(f.confirm(SOURCE).is_err());
    assert_eq!(f.confirm("incidents")?, "Done");
    let denied = json!({"kind":"task","id":"311","operation":"comment","note":"readonly"});
    assert!(f.agent(SOURCE, "propose_writeback", denied).is_err());
    assert!(f.confirm(SOURCE).is_err());
    let draft = json!({"kind":"bug","id":"4812","operation":"comment","note":"本机演练"});
    f.agent(SOURCE, "propose_writeback", draft.clone())?;
    assert_eq!(stats()["submissions"], 0);
    assert_eq!(f.confirm(SOURCE)?, "Done");
    assert!(f.confirm(SOURCE).is_err());
    assert_eq!(stats()["submissions"], 1);
    f.agent(SOURCE, "propose_writeback", draft)?;
    control("POST", "__lose-receipt");
    assert_eq!(f.confirm(SOURCE)?, "Unknown");
    assert!(f.confirm(SOURCE).is_err());
    assert_eq!(stats()["submissions"], 2);
    let other = json!({"kind":"bug","id":"4790","operation":"comment","note":"另一个编号"});
    f.agent(SOURCE, "propose_writeback", other)?;
    assert_eq!(stats()["submissions"], 2);
    assert_eq!(f.confirm(SOURCE)?, "Done");
    assert!(f.confirm(SOURCE).is_err());
    assert_eq!(stats()["submissions"], 3);
    assert_eq!(f.revision(SOURCE)?.0, revision);
    for (i, operation) in ["resolve", "activate"].into_iter().enumerate() {
        f.agent(
            SOURCE,
            "propose_writeback",
            json!({
                "kind":"bug","id":"4812","operation":operation,"note":operation
            }),
        )?;
        assert_eq!(stats()["submissions"], 3 + i);
        assert_eq!(f.confirm(SOURCE)?, "Done");
        assert!(f.confirm(SOURCE).is_err());
        assert_eq!(stats()["submissions"], 4 + i);
    }
    let frozen = stats();
    f.enable("example.zentao", SOURCE, false)?;
    assert!(f.revision(SOURCE).is_err());
    f.enable("example.zentao", SOURCE, true)?;
    assert!(f.revision(SOURCE).is_err());
    assert_eq!(stats(), frozen);
    connect()?;
    assert_ne!(f.revision(SOURCE)?.0, revision);
    f.disconnect(SOURCE)?;
    assert!(f.revision(SOURCE).is_err());
    assert_eq!(stats()["submissions"], 5);
    println!(
        "single refresh, native/Worker coexistence, one-shot confirmation, loss of receipt, revocation and disconnect passed"
    );
    Ok(())
}
