//! Offline compatibility checks. The legacy SQL snapshots are replayed in memory.
//! The UI uses the same service boundary as an installed plugin, without starting
//! a simulator, launching a Node process or touching a user's project.
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use dolina_gpui::surface::{Conversation, Tools};
use rusqlite::Connection;
use std::sync::Mutex;
use uuid::Uuid;

const DDL: &str = include_str!("../../testlab-storage/tests/fixtures/runs.sql");
const PROJECTS: [&str; 2] = [
    include_str!("../../testlab-storage/tests/fixtures/project-0.sql"),
    include_str!("../../testlab-storage/tests/fixtures/project-1.sql"),
];
const REPORTS: [&str; 2] = [
    include_str!("../../testlab-storage/tests/fixtures/report-0.json"),
    include_str!("../../testlab-storage/tests/fixtures/report-1.json"),
];
const REQUESTS: &str = include_str!("../../testlab-storage/tests/fixtures/requests.json");
const PACKAGE: &str = include_str!("../../../packages/plugin/dolina-plugin.json");

#[test]
fn report_breakpoint_is_stable_when_a_step_replaces_the_tree() {
    // The workspace rail occupies 56 px. At 900 px, removing the scrollbar
    // would turn a 754 px compact report into a 764 px wide report.
    for (window, inner) in [(900., 754.), (906., 760.), (907., 761.), (1441., 1100.)] {
        for overflow in [true, false, true] {
            let gutter = page_gutter(true, overflow);
            assert_eq!(page_inner_width(window - 56., gutter, 40.), inner);
        }
    }
    assert_eq!(page_gutter(false, false), 0.);
    assert_eq!(page_gutter(false, true), 10.);
}

fn service_declaration(raw: &Value) -> Value {
    let contributes = &raw["contributes"];
    json!({
        "server": SURFACE.server,
        "tools": contributes["tools"][SURFACE.server],
        "ui": contributes["ui"],
        "jobs": contributes["jobs"],
    })
}

#[test]
fn ordinary_service_preserves_the_legacy_page_review_and_actions() {
    let raw: Value = serde_json::from_str(PACKAGE).unwrap();
    assert_eq!(raw["api"], "^1.6");
    assert!(raw["contributes"].get("testReports").is_none());
    let service = Arc::new(Replay::default()).service();
    let ordinary = &service.provider.declaration;
    let legacy: Value = serde_json::from_str(include_str!("test-reports.json")).unwrap();
    for declaration in [ordinary, &legacy] {
        assert!((SURFACE.accepts)(declaration));
        let mut installed = service.clone();
        installed.provider.declaration = declaration.clone();
        let target = Target::new(installed);
        assert_eq!(serde_json::to_value(&target.source).unwrap(), legacy);
        assert_eq!(declaration::mapping(declaration), &legacy);
        assert_eq!(target.source.title, SURFACE.title);
        assert_eq!(target.source.server, SURFACE.server);
    }
    let review = SURFACE.review.unwrap();
    let old = review(&legacy).unwrap();
    let new = review(ordinary).unwrap();
    assert_eq!(new.summary, old.summary);
    assert_eq!(new.details, old.details);
    assert_eq!(SURFACE.progress, Some(("run_start", "run_status")));
    let buttons = [
        "start", "devices", "cancel", "retry", "control", "purge", "bind", "forget",
    ]
    .map(|key| legacy[key].as_str().unwrap());
    assert_eq!(buttons, SURFACE.user_actions);
    for (method, spec) in ordinary["tools"].as_object().unwrap() {
        assert_eq!(
            spec["userAction"] == true,
            buttons.contains(&method.as_str())
        );
    }
}

#[test]
fn missing_or_misdeclared_operations_cannot_mount_or_show_a_trusted_review() {
    let raw: Value = serde_json::from_str(PACKAGE).unwrap();
    let ordinary = service_declaration(&raw);
    let reject = |value: Value| {
        assert!(!(SURFACE.accepts)(&value));
        assert!(SURFACE.review.unwrap()(&value).is_none());
    };
    for field in [
        "list", "report", "artifact", "purge", "explore", "trace", "control", "export", "cancel",
        "retry", "start", "devices", "runs", "status", "inspect", "bind", "projects", "forget",
    ] {
        let method = declaration::mapping(&ordinary)[field].as_str().unwrap();
        let mut missing = ordinary.clone();
        missing["tools"]
            .as_object_mut()
            .unwrap()
            .remove(method)
            .unwrap();
        reject(missing);
        let mut wrong = ordinary.clone();
        wrong["tools"][method]["category"] = "external".into();
        reject(wrong);
    }
    for (method, spec) in ordinary["tools"].as_object().unwrap() {
        for flag in ["uiOnly", "userAction", "notifyChanges"] {
            if spec[flag] == true {
                let mut missing = ordinary.clone();
                missing["tools"][method]
                    .as_object_mut()
                    .unwrap()
                    .remove(flag);
                reject(missing);
            }
        }
    }
    for (pointer, replacement) in [
        ("/server", json!("other")),
        (
            "/tools/device_manage/destructiveWhen/action",
            json!("start"),
        ),
        ("/tools/run_start/uiOnly", json!(true)),
        (
            "/tools/run_report/destructiveWhen",
            json!({"action":"delete"}),
        ),
        ("/tools/project_list/userAction", json!(true)),
        ("/jobs", json!([])),
        ("/jobs", json!([ordinary["jobs"][0], ordinary["jobs"][0]])),
        ("/jobs/0/provider/kind", json!("worker")),
        ("/jobs/0/provider/execute", json!("run_retry")),
        ("/jobs/0/provider/server", json!("other")),
        ("/jobs/0/schedule", json!(false)),
        ("/jobs/0/version", json!(2)),
        ("/jobs/0/input/required", json!(["projects"])),
        (
            "/jobs/0/input/properties/projects/items/type",
            json!("integer"),
        ),
    ] {
        let mut invalid = ordinary.clone();
        let key = pointer.rsplit_once('/').unwrap();
        invalid.pointer_mut(key.0).unwrap()[key.1] = replacement;
        reject(invalid);
    }
}

fn database(index: usize) -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(DDL).unwrap();
    db.execute_batch(PROJECTS[index]).unwrap();
    db
}

#[test]
fn legacy_references_resolve_per_project_and_keep_purged_evidence() {
    let requests: Vec<Value> = serde_json::from_str(REQUESTS).unwrap();
    assert_eq!(requests[0]["request"], requests[1]["request"]);
    assert_eq!(
        requests[0]["conversation"]["title"],
        requests[1]["conversation"]["title"]
    );
    for (index, sample) in requests.iter().enumerate() {
        let db = database(index);
        let link: ReportLink = serde_json::from_value(sample["link"].clone()).unwrap();
        let report: Report = serde_json::from_str(REPORTS[index]).unwrap();
        let (run, origin, root): (String,String,String) = db.query_row(
            "SELECT id, conversation, (SELECT root FROM project_info) FROM runs JOIN run_origins ON id=run WHERE request=?",
            [sample["request"]["requestId"].as_str().unwrap()], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).unwrap();
        assert_eq!(link.project, Path::new(&root));
        assert_eq!(run, link.run);
        assert_eq!(origin, sample["conversation"]["id"]);
        assert_eq!(origin, report.source_conversation.unwrap().to_string());
        let (platform, case, step) = report.locate_step(&link).unwrap();
        assert_eq!(platform, "ios");
        let attempt = &report.cases[case].attempts[link.attempt];
        if index == 0 {
            assert_eq!(attempt.initial_step(), Some(step));
        }
        let assertion = &attempt.steps[step];
        assert_eq!(assertion.evidence[0].data["actual"], [900, 1000][index]);
        let images = artifacts::step_images(attempt, assertion);
        assert_eq!(images.len(), 1);
        let bytes: Option<Vec<u8>> = db
            .query_row(
                "SELECT bytes FROM artifacts WHERE id=? AND run=?",
                [&images[0].id, &link.run],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(images[0].purged, bytes.is_none());
        assert_eq!(images[0].purged, index == 0);
        let payload = match bytes {
            None => json!({"purged":true}),
            Some(bytes) => json!({"body":STANDARD.encode(bytes),"contentType":"image/png"}),
        };
        let file = artifacts::image_attachment(payload, images[0].name.clone()).unwrap();
        assert_eq!(matches!(file, Some(File::Image(..))), index == 1);
        let other = serde_json::from_value(requests[1 - index]["link"].clone()).unwrap();
        assert!(report.locate_step(&other).is_none());
    }
}

#[derive(Default)]
struct Replay {
    reports: Vec<Value>,
    screenshots: HashMap<(String, String), Value>,
    devices: Mutex<Vec<Value>>,
    trace: Mutex<Value>,
    progress: Mutex<Option<Value>>,
    calls: Mutex<Vec<(String, Value)>>,
}

impl Replay {
    fn service(self: &Arc<Self>) -> Service {
        let raw: Value = serde_json::from_str(PACKAGE).unwrap();
        Service {
            provider: Provider {
                plugin: raw["id"].as_str().unwrap().to_owned(),
                name: raw["name"].as_str().unwrap().to_owned(),
                icon: Lucide::FileText,
                snapshot: "/fixture/package".into(),
                project: "/fixture/project-0".into(),
                server: SURFACE.server.into(),
                declaration: service_declaration(&raw),
                backend: self.clone(),
            },
            navigate: |_, _, _, _| panic!("unexpected navigation"),
        }
    }
    fn target(self: &Arc<Self>) -> Target {
        Target::new(self.service())
    }
}

impl Tools for Replay {
    fn active(&self) -> bool {
        true
    }
    fn read(&self, tool: &str, args: &Value) -> Result<Value, String> {
        self.calls.lock().unwrap().push((tool.into(), args.clone()));
        let list = || {
            self.reports
                .iter()
                .map(|report| report["run"].clone())
                .collect::<Vec<_>>()
        };
        match tool {
            "workspace_snapshot" => {
                Ok(json!({"runs":list(),"devices":*self.devices.lock().unwrap()}))
            }
            "project_list" => Ok(json!({"projects":[]})),
            "explore_status" => Ok(self.trace.lock().unwrap().clone()),
            "explore_export" => {
                Ok(json!({"fileName":"fixture.spec.ts","code":"test('fixture', () => {})"}))
            }
            "run_list" => Ok(json!(list())),
            "run_report" => self
                .reports
                .iter()
                .find(|r| r["run"]["runId"] == args["runId"])
                .cloned()
                .ok_or_else(|| "unexpected run".to_owned()),
            "artifact_get" => self
                .screenshots
                .get(&(
                    args["runId"].as_str().unwrap().to_owned(),
                    args["id"].as_str().unwrap().to_owned(),
                ))
                .cloned()
                .ok_or_else(|| "wrong report or screenshot".to_owned()),
            _ => Err(format!("unexpected read: {tool}")),
        }
    }
    fn call(&self, tool: &str, args: Value) -> Result<Value, String> {
        if tool == "run_cancel" {
            assert_eq!(args["runId"], self.reports[0]["run"]["runId"]);
            self.calls.lock().unwrap().push((tool.into(), args));
            return Ok(json!({"structuredContent":{"state":"cancelling"}}));
        }
        if tool == "explore_control" {
            let mut trace = self.trace.lock().unwrap();
            assert_eq!(trace["sessionId"], args["sessionId"]);
            match args["action"].as_str() {
                Some("extend") => trace["expires"] = json!(now_ms() + 600_000),
                Some("end") => {
                    trace["state"] = json!("ended");
                    trace["ended"] = json!(now_ms());
                }
                _ => panic!("unexpected exploration control"),
            }
            self.calls.lock().unwrap().push((tool.into(), args));
            return Ok(json!({"structuredContent":{"ok":true}}));
        }
        if tool == "source_bind" {
            self.calls.lock().unwrap().push((tool.into(), args));
            return Ok(json!({"structuredContent":{"card":{
              "title":"源码目录", "status":{"tone":"done", "text":"已选择"},
              "rows":[{"label":"Android", "text":"`app-b`"}]
            }}}));
        }
        if tool != "device_manage" || args["action"] != "register" {
            panic!("unexpected write: {tool}")
        }
        self.calls.lock().unwrap().push((tool.into(), args.clone()));
        self.devices.lock().unwrap().push(json!({
            "platform":args["platform"],"id":args["id"],"name":"Fixture","state":"idle"
        }));
        Ok(json!({"structuredContent":{"ok":true}}))
    }
    fn revision(&self, _: bool) -> u64 {
        0
    }
    fn progress(&self, _: &str, _: &str, _: &str) -> Result<Option<Value>, String> {
        Ok(self.progress.lock().unwrap().clone())
    }
    fn conversation(&self, id: Uuid) -> Option<Conversation> {
        let requests: Vec<Value> = serde_json::from_str(REQUESTS).unwrap();
        requests
            .into_iter()
            .find(|request| request["conversation"]["id"] == id.to_string())
            .map(|request| Conversation {
                title: request["conversation"]["title"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
                agent: None,
            })
    }
}

#[test]
fn empty_workspace_loads_without_starting_a_run() {
    let backend = Arc::new(Replay::default());
    let target = backend.target();
    let Loaded::Runs(list) = target.read(None).unwrap() else {
        panic!()
    };
    assert!(list.runs.is_empty());
    assert_eq!(
        *backend.calls.lock().unwrap(),
        vec![("workspace_snapshot".to_owned(), json!({}))]
    );
}

#[test]
fn failed_report_falls_back_from_progress_to_read_only_evidence() {
    let backend = Arc::new(Replay {
        reports: vec![serde_json::from_str(REPORTS[0]).unwrap()],
        ..Replay::default()
    });
    let target = backend.target();
    let Loaded::Runs(list) = target.read(None).unwrap() else {
        panic!()
    };
    let run = &list.runs[0];
    assert_eq!(run.state, "failed");
    let Loaded::Report(report) = target.live(&run.run_id).unwrap() else {
        panic!()
    };
    assert_eq!(report.summary.failed, 1);
    assert_eq!(report.source_title.as_deref(), Some("同名对话"));
    assert!(
        report
            .cases
            .iter()
            .flat_map(|c| &c.attempts)
            .flat_map(|a| &a.steps)
            .any(|s| s.error.is_some()
                && s.evidence
                    .iter()
                    .any(|e| e.data["expected"] == 1000 && e.data["actual"] == 900))
    );
    assert_eq!(
        *backend.calls.lock().unwrap(),
        vec![
            ("workspace_snapshot".to_owned(), json!({})),
            ("run_report".to_owned(), json!({"runId":run.run_id})),
        ]
    );
}

#[test]
fn registered_simulator_is_read_by_a_new_dashboard_session() {
    let backend = Arc::new(Replay::default());
    let target = backend.target();
    target
        .call(
            target.source.devices.as_deref().unwrap(),
            json!({"action":"register","platform":"ios","id":"sim-1"}),
        )
        .unwrap();
    drop(target);
    let Loaded::Runs(list) = backend.target().fetch(None, true).unwrap() else {
        panic!()
    };
    assert!(
        list.devices
            .iter()
            .any(|d| d.id == "sim-1" && d.state == "idle" && d.os.as_deref() == Some("iOS"))
    );
    assert_eq!(
        backend.calls.lock().unwrap().last().unwrap().1,
        json!({"refresh":true})
    );
}

/// Two distinct, passing runs. Both platforms use a parent screenshot and a
/// nested assertion. The replay rejects cross-run reads, even for the same case.
fn paired_runs() -> Arc<Replay> {
    let image: Vec<u8> = database(1)
        .query_row("SELECT bytes FROM artifacts WHERE id='ios-shot'", [], |r| {
            r.get(0)
        })
        .unwrap();
    let mut backend = Replay::default();
    let amounts = json!(["¥50.00", "¥10.00", "¥40.00"]);
    for index in [1, 0] {
        let mut report: Value = serde_json::from_str(REPORTS[1]).unwrap();
        let id = format!("a3469973-5abc-4d85-8c84-436c51f73c6{index}");
        report["run"]["runId"] = json!(id);
        report["run"]["source"] = json!({"app":"fixture","revision":format!("v{index}"),"commit":format!("f123456{index}")});
        for item in report["cases"].as_array_mut().unwrap() {
            let platform = item["project"].as_str().unwrap().to_owned();
            let attempt = &mut item["attempts"][0];
            let shot_id = format!("{platform}-{index}");
            let shot = &mut attempt["steps"][0]["artifacts"][0];
            shot["id"] = json!(shot_id);
            shot["name"] = json!(format!("{platform}.png"));
            backend.screenshots.insert(
                (id.clone(), shot_id),
                json!({"contentType":"image/png","body":STANDARD.encode(&image)}),
            );
            let check = json!({"expected":amounts,"actual":amounts,"label":"金额核对"});
            attempt["steps"][1]["evidence"][0]["data"] = check.clone();
            attempt["checks"][0] = check;
        }
        backend.reports.push(report);
    }
    Arc::new(backend)
}

#[test]
fn dual_platform_reports_open_the_matching_images() {
    let target = paired_runs().target();
    let Loaded::Runs(overview) = target.read(None).unwrap() else {
        panic!()
    };
    let reports = overview
        .runs
        .iter()
        .map(|r| {
            let Loaded::Report(report) = target.read(Some(&r.run_id)).unwrap() else {
                panic!()
            };
            assert_eq!(report.run.run_id, r.run_id);
            assert_eq!(report.summary.failed, 0);
            report
        })
        .collect::<Vec<_>>();
    assert_eq!(reports.len(), 2);
    assert_ne!(
        reports[0].run.source.as_ref().unwrap().commit,
        reports[1].run.source.as_ref().unwrap().commit
    );
    let mut ids = HashSet::new();
    for (i, report) in reports.iter().enumerate() {
        for platform in ["ios", "android"] {
            let c = report.cases.iter().find(|c| c.project == platform).unwrap();
            let peer = reports[1 - i]
                .cases
                .iter()
                .find(|c| c.project == platform)
                .unwrap();
            let step = comparison::time_target(c, Some(peer)).unwrap();
            let shot = artifacts::step_images(c.attempts.last().unwrap(), step)[0];
            assert!(ids.insert(&shot.id) && !shot.purged && shot.name.contains(platform));
            assert!(step.evidence.iter().any(|e| e.kind == "check"
                && e.data["actual"] == e.data["expected"]
                && e.data["actual"] == json!(["¥50.00", "¥10.00", "¥40.00"])));
            let payload = target
                .read_tool(
                    target.source.artifact.as_deref().unwrap(),
                    &json!({"runId":report.run.run_id,"id":shot.id}),
                )
                .unwrap();
            assert!(matches!(
                artifacts::image_attachment(payload, shot.name.clone()).unwrap(),
                Some(File::Image(..))
            ));
        }
    }
}

#[cfg(feature = "ui-test")]
mod visual {
    use super::*;
    use gpui_kit::{Entity, TestAppContext, VisualTestContext, test::TestWindowExt as _};
    use dolina_gpui::{
        menu::{Menu, MenuLine},
        sdk::{self, project::*, references, storage},
    };

    // No filesystem or Git access is granted by this mock host.
    struct NoFiles;
    impl Projects for NoFiles {
        fn current(&self) -> Option<&Project> {
            None
        }
        fn roots(&self) -> Read<Vec<ProjectRoot>> {
            Box::pin(async { Ok(vec![]) })
        }
    }
    impl Git for NoFiles {
        fn inspect(&self, _: &RootId) -> Read<Repository> {
            Box::pin(async { Err(ReadError::NoProject) })
        }
        fn resolve(&self, _: &RootId, _: Revision) -> Read<ResolvedRevision> {
            Box::pin(async { Err(ReadError::NoProject) })
        }
    }
    impl storage::SnapshotSource for NoFiles {
        fn visit(&self, _: &str, _: storage::SnapshotReader) -> Read<()> {
            Box::pin(async { Err(ReadError::NoProject) })
        }
    }
    impl references::Source for NoFiles {
        fn identity(&self) -> Read<references::Identity> {
            Box::pin(async { Err(ReadError::NoProject) })
        }
    }

    struct MenuProbe {
        menu: Menu,
        opened: usize,
    }
    fn host(probe: &Entity<MenuProbe>, scope: &sdk::Scope, cx: &App) -> Host {
        let stub = Arc::new(NoFiles);
        Host {
            lifetime: scope.lifetime(),
            menu: probe.read(cx).menu.clone(),
            project: None,
            projects: stub.clone(),
            git: stub.clone(),
            storage: storage::Storage::new(stub.clone()),
            references: references::References::new(stub),
            palette: || dolina_gpui::Palette {
                text: color(theme::TEXT),
                muted: color(theme::MUTED),
                line: color(theme::LINE),
                surface: color(theme::MAIN),
                hover: color(theme::HOVER),
                accent_text: color(theme::ACCENT_TEXT),
            },
        }
    }
    fn page<'a>(view: &Entity<Dashboard>, cx: &'a App) -> &'a Page {
        view.read(cx)
            .plugin_surface
            .open
            .as_ref()
            .unwrap()
            .reports
            .as_ref()
            .unwrap()
    }
    fn ready(
        window: &mut VisualTestContext,
        view: &Entity<Dashboard>,
        is_ready: impl Fn(&Page) -> bool,
    ) {
        for _ in 0..40 {
            window.executor().advance_clock(Duration::from_millis(25));
            window.run_until_parked();
            if window.update(|_, cx| {
                let p = page(view, cx);
                assert!(p.error.is_none(), "{:?}", p.error);
                assert!(p.comparison_error.is_none(), "{:?}", p.comparison_error);
                is_ready(p)
            }) {
                return;
            }
        }
        panic!("report view did not settle");
    }

    #[gpui_kit::test]
    fn dual_platform_report_window(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let width = Rc::new(Cell::new(1440.));
        let mut replay = paired_runs();
        let fixture = Arc::get_mut(&mut replay).unwrap();
        for ((_, id), data) in &mut fixture.screenshots {
            let (w, h) = if id.starts_with("ios-") {
                (201, 437)
            } else {
                (180, 400)
            };
            let mut png = std::io::Cursor::new(Vec::new());
            image::RgbImage::new(w, h)
                .write_to(&mut png, image::ImageFormat::Png)
                .unwrap();
            data["body"] = STANDARD.encode(png.into_inner()).into();
        }
        let extra = json!({"stepId":"after","title":"另外一步","semantic":"business",
            "artifacts":[{"id":"extra-shot","name":"after.png","contentType":"image/png","bytes":68,"purged":false}]});
        for report in &mut fixture.reports {
            let run = report["run"]["runId"].as_str().unwrap().to_owned();
            let body = fixture
                .screenshots
                .iter()
                .find(|((id, _), _)| id == &run)
                .unwrap()
                .1
                .clone();
            fixture.screenshots.insert((run, "extra-shot".into()), body);
            for case in report["cases"].as_array_mut().unwrap() {
                case["attempts"][0]["steps"][0]["evidence"] = json!([{"kind":"http","data":{
                    "method":"POST","path":"/fixture","durationMs":64,"traceId":"fixture","status":200,
                    "request":{"count":1},"response":{"accepted":true}
                }}]);
                case["attempts"][0]["steps"]
                    .as_array_mut()
                    .unwrap()
                    .push(extra.clone());
            }
        }
        let (probe, handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            let probe = cx.new(|cx| MenuProbe {
                opened: 0,
                menu: Menu::new(
                    cx,
                    scope.lifetime(),
                    |state: &mut MenuProbe, lines, _, outline, place, _, _| {
                        assert_eq!(outline, Some("tl-add-device".into()));
                        assert!(matches!(place, MenuPlace::Dropdown(_)));
                        let labels = lines
                            .iter()
                            .filter_map(|line| match line {
                                MenuLine::Item(item) => Some(item.label.as_ref()),
                                _ => None,
                            })
                            .collect::<Vec<_>>();
                        assert_eq!(
                            labels,
                            ["新建 iOS 模拟器", "新建 Android 模拟器", "登记真机…"]
                        );
                        let Some(MenuLine::Item(register)) = lines.last() else {
                            panic!("expected the device registration action");
                        };
                        assert_eq!(
                            register.note.as_deref(),
                            Some("iOS 需要开发签名，Android 需要 USB 调试")
                        );
                        state.opened += 1;
                    },
                ),
            });
            let (handle, view) = gpui_kit::open_window(Default::default(), cx, |w, cx| {
                let mut service = replay.service();
                cx.set_global(Opened::default());
                service.navigate = |provider, nav, _, cx| {
                    let Navigation::Draft { source, files, .. } = nav else {
                        panic!("expected a local draft");
                    };
                    assert!(source.is_some());
                    let [File::Image(image, name), File::Reference { resource, text }] =
                        files.as_slice()
                    else {
                        panic!("missing screenshot and reference");
                    };
                    assert_eq!(name, "after.png");
                    assert!(!image.bytes.is_empty());
                    let payload: Value = serde_json::from_str(text).unwrap();
                    assert_eq!(payload["screenshots"][0]["id"], "extra-shot");
                    cx.global_mut::<Opened>()
                        .0
                        .push((provider.project.clone(), resource.clone()));
                };
                let m = Mount {
                    host: host(&probe, &scope, cx),
                    focus: cx.focus_handle(),
                    width: width.clone(),
                    route: json!({}),
                    projects: vec![(service.provider.project.clone(), "Fixture".into())],
                    service,
                };
                (SURFACE.mount)(m, w, cx)
                    .downcast::<Dashboard>()
                    .ok()
                    .unwrap()
            })
            .unwrap();
            (probe, handle, view)
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        for (pass, size) in [1440., 780., 680.].into_iter().enumerate() {
            width.set(size);
            window.simulate_resize(gpui_kit::size(px(size), px(950.)));
            ready(&mut window, &view, |p| p.loaded && p.report.is_none());
            window.executor().advance_clock(Duration::from_millis(450));
            window.run_until_parked();
            for tab in [1, 2, 0] {
                window.update(|w, cx| {
                    w.render_frame(cx);
                    w.click(format!("tl-tab-{tab}"), cx);
                    assert_eq!(page(&view, cx).tab, tab);
                    if tab == 2 {
                        w.render_frame(cx);
                        w.click("tl-add-device", cx);
                    }
                });
                window.run_until_parked();
                if tab == 2 {
                    window.update(|_, cx| assert_eq!(probe.read(cx).opened, pass + 1));
                }
            }
            for filter in [1, 2, 0] {
                window.update(|w, cx| {
                    w.render_frame(cx);
                    w.click(format!("tl-filter-{filter}"), cx);
                    assert_eq!(page(&view, cx).filter, filter);
                });
                window.run_until_parked();
            }
            window.update(|w, cx| {
                w.render_frame(cx);
                let id = page(&view, cx).overview.runs[0].run_id.clone();
                w.click(format!("tl-run-{id}"), cx);
            });
            ready(&mut window, &view, |p| p.report.is_some());
            window.update(|w, cx| {
                w.render_frame(cx);
                w.click("tl-step-0-0", cx);
                w.render_frame(cx);
                w.click("tl-ev-2", cx);
                w.render_frame(cx);
                w.click("tl-http-page-0", cx);
                w.render_frame(cx);
                let request = w.find("tl-http-page-0-request").bounds();
                let response = w.find("tl-http-page-0-response").bounds();
                if size <= 840. {
                    assert!(
                        request.bottom() <= response.top(),
                        "{size} {request:?} → {response:?}"
                    );
                } else {
                    assert!(
                        request.right() <= response.left(),
                        "{size} {request:?} → {response:?}"
                    );
                }
                w.click("tl-http-page-0", cx);
                w.render_frame(cx);
                assert!(w.try_find("tl-http-page-0-request").is_none());
                w.click("tl-ev-1", cx);
            });
            ready(&mut window, &view, |p| p.artifact.image_loaded());
            window.update(|w, cx| {
                w.render_frame(cx);
                w.click("tl-shot-zoom", cx);
                w.render_frame(cx);
                assert!(w.find("tl-zoom-image").visible());
                w.press("enter", cx);
                assert!(w.find("tl-zoom-image").visible());
                assert_eq!(cx.global::<Opened>().0.len(), pass);
                w.press("right", cx);
            });
            ready(&mut window, &view, |p| {
                p.artifact.image_loaded() && p.artifact.current_id() == "extra-shot"
            });
            window.update(|w, cx| {
                w.render_frame(cx);
                w.press("left", cx);
            });
            ready(&mut window, &view, |p| {
                p.artifact.image_loaded() && p.artifact.current_id() != "extra-shot"
            });
            window.update(|w, cx| {
                w.render_frame(cx);
                w.press("escape", cx);
            });
            window.executor().advance_clock(Duration::from_millis(400));
            window.run_until_parked();
            window.update(|w, cx| {
                w.render_frame(cx);
                assert!(page(&view, cx).artifact.preview_focused(w));
                w.click("tl-shot-zoom", cx);
                w.press("right", cx);
            });
            ready(&mut window, &view, |p| {
                p.artifact.image_loaded() && p.artifact.current_id() == "extra-shot"
            });
            window.update(|w, cx| {
                w.render_frame(cx);
                w.click("tl-zoom-ask", cx);
                let drafts = &cx.global::<Opened>().0;
                assert_eq!(drafts.len(), pass + 1);
                assert_eq!(drafts[pass].1["step"], "after");
                assert_eq!(
                    drafts[pass].1["run"],
                    page(&view, cx).requested.as_deref().unwrap()
                );
            });
            window.executor().advance_clock(Duration::from_millis(400));
            window.run_until_parked();
            window.update(|w, cx| {
                w.render_frame(cx);
                w.click("tl-compare", cx);
            });
            ready(&mut window, &view, |p| p.baseline.is_some());
            let links = window.update(|w, cx| {
                w.render_frame(cx);
                w.click("tl-unchanged-count", cx);
                w.render_frame(cx);
                let p = page(&view, cx);
                assert!(p.unchanged_expanded);
                let mut links = vec![];
                for report in [p.baseline.as_ref().unwrap(), p.report.as_ref().unwrap()] {
                    for c in &report.cases {
                        links.push((
                            comparison::time_id(&report.run.run_id, &c.id),
                            report.run.run_id.clone(),
                            c.project.clone(),
                        ));
                    }
                }
                links
            });
            assert_eq!(links.len(), 4);
            for (link, id, platform) in links {
                let shot = window.update(|w, cx| {
                    w.render_frame(cx);
                    w.click(link, cx);
                    let p = page(&view, cx);
                    let report = p.report.as_ref().unwrap();
                    assert_eq!(report.run.run_id, id);
                    assert_eq!(p.evidence_tab, 1);
                    assert_eq!(report.cases[p.case].project, platform);
                    artifacts::visible(p)[0].id.clone()
                });
                ready(&mut window, &view, |p| {
                    p.artifact.image_loaded()
                        && replay.calls.lock().unwrap().iter().any(|(tool, arg)| {
                            tool == "artifact_get" && arg["id"] == shot && arg["runId"] == id
                        })
                });
                window.update(|w, cx| {
                    w.render_frame(cx);
                    w.click("tl-recorded-shot", cx);
                    w.render_frame(cx);
                    let bounds = w.find("tl-zoom-image").bounds();
                    assert!(
                        bounds.size.width <= px(380.1)
                            && bounds.bottom() <= w.viewport_size().height
                    );
                    let ratio = f32::from(bounds.size.width) / f32::from(bounds.size.height);
                    let expected = if platform == "ios" {
                        201. / 437.
                    } else {
                        180. / 400.
                    };
                    assert!(
                        (ratio - expected).abs() < 0.002,
                        "{platform} image was resized: {bounds:?}"
                    );
                    assert_eq!(artifacts::visible(page(&view, cx)).len(), 1);
                    w.click("tl-zoom-close", cx);
                });
                window.executor().advance_clock(Duration::from_millis(400));
                window.run_until_parked();
                window.update(|w, cx| {
                    w.render_frame(cx);
                    assert!(page(&view, cx).artifact.preview_focused(w));
                    w.click("tl-back", cx);
                    assert!(page(&view, cx).unchanged_expanded);
                });
                window.run_until_parked();
            }
            window.update(|w, cx| {
                w.render_frame(cx);
                w.click("tl-back-report", cx);
                w.render_frame(cx);
                w.click("tl-back", cx);
            });
        }
    }

    struct Cards {
        service: Service,
        run: String,
    }
    #[derive(Default)]
    struct Opened(Vec<(PathBuf, Value)>);
    impl gpui_kit::Global for Opened {}
    impl Render for Cards {
        fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let render = SURFACE.card.unwrap();
            let report = json!({"structuredContent":{"runId":self.run}}).to_string();
            let inspect = json!({"card":{
                "title":"源码目录","status":{"tone":"pending","text":"选择工程"},
                "dirs":[
                    {"name":"app-a","role":"Android","detail":"main",
                     "action":{"kind":"call","label":"用于 Android","tool":"run_start"}},
                    {"name":"app-b","role":"Android","detail":"release",
                     "action":{"kind":"call","label":"用于 Android","tool":"source_bind",
                     "arguments":{"platform":"android","directory":"/fixture/project-0/app-b"}}}
                ]
            }})
            .to_string();
            // A status update belongs to an existing card, never a new card.
            assert!(
                render(
                    self.service.clone(),
                    "status".into(),
                    "run_status",
                    &report,
                    w,
                    cx
                )
                .is_none()
            );
            v_flex()
                .w_full()
                .gap(px(8.))
                .child(SURFACE.indicator.unwrap()(
                    self.service.clone(),
                    false,
                    w,
                    cx,
                ))
                .child(
                    render(
                        self.service.clone(),
                        "start".into(),
                        "run_start",
                        &report,
                        w,
                        cx,
                    )
                    .unwrap(),
                )
                .child(
                    render(
                        self.service.clone(),
                        "inspect".into(),
                        "project_inspect",
                        &inspect,
                        w,
                        cx,
                    )
                    .unwrap(),
                )
        }
    }

    #[gpui_kit::test]
    fn cards_and_status_share_the_run_and_only_send_declared_project_actions(
        cx: &mut TestAppContext,
    ) {
        let replay = Arc::new(Replay {
            reports: vec![serde_json::from_str(REPORTS[0]).unwrap()],
            ..Default::default()
        });
        let mut service = replay.service();
        service.navigate = |_, nav, _, cx| {
            let Navigation::Page { project, route } = nav else {
                panic!("expected report route")
            };
            cx.global_mut::<Opened>().0.push((project, route));
        };
        let run = replay.reports[0]["run"]["runId"]
            .as_str()
            .unwrap()
            .to_owned();
        let status_id = format!("plugin-run-status-{}", service.provider.plugin);
        let project = service.provider.project.clone();
        let (handle, _) = cx.update(|cx| {
            gpui_kit::init(cx);
            cx.set_global(Opened::default());
            gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| Cards {
                    service,
                    run: run.clone(),
                })
            })
            .unwrap()
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        for width in [820., 460.] {
            window.simulate_resize(gpui_kit::size(px(width), px(950.)));
            window.run_until_parked();
            window.update(|w, cx| {
                w.render_frame(cx);
                w.simulate_next_frame(cx);
                w.render_frame(cx);
                w.click("tl-card-open", cx);
                w.click(status_id.clone(), cx);
                assert_eq!(
                    std::mem::take(&mut cx.global_mut::<Opened>().0),
                    vec![(project.clone(), json!({"run":run})); 2]
                );
                // The first candidate simulates an unrelated tool being injected into a row.
                // It must not launch a run or cause any backend write.
                w.click(("tl-pj-pick", 0usize), cx);
            });
            window.run_until_parked();
        }
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click(("tl-pj-pick", 1usize), cx);
        });
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find(("tl-pj-pick", 1usize)).is_none());
        });
        let writes: Vec<_> = replay
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(tool, _)| !matches!(tool.as_str(), "run_report" | "run_list"))
            .cloned()
            .collect();
        assert_eq!(
            writes,
            vec![(
                "source_bind".to_owned(),
                json!({"platform":"android","directory":"/fixture/project-0/app-b"})
            )]
        );
    }
    #[gpui_kit::test]
    fn cancelling_a_run_rejects_stale_progress_until_the_terminal_report(cx: &mut TestAppContext) {
        let mut terminal: Value = serde_json::from_str(REPORTS[0]).unwrap();
        terminal["run"]["state"] = json!("cancelled");
        let run = terminal["run"]["runId"].as_str().unwrap().to_owned();
        let mut live = terminal.clone();
        live["run"]["state"] = json!("running");
        live["run"]["endedAt"] = Value::Null;
        live["cases"][0]["result"] = Value::Null;
        let replay = Arc::new(Replay {
            reports: vec![terminal],
            progress: Mutex::new(Some(live)),
            ..Default::default()
        });
        let service = replay.service();
        let (handle, _) = cx.update(|cx| {
            gpui_kit::init(cx);
            gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| Cards { service, run })
            })
            .unwrap()
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(820.), px(950.)));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-card-change", cx);
        });
        window.run_until_parked();
        for (width, delay) in [(820., 0), (460., 1100), (460., 1100)] {
            window.simulate_resize(gpui_kit::size(px(width), px(950.)));
            window
                .executor()
                .advance_clock(Duration::from_millis(delay));
            window.run_until_parked();
            window.update(|w, cx| {
                w.render_frame(cx);
                assert!(w.try_find("tl-card-change").is_none());
                assert!(w.find("tl-card-cancelling").visible());
            });
        }
        *replay.progress.lock().unwrap() = None;
        window.executor().advance_clock(Duration::from_secs(3));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find("tl-card-cancelling").is_none());
            assert!(w.find("tl-card-open").visible());
            assert!(w.find("tl-card-change").visible());
        });
        let calls = replay.calls.lock().unwrap();
        assert_eq!(
            calls
                .iter()
                .filter(|(tool, _)| tool == "run_cancel")
                .count(),
            1
        );
        assert_eq!(
            calls
                .iter()
                .filter(|(tool, _)| tool == "run_report")
                .count(),
            1
        );
    }

    struct Explore(Service);
    impl Render for Explore {
        fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let receipt = r#"{"sessionId":"c55c7e53-29d7-40ca-bdc2-a9a467facb21"}"#;
            v_flex().w_full().child(
                SURFACE.card.unwrap()(
                    self.0.clone(),
                    "explore".into(),
                    "explore_start",
                    receipt,
                    w,
                    cx,
                )
                .unwrap(),
            )
        }
    }

    #[gpui_kit::test]
    fn exploration_keeps_image_proportions_through_resize_and_stops_after_release(
        cx: &mut TestAppContext,
    ) {
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
            .encode_image(&image::RgbImage::new(40, 18))
            .unwrap();
        let replay = Arc::new(Replay {
            trace: Mutex::new(json!({
                "sessionId":"c55c7e53-29d7-40ca-bdc2-a9a467facb21",
                "deviceName":"Fixture","app":"example","state":"active",
                "started":now_ms(),"expires":now_ms()+45_000,
                "image":STANDARD.encode(&jpeg),"observation":{"count":5,"duration":200},
                "actions":[{"action":"tap","label":"Continue","duration":45,"outcome":"done","point":[0.25,0.5]}]
            })),
            ..Default::default()
        });
        let (handle, _) = cx.update(|cx| {
            gpui_kit::init(cx);
            gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| Explore(replay.service()))
            })
            .unwrap()
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        for width in [830., 440., 320.] {
            window.simulate_resize(gpui_kit::size(px(width), px(900.)));
            window.run_until_parked();
            window.update(|w, cx| {
                w.render_frame(cx);
                w.simulate_next_frame(cx);
            });
            window.executor().advance_clock(Duration::from_millis(400));
            window.run_until_parked();
            window.update(|w, cx| {
                w.render_frame(cx);
                w.simulate_next_frame(cx);
                w.render_frame(cx);
                let screen = w.find("tl-explore-screen").bounds();
                let content = w.find("tl-explore-content").bounds();
                if width <= 620. {
                    assert!(screen.bottom() <= content.top());
                } else {
                    assert!(screen.right() <= content.left());
                }
                let size = screen.size;
                let ratio = f32::from(size.width) / f32::from(size.height);
                assert!((ratio - 40. / 18.).abs() < 0.025, "{width}: {size:?}");
                assert!(size.width < px(width));
                let button = w.find("tl-lease-extend");
                assert!(button.visible(), "{width}: {button:?}");
            });
        }
        window.update(|w, cx| w.click("tl-lease-extend", cx));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find("tl-lease-extend").is_none());
            w.click("tl-explore-action", cx);
        });
        window.run_until_parked();
        assert_eq!(replay.trace.lock().unwrap()["state"], "ended");
        let calls = replay.calls.lock().unwrap().clone();
        assert_eq!(calls.last().unwrap().0, "explore_export");
        window.executor().advance_clock(Duration::from_secs(5));
        window.run_until_parked();
        assert_eq!(
            *replay.calls.lock().unwrap(),
            calls,
            "ended traces must stop polling"
        );
    }
}

#[test]
fn routine_status_uses_only_its_matching_run_card() {
    use dolina_gpui::surface::{CallState::*, CardDisplay::*, ToolCall};
    let provider = Arc::new(Replay::default()).service().provider;
    let policy = SURFACE.card_policy.unwrap();
    let id = "0fa3b9ba-1b8c-4781-b360-ccc4e5fa66f7";
    let args = json!({"runId":id});
    let receipt = json!({"structuredContent":{"runId":id}}).to_string();
    let start = ToolCall {
        method: "run_start",
        state: Done,
        args: &Value::Null,
        output: &receipt,
    };
    let poll = ToolCall {
        method: "run_status",
        args: &args,
        output: r#"{"state":"failed","events":[]}"#,
        state: Done,
    };
    let display = |call| policy(&provider, call, &mut [start].into_iter());
    assert_eq!(display(start), Replace);
    assert_eq!(
        display(ToolCall {
            method: "run_retry",
            ..start
        }),
        Replace
    );
    for method in ["project_inspect", "explore_start"] {
        assert_eq!(display(ToolCall { method, ..start }), Append);
    }
    assert_eq!(
        display(ToolCall {
            method: "run_report",
            ..start
        }),
        Default
    );
    assert_eq!(display(poll), Covered);
    assert_eq!(policy(&provider, poll, &mut std::iter::empty()), Default);
    for state in [Pending, Running] {
        assert_eq!(
            display(ToolCall {
                state,
                output: "",
                ..poll
            }),
            Covered
        );
    }
    assert_eq!(
        display(ToolCall {
            state: Failed,
            ..poll
        }),
        Default
    );
    let other = json!({"runId":"different"});
    assert_eq!(
        display(ToolCall {
            args: &other,
            ..poll
        }),
        Default
    );
    let failed = json!({"isError":true,"runId":id}).to_string();
    assert_eq!(
        policy(
            &provider,
            poll,
            &mut [ToolCall {
                output: &failed,
                ..start
            }]
            .into_iter()
        ),
        Default
    );
    let text = json!({"content":[{"type":"text","text":poll.output}]}).to_string();
    let structured = json!({"structuredContent":{"state":"passed","runId":id}}).to_string();
    for output in [&text, &structured] {
        assert_eq!(display(ToolCall { output, ..poll }), Covered);
    }
    for output in [
        "RUN_NOT_FOUND",
        r#"{"isError":true,"state":"running"}"#,
        r#"{"state":"running","runId":"other"}"#,
    ] {
        assert_eq!(display(ToolCall { output, ..poll }), Default);
    }
}

#[test]
fn an_empty_report_never_displays_a_zero_denominator() {
    assert_eq!(ring_caption(0, 0), ("0".into(), "未执行"));
    assert_eq!(ring_caption(0, 1), ("0/1".into(), "通过"));
    assert_eq!(ring_caption(1, 1), ("1/1".into(), "通过"));
}

#[test]
fn a_direct_report_shows_platforms_before_the_dashboard_has_seen_it() {
    let mut report: Report = serde_json::from_str(REPORTS[0]).unwrap();
    assert!(report.run.platforms.is_empty());
    report.fill_platforms();
    report.fill_platforms();
    assert_eq!(report.run.platforms.len(), 2);
    for lane in &report.run.platforms {
        assert_eq!(lane.total, 1);
        assert_eq!(lane.results.len(), 1);
        assert_eq!(lane.failed, usize::from(lane.name == "ios"));
        assert_eq!(lane.passed, usize::from(lane.name == "android"));
    }
}

#[test]
fn hooks_do_not_steal_the_first_visible_assertion_when_a_live_run_finishes() {
    let mut raw: Value = serde_json::from_str(REPORTS[0]).unwrap();
    let steps = &mut raw["cases"][0]["attempts"][0]["steps"];
    let evidence = steps[0].clone();
    *steps = json!([{"title":"Before Hooks","category":"hook","stepId":"hook"}]);
    let mut page = Page::default();
    page.follow_attempt(&serde_json::from_value(raw.clone()).unwrap());
    assert_eq!(page.step, None);
    raw["cases"][0]["attempts"][0]["steps"]
        .as_array_mut()
        .unwrap()
        .push(evidence);
    let report = serde_json::from_value(raw).unwrap();
    page.follow_attempt(&report);
    assert_eq!(page.step, Some(1));
    page.picked = true;
    page.step = Some(0);
    page.follow_attempt(&report);
    assert_eq!(page.step, Some(0));
}
