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
    let buttons: Vec<&str> = [
        "start",
        "devices",
        "networkConfigure",
        "unregisterPhone",
        "deleteSimulator",
        "clearExperience",
        "deleteDiagnosis",
        "cancel",
        "retry",
        "control",
        "purge",
        "storageManage",
        "bind",
        "forget",
    ]
    .map(|key| legacy[key].as_str().unwrap())
    .into_iter()
    .chain(["team_bind", "experience_state"])
    .collect();
    assert_eq!(buttons.as_slice(), SURFACE.user_actions);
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
        "list",
        "report",
        "artifact",
        "purge",
        "storageStatus",
        "storageManage",
        "explore",
        "trace",
        "control",
        "export",
        "cancel",
        "retry",
        "start",
        "devices",
        "networkConfigure",
        "networkStatus",
        "unregisterPhone",
        "deleteSimulator",
        "clearExperience",
        "deleteDiagnosis",
        "runs",
        "status",
        "inspect",
        "bind",
        "projects",
        "forget",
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
fn a_run_error_does_not_blame_the_first_successful_step() {
    let mut attempt: Attempt = serde_json::from_value(json!({
        "steps":[{"title":"first"},{"title":"second"}],
        "checks":[],"observations":[],"error":"environment unavailable"
    }))
    .unwrap();
    assert_eq!(attempt.initial_step(), Some(0));
    assert_eq!(attempt.failed_step(), None);
    attempt.steps[1].error = Some("timeout".into());
    assert_eq!(attempt.failed_step(), Some(1));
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
    split: bool,
    catalog: Option<Value>,
    catalog_issue: Option<String>,
    team_cases: Option<Value>,
    team_status: Option<Value>,
    status_after_error: Option<Value>,
    outages: Mutex<usize>,
    reports: Vec<Value>,
    archived: Mutex<bool>,
    experience: Mutex<Option<Value>>,
    screenshots: HashMap<(String, String), Value>,
    devices: Mutex<Vec<Value>>,
    fleet_partial: Mutex<Option<Value>>,
    locked: Mutex<bool>,
    candidates: Vec<Value>,
    trace: Mutex<Value>,
    progress: Mutex<Option<Value>>,
    preflight: bool,
    proxy: Mutex<Option<Value>>,
    calls: Mutex<Vec<(String, Value)>>,
}

impl Replay {
    fn storage(&self) -> Value {
        let calls = self.calls.lock().unwrap();
        let last = |op: &str| {
            calls
                .iter()
                .rev()
                .find(|(k, a)| k == "storage_manage" && a["action"] == op)
        };
        let days = last("save")
            .map(|(_, a)| a["days"].clone())
            .unwrap_or(json!({"debug":8,"regression":90,"files":14}));
        let keep = last("pin").is_some_and(|(_, a)| a["keep"] == true);
        let items = if last("clean").is_some() {
            json!([])
        } else {
            json!([{"id":"demo","name":"test order","type":"debug","age":9,"keep":keep,"busy":false,
                "expired":!keep,"purge":!keep,"files":12000,"details":1200,"release":if keep {0} else {13200}}])
        };
        json!({"days":days,"token":"batch","items":items})
    }
    fn active_status() -> Value {
        json!({"step":"active","project":"project-0","actor":"me","admin":true,"version":6,
            "team":{"connection":"c","label":"Demo QA","host":"db.demo.local","port":3306,"database":"dolina_testlab","usedBy":["project-0"]},
            "teams":[{"connection":"c","label":"Demo QA","host":"db.demo.local","port":3306,"database":"dolina_testlab","usedBy":["project-0"]}],
            "head":{"version":7,"actor":"李四","at":"2026-01-01T10:20:00Z","what":["Published"]},
            "changes":[{"path":"tests/b.spec.ts","kind":"modified","add":3,"del":1}],"unpublished":1})
    }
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
    fn read_once(
        &self,
        tool: &str,
        args: &Value,
    ) -> Result<Value, dolina_gpui::read_recovery::ReadFailure> {
        let mut remaining = self.outages.lock().unwrap();
        if tool == "workspace_snapshot" && *remaining > 0 {
            *remaining -= 1;
            self.calls.lock().unwrap().push((tool.into(), args.clone()));
            return Err(dolina_gpui::read_recovery::ReadFailure::Database);
        }
        drop(remaining);
        self.read(tool, args).map_err(Into::into)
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
            "team_status" if self.status_after_error.is_some() => {
                Ok(self.status_after_error.clone().unwrap())
            }
            "team_status" => Ok(self.team_status.clone().unwrap_or(json!({"step":"local","project":"project-0","teams":[]}))),
            "workspace_snapshot" if self.status_after_error.is_some() && args.get("section").is_some() => {
                Err("read failed".into())
            }
            "workspace_snapshot" if self.split => match args["section"].as_str() {
                Some("open" | "overview") => Ok(json!({"split":true,"fleetScope":"test","runs":list(),"catalog":self.catalog,"catalogIssue":self.catalog_issue,
                    "mysql":self.team_cases.is_some()})),
                Some("cases") => Ok(json!({"teamCases":self.team_cases})),
                Some("launchOptions") if args["catalogKey"] == "hotplug" => {
                    let pending = args["platform"] != "android" || args["refresh"] == true;
                    let targets = if pending {
                        vec![]
                    } else {
                        self.devices.lock().unwrap().clone()
                    };
                    Ok(json!({"split":true,"environment":"device","checking":pending,"targets":targets}))
                }
                Some("launchOptions") if args["catalogKey"]=="two" => Ok(json!({"environment":"local","targets":[]})),
                Some("launchOptions") => Ok(json!({"environment":"device","testData":true,"checking":args["refresh"]==false,"targets":[
                    {"platform":"android","device":"off","name":"Offline","unavailable":"离线"},
                    {"platform":"android","device":"pixel","name":"Pixel","appId":"com.example.android","appName":"DemoShop"},
                    {"platform":"ios","device":"phone","name":"iPhone","appId":"com.example.ios","appName":"DemoShop","selected":true}
                ]})),
                Some("experience") => Ok(json!({
                    "experience":self.experience.lock().unwrap().clone().unwrap_or(json!({}))
                })),
                Some("deviceStatus") if !self.candidates.is_empty() => Ok(json!({
                    "devices":*self.devices.lock().unwrap(),"candidates":self.candidates
                })),
                Some("devices") => Ok(self.fleet_partial.lock().unwrap().clone()
                    .unwrap_or(json!({"pending":true}))),
                Some("deviceStatus") => Ok(json!({"pending":true})),
                _ => panic!("unexpected snapshot arguments: {args}"),
            },
            "workspace_snapshot" => Ok(
                json!({"runs":list(),"catalog":self.catalog,"catalogIssue":self.catalog_issue,"mysql":self.team_cases.is_some(),
                    "teamCases":self.team_cases,"devices":*self.devices.lock().unwrap(),"candidates":self.candidates,"experience":self.experience.lock().unwrap().clone().unwrap_or(json!({}))}),
            ),
            "storage_status" => Ok(self.storage()),
            "network_status" => Ok(self.proxy.lock().unwrap().clone().unwrap_or_else(||
                json!({"state":"off","settings":{"bind":"127.0.0.1","peer":"127.0.0.1","domains":"api.demo.test"}})
            )),
            "project_list" => Ok(json!({"projects":[]})),
            "explore_status" => Ok(self.trace.lock().unwrap().clone()),
            "explore_export" => {
                Ok(json!({"fileName":"fixture.spec.ts","code":"test('fixture', () => {})"}))
            }
            "run_list" => {
                let mut runs = list();
                if let Some(purpose) = args["purpose"].as_str() {
                    runs.retain(|run| run["purpose"].as_str().unwrap_or("regression") == purpose);
                }
                Ok(json!(runs))
            }
            "run_report" if args["historyOnly"]==true => Ok(json!({"history":list(),"retention":7})),
            "run_report" => self
                .reports
                .iter()
                .find(|r| r["run"]["runId"] == args["runId"])
                .cloned()
                .map(|mut r| {
                    if *self.archived.lock().unwrap() {
                        r["run"]["archived"] = json!(true);
                        r["cases"] = json!([]);
                    }
                    for (name, args) in self.calls.lock().unwrap().iter() {
                        if name == "diagnosis_delete" && r["run"]["runId"] == args["runId"] {
                            r["diagnoses"]
                                .as_array_mut()
                                .unwrap()
                                .retain(|d| d["id"] != args["id"]);
                        }
                    }
                    r
                })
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
        if tool == "run_start" {
            if self.preflight && args["skipCapture"] != true {
                self.calls.lock().unwrap().push((tool.into(), args));
                return Ok(json!({"structuredContent":{"networkCheck":{
                    "title":"iPhone","device":{"id":"source","platform":"ios"},
                    "state":{"state":"waiting","fingerprint":"ab".repeat(32),"settings":{"bind":"127.0.0.1","peer":"127.0.0.1","domains":"api.demo.test"}}
                }}}));
            }
            self.calls.lock().unwrap().push((tool.into(), args));
            let run = self
                .reports
                .iter()
                .find(|r| r["run"]["purpose"] == "regression")
                .ok_or("unexpected run request")?;
            return Ok(json!({"structuredContent":{"runId":run["run"]["runId"]}}));
        }
        if tool == "storage_manage" {
            self.calls.lock().unwrap().push((tool.into(), args));
            return Ok(json!({"structuredContent":self.storage()}));
        }
        if tool == "team_bind" {
            self.calls.lock().unwrap().push((tool.into(), args.clone()));
            let members = json!({"members":[{"name":"me","admin":true},{"name":"zhang","admin":false,"firstLogin":"2026-01-02T03:04:05Z"},{"name":"li","admin":false}]});
            let data = match args["op"].as_str() {
                Some("members" | "createUser" | "resetPassword" | "removeUser") => members,
                Some("check") => {
                    json!({"connection":"c","label":"Demo QA","projects":[{"id":"project-0","version":6},{"id":"mall","version":2}]})
                }
                Some("login" | "update" | "publish") => Self::active_status(),
                Some("local") => json!({"step":"local","project":"project-0","teams":[]}),
                op => panic!("unexpected team operation {op:?}"),
            };
            return Ok(json!({"structuredContent":data}));
        }
        if tool == "network_configure" {
            assert!(
                self.devices
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|d| { d["id"] == args["id"] && d["platform"] == args["platform"] }),
                "network configuration must target a registered device"
            );
            let state = if args["action"] == "start" {
                assert_eq!(args["domains"], "api.demo.test");
                "waiting"
            } else {
                "off"
            };
            self.calls.lock().unwrap().push((tool.into(), args.clone()));
            return Ok(
                json!({"content":[{"type":"text","text":json!({"state":state,"settings":args,"fingerprint":"ab".repeat(32)}).to_string()}]}),
            );
        }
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
        if tool == "diagnosis_delete" {
            self.calls.lock().unwrap().push((tool.into(), args));
            return Ok(json!({"structuredContent":{"deleted":true}}));
        }
        if tool == "experience_state" {
            self.calls.lock().unwrap().push((tool.into(), args.clone()));
            let mut data = self.experience.lock().unwrap();
            let row = data.as_mut().unwrap()["rows"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|row| row["id"] == args["id"])
                .ok_or("unknown lesson")?;
            let row = row.as_object_mut().unwrap();
            match args["state"].as_str() {
                Some("ready") => drop(row.remove("reason")),
                Some("recheck") => drop(row.insert("reason".into(), json!("manual"))),
                Some("finding") => drop(row.insert("reason".into(), json!("finding"))),
                _ => return Err("bad state".into()),
            }
            row.insert("manual".into(), json!(true));
            return Ok(json!({"structuredContent":{"state":args["state"],"manual":true}}));
        }
        if tool == "experience_clear" {
            self.calls.lock().unwrap().push((tool.into(), args.clone()));
            let mut data = self.experience.lock().unwrap();
            if let Some(id) = args.get("id") {
                data.as_mut().unwrap()["rows"]
                    .as_array_mut()
                    .unwrap()
                    .retain(|row| row["id"] != *id);
            } else {
                data.take();
            }
            return Ok(json!({"structuredContent":{"cleared":true}}));
        }
        if tool == "source_bind" {
            self.calls.lock().unwrap().push((tool.into(), args));
            return Ok(json!({"structuredContent":{"card":{
              "title":"源码目录", "status":{"tone":"done", "text":"已选择"},
              "rows":[{"label":"Android", "text":"`app-b`"}]
            }}}));
        }
        if tool == "device_unregister" {
            let kind = args["kind"].as_str().unwrap_or("device");
            self.devices.lock().unwrap().retain(|d| {
                d["kind"] != kind || d["id"] != args["id"] || d["platform"] != args["platform"]
            });
            self.calls.lock().unwrap().push((tool.into(), args.clone()));
            return Ok(json!({"structuredContent":args}));
        }
        if tool == "simulator_delete" || (tool == "device_manage" && args["action"] == "reset") {
            if tool == "simulator_delete" {
                self.devices
                    .lock()
                    .unwrap()
                    .retain(|d| d["id"] != args["id"]);
            }
            self.calls.lock().unwrap().push((tool.into(), args.clone()));
            return Ok(json!({"structuredContent":{"id":args["id"]}}));
        }
        if tool == "device_manage" && args["action"] == "create" {
            self.calls.lock().unwrap().push((tool.into(), args.clone()));
            if args["id"] == "broken" {
                return Err("镜像不可用".into());
            }
            let mut device = self.candidates[0].clone();
            device["id"] = json!("new");
            device["state"] = json!("booting");
            self.devices.lock().unwrap().push(device);
            return Ok(json!({"content":[{"type":"text","text":"{\"id\":\"new\"}"}]}));
        }
        if tool == "device_manage" && args["action"] == "preview" {
            assert!(args["id"] == "physical" || args["id"] == "new");
            self.calls.lock().unwrap().push((tool.into(), args));
            let mut jpg = std::io::Cursor::new(Vec::new());
            let rgb = if *self.locked.lock().unwrap() {
                [0; 3]
            } else {
                [40, 80, 120]
            };
            image::RgbImage::from_pixel(360, 780, image::Rgb(rgb))
                .write_to(&mut jpg, image::ImageFormat::Jpeg)
                .unwrap();
            return Ok(json!({"content":[{"type":"text","text":json!({
                "preview":STANDARD.encode(jpg.into_inner())
            }).to_string()}]}));
        }
        if tool != "device_manage" || args["action"] != "register" {
            panic!("unexpected write: {tool}")
        }
        self.calls.lock().unwrap().push((tool.into(), args.clone()));
        let mut device = self
            .candidates
            .iter()
            .find(|d| d["platform"] == args["platform"] && d["id"] == args["id"])
            .cloned()
            .unwrap_or_else(
                || json!({"platform":args["platform"],"id":args["id"],"name":"Fixture"}),
            );
        device["state"] = json!("idle");
        self.devices.lock().unwrap().push(device);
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
fn old_daemon_uses_a_full_snapshot_only_for_the_overview() {
    for step in ["local", "active"] {
        let backend = Arc::new(Replay {
            status_after_error: Some(json!({"step":step})),
            ..Default::default()
        });
        let target = backend.target();
        assert!(matches!(
            target.fetch(None, json!({"section":"open"})),
            Ok(Loaded::Runs(_))
        ));
        assert_eq!(
            backend.calls.lock().unwrap()[2],
            ("workspace_snapshot".into(), json!({}))
        );
        assert!(target.fetch(None, json!({"section":"devices"})).is_err());
    }
    for status in [
        json!({"step":"active","workspaceSections":true}),
        json!({"step":"login"}),
        json!({"step":"offline","error":"数据库不存在，请先创建专用库"}),
    ] {
        let backend = Arc::new(Replay {
            status_after_error: Some(status.clone()),
            ..Default::default()
        });
        let error = backend
            .target()
            .fetch(None, json!({"section":"open"}))
            .err()
            .unwrap();
        let expected = match status["step"].as_str() {
            Some("login") => "请先登录 Test Lab",
            Some("offline") => {
                "连不上团队数据库（数据库不存在，请先创建专用库）。可以从团队菜单重新登录，或改回只在本机。"
            }
            _ => "read failed",
        };
        assert_eq!(error, expected);
        assert_eq!(backend.calls.lock().unwrap().len(), 2);
    }
}

#[test]
fn debug_runs_stay_available_to_chat_and_direct_links_only() {
    let mut debug: Value = serde_json::from_str(REPORTS[0]).unwrap();
    debug["run"]["purpose"] = json!("debug");
    let run = debug["run"]["runId"].as_str().unwrap().to_owned();
    let replay = Arc::new(Replay {
        reports: vec![debug, serde_json::from_str(REPORTS[1]).unwrap()],
        ..Default::default()
    });
    let target = replay.target();
    assert_eq!(target.run_states(None).unwrap().len(), 2);
    assert_eq!(target.run_states(Some("regression")).unwrap().len(), 1);
    let Loaded::Runs(history) = target.read(None).unwrap() else {
        panic!()
    };
    assert_eq!(history.runs.len(), 1);
    assert_ne!(history.runs[0].run_id, run);
    let Loaded::Report(report) = target.read(Some(&run)).unwrap() else {
        panic!()
    };
    assert_eq!(report.run.run_id, run);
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
            (
                "run_report".to_owned(),
                json!({"runId":run.run_id,"card":true})
            ),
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
    let Loaded::Runs(list) = backend
        .target()
        .fetch(None, json!({"refresh":true}))
        .unwrap()
    else {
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
    use dolina_gpui::{
        menu::{Menu, MenuLine},
        sdk::{self, project::*, references, storage},
    };
    use gpui_kit::component::message_scroller::{MessageScroller, MessageScrollerState};
    use gpui_kit::{Entity, TestAppContext, VisualTestContext, test::TestWindowExt as _};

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

    thread_local! { static PICK: Cell<&'static str> = const { Cell::new("刷新截图") }; }
    fn pick_device_action(
        state: &mut MenuProbe,
        lines: Vec<dolina_gpui::menu::Line<MenuProbe>>,
        _: &'static str,
        _: Option<ElementId>,
        place: MenuPlace,
        w: &mut Window,
        cx: &mut Context<MenuProbe>,
    ) {
        assert!(matches!(place, MenuPlace::Pointer(_)));
        let items = lines
            .into_iter()
            .filter_map(|line| match line {
                MenuLine::Item(item) => Some(item),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert!(items.iter().any(|i| i.label == "网络采集…"));
        let label = PICK.replace("刷新截图");
        let item = items
            .iter()
            .find(|i| i.label == label)
            .expect("missing device action");
        assert!(item.enabled);
        if label == "从项目移除" {
            assert!(item.danger);
        }
        (item.run)(state, w, cx);
    }
    thread_local! { static MEMO_PICK: Cell<&'static str> = const { Cell::new("") }; }
    fn pick_memo_state(
        state: &mut MenuProbe,
        lines: Vec<dolina_gpui::menu::Line<MenuProbe>>,
        title: &'static str,
        outlined: Option<ElementId>,
        place: MenuPlace,
        w: &mut Window,
        cx: &mut Context<MenuProbe>,
    ) {
        assert_eq!(title, "经验状态");
        assert!(matches!(place, MenuPlace::DropdownEnd(_)));
        assert!(outlined.is_some());
        state.opened += 1;
        let items = lines
            .into_iter()
            .filter_map(|line| match line {
                MenuLine::Item(item) => Some(item),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(
            items.iter().map(|i| i.label.to_string()).collect::<Vec<_>>(),
            ["已验证", "待复核", "排查记录"]
        );
        assert_eq!(items.iter().filter(|i| i.icon == Lucide::Check.into()).count(), 1);
        let label = MEMO_PICK.replace("");
        if let Some(item) = items.iter().find(|i| i.label == label) {
            (item.run)(state, w, cx);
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
    fn reconnects_automatically_once_and_cancels_stale_retries(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            outages: Mutex::new(2),
            ..Default::default()
        });
        let (_probe, handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            let probe = cx.new(|cx| MenuProbe {
                opened: 0,
                menu: Menu::new(
                    cx,
                    scope.lifetime(),
                    |_: &mut MenuProbe, _, _, _, _, _, _| {},
                ),
            });
            let (handle, view) = gpui_kit::open_window(Default::default(), cx, |w, cx| {
                let mount = Mount {
                    host: host(&probe, &scope, cx),
                    focus: cx.focus_handle(),
                    width: Rc::new(Cell::new(680.)),
                    route: json!({}),
                    projects: vec![],
                    service: replay.service(),
                };
                (SURFACE.mount)(mount, w, cx)
                    .downcast::<Dashboard>()
                    .ok()
                    .unwrap()
            })
            .unwrap();
            (probe, handle, view)
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(680.), px(950.)));
        let reads = || {
            replay
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(name, _)| name == "workspace_snapshot")
                .count()
        };
        let statuses = || {
            replay
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(name, _)| name == "team_status")
                .count()
        };
        window.run_until_parked();
        // The header chip reads the team once on mount; retries never re-read it.
        let mounted = statuses();
        assert!(mounted <= 1);
        window.update(|w, cx| {
            w.render_frame(cx);
            assert_eq!(
                page(&view, cx).reconnecting[&None],
                "暂时无法连接团队数据库，正在自动重试。"
            );
            w.press("enter", cx);
        });
        window.run_until_parked();
        assert_eq!(reads(), 1);
        window.executor().advance_clock(Duration::from_secs(1));
        window.run_until_parked();
        assert_eq!(reads(), 2);
        window.executor().advance_clock(Duration::from_millis(1999));
        window.run_until_parked();
        assert_eq!(reads(), 2);
        window.executor().advance_clock(Duration::from_millis(1));
        ready(&mut window, &view, |p| {
            p.loaded && p.reconnecting.is_empty()
        });
        assert_eq!(reads(), 3);
        let interrupt = |window: &mut VisualTestContext| {
            *replay.outages.lock().unwrap() = 1;
            window.update(|w, cx| view.update(cx, |v, cx| v.load_test_reports(None, w, cx)));
            window.run_until_parked();
            window.update(|w, cx| {
                w.render_frame(cx);
                assert!(page(&view, cx).reconnecting.contains_key(&None));
            });
        };
        interrupt(&mut window);
        window.simulate_resize(gpui_kit::size(px(500.), px(760.)));
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-retry", cx);
        });
        ready(&mut window, &view, |p| {
            !p.loading && p.reconnecting.is_empty()
        });
        window.executor().advance_clock(Duration::from_secs(2));
        window.run_until_parked();
        assert_eq!(reads(), 5, "manual retry superseded the original timer");
        interrupt(&mut window);
        drop(scope);
        window.executor().advance_clock(Duration::from_secs(2));
        window.run_until_parked();
        assert_eq!(reads(), 6, "a closed page must not reconnect");
        assert_eq!(
            statuses(),
            mounted,
            "reconnecting must not re-read the team"
        );
    }

    #[gpui_kit::test]
    fn diagnosis_delete_requires_confirmation_and_keeps_the_report(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let mut r: Value = serde_json::from_str(REPORTS[0]).unwrap();
        let run = r["run"]["runId"].clone();
        r["diagnoses"] = json!([{"id":"one","at":"2026-01-01T00:00:00Z","verified":["first"],"inferred":[],"missing":[]},
                             {"id":"two","at":"2026-01-01T00:01:00Z","verified":["second"],"inferred":[],"missing":[]}]);
        let replay = Arc::new(Replay {
            reports: vec![r],
            ..Replay::default()
        });
        let (_probe, handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            let probe = cx.new(|cx| MenuProbe {
                opened: 0,
                menu: Menu::new(
                    cx,
                    scope.lifetime(),
                    |_: &mut MenuProbe, _, _, _, _, _, _| {},
                ),
            });
            let (handle, view) = gpui_kit::open_window(Default::default(), cx, |w, cx| {
                let mount = Mount {
                    host: host(&probe, &scope, cx),
                    focus: cx.focus_handle(),
                    width: Rc::new(Cell::new(680.)),
                    route: json!({"run":run}),
                    projects: vec![],
                    service: replay.service(),
                };
                (SURFACE.mount)(mount, w, cx)
                    .downcast::<Dashboard>()
                    .ok()
                    .unwrap()
            })
            .unwrap();
            (probe, handle, view)
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(680.), px(950.)));
        ready(&mut window, &view, |p| p.report.is_some());
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-diagnoses", cx);
            w.render_frame(cx);
            w.press("enter", cx);
            w.render_frame(cx);
            assert!(
                w.find("tl-diag-ask-two").bounds().top() < w.find("tl-diag-ask-one").bounds().top()
            );
            w.click("tl-diag-ask-one", cx);
            w.render_frame(cx);
            w.press("enter", cx);
            w.render_frame(cx);
            w.click("tl-diag-cancel", cx);
            w.render_frame(cx);
            assert!(
                !replay
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|(t, _)| t == "diagnosis_delete")
            );
        });
        for (id, count) in [("two", 1), ("one", 0)] {
            window.update(|w, cx| {
                w.render_frame(cx);
                w.click(format!("tl-diag-ask-{id}"), cx);
                w.render_frame(cx);
                w.click("tl-diag-delete", cx);
            });
            ready(&mut window, &view, |p| {
                p.report
                    .as_ref()
                    .is_some_and(|r| r.diagnoses.len() == count)
            });
            assert!(
                replay
                    .calls
                    .lock()
                    .unwrap()
                    .contains(&("diagnosis_delete".into(), json!({"runId":run,"id":id})))
            );
        }
        window.executor().advance_clock(Duration::from_millis(500));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find("tl-diagnoses").is_none());
            assert!(w.try_find("tl-diagnosis-panel").is_none());
        });
    }

    fn catalog_window(
        scope: &sdk::Scope,
        replay: &Arc<Replay>,
        cx: &mut TestAppContext,
    ) -> (
        Entity<MenuProbe>,
        gpui_kit::AnyWindowHandle,
        Entity<Dashboard>,
    ) {
        dashboard_window(scope, replay, json!({}), cx)
    }

    fn dashboard_window(
        scope: &sdk::Scope,
        replay: &Arc<Replay>,
        route: Value,
        cx: &mut TestAppContext,
    ) -> (
        Entity<MenuProbe>,
        gpui_kit::AnyWindowHandle,
        Entity<Dashboard>,
    ) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            let probe = cx.new(|cx| MenuProbe {
                opened: 0,
                menu: Menu::new(
                    cx,
                    scope.lifetime(),
                    |state: &mut MenuProbe, lines, title, outline, place, w, cx| {
                        if title == "设备操作" {
                            pick_device_action(state, lines, title, outline, place, w, cx);
                        } else if matches!(title, "添加设备" | "选择设备") && PICK.get() == "登记已有模拟器…" {
                            assert!(matches!(place, MenuPlace::Dropdown(_)));
                            let (label, note) = if title == "添加设备" {
                                ("登记已有模拟器…", "使用本机已有的模拟器")
                            } else {
                                assert_eq!(lines.len(), 1);
                                PICK.set("刷新截图");
                                ("Pixel 7", "Android 17")
                            };
                            let item = lines.into_iter().find_map(|line| match line {
                                MenuLine::Item(item) if item.label == label => Some(item),
                                _ => None,
                            }).expect("missing simulator registration");
                            assert_eq!(item.note.as_deref(), Some(note));
                            (item.run)(state, w, cx);
                        }
                    },
                ),
            });
            let (handle, view) = gpui_kit::open_window(Default::default(), cx, |w, cx| {
                let mount = Mount {
                    host: host(&probe, scope, cx),
                    focus: cx.focus_handle(),
                    width: Rc::new(Cell::new(1120.)),
                    route,
                    projects: vec![],
                    service: replay.service(),
                };
                (SURFACE.mount)(mount, w, cx)
                    .downcast::<Dashboard>()
                    .ok()
                    .unwrap()
            })
            .unwrap();
            (probe, handle, view)
        })
    }

    #[gpui_kit::test]
    fn live_report_shows_planned_checks_and_manual_step_before_any_assertion(
        cx: &mut TestAppContext,
    ) {
        let scope = sdk::Scope::default();
        let mut r: Value = serde_json::from_str(REPORTS[1]).unwrap();
        let route = json!({"run":r["run"]["runId"]});
        let project = r["cases"][0]["project"].as_str().unwrap().to_owned();
        r["run"]["state"] = json!("running");
        r["run"]["endedAt"] = Value::Null;
        r["cases"].as_array_mut().unwrap().truncate(1);
        r["cases"][0]["result"] = Value::Null;
        r["cases"][0]["stepPlanKind"] = json!("checks");
        r["cases"][0]["stepPlan"] = json!([
            {"title":"第一项","state":"pending"},{"title":"第二项","state":"pending"}]);
        r["cases"][0]["attempts"] = json!([{"checks":[],"observations":[],"steps":[
            {"stepId":"1","title":"核实应用启动页面","durationMs":1200},
            {"stepId":"2","title":"人工操作 · 请在设备上登录测试账号，验证后自动继续","atMs":now_ms()-16000}
        ]}]);
        let replay = Arc::new(Replay {
            reports: vec![r],
            ..Replay::default()
        });
        let (_probe, handle, view) = dashboard_window(&scope, &replay, route, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(900.)));
        ready(&mut window, &view, |p| p.report.is_some());
        window.update(|w, cx| {
            w.render_frame(cx);
            let p = page(&view, cx);
            assert_eq!(p.step, Some(1));
            let r = p.report.as_ref().unwrap();
            assert_eq!(r.cases[0].attempts[0].steps[1].label(), "等待登录测试账号");
            assert_eq!(r.planned_lanes()[&project].results, ["not_run", "not_run"]);
            w.find("tl-step-progress");
            w.find(format!("tl-pending-{project}-0"));
            w.find(format!("tl-pending-{project}-1"));
            w.click("tl-step-0-0", cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-step-progress").is_none());
            assert_eq!(page(&view, cx).step, Some(0));
        });
    }

    #[gpui_kit::test]
    fn direct_report_refresh_keeps_header_selection_and_nested_scroll(cx: &mut TestAppContext) {
        use gpui_kit::ScrollDelta;
        let scope = sdk::Scope::default();
        let mut r: Value = serde_json::from_str(REPORTS[1]).unwrap();
        let route = json!({"run":r["run"]["runId"]});
        r["run"]["state"] = json!("running");
        r["run"]["endedAt"] = Value::Null;
        r["cases"][0]["result"] = Value::Null;
        r["cases"][0]["attempts"][0]["steps"] = Value::Array((0..60).map(|i| {
            json!({"stepId":format!("step-{i}"), "semantic":"business", "title":format!("步骤 {i}")})
        }).collect());
        let replay = Arc::new(Replay {
            reports: vec![r],
            ..Replay::default()
        });
        let (_probe, handle, view) = dashboard_window(&scope, &replay, route, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(900.)));
        ready(&mut window, &view, |p| p.report.is_some());
        let snapshot = |w: &mut Window, cx: &mut App| {
            w.render_frame(cx);
            let p = page(&view, cx);
            (
                w.find("tl-service-status").bounds(),
                w.find("tl-step-0-4").bounds(),
                p.report_scroll.offset(),
                p.tree_scroll.offset(),
                p.step,
            )
        };
        let before = window.update(|w, cx| {
            w.render_frame(cx);
            assert!(!page(&view, cx).loaded);
            w.scroll(
                "tl-service-status",
                ScrollDelta::Pixels(point(px(0.), px(-45.))),
                cx,
            );
            let outer = page(&view, cx).report_scroll.offset();
            assert!(outer.y < px(0.));
            w.click("tl-step-0-4", cx);
            w.scroll(
                "tl-step-0-4",
                ScrollDelta::Pixels(point(px(0.), px(-70.))),
                cx,
            );
            let before = snapshot(w, cx);
            assert_eq!(before.2, outer);
            assert!(before.3.y < px(0.));
            assert_eq!(before.4, Some(4));
            view.update(cx, |v, cx| v.test_report_select(Select::Reload, w, cx));
            assert!(page(&view, cx).loading);
            assert_eq!(snapshot(w, cx), before);
            before
        });
        ready(&mut window, &view, |p| !p.loading);
        // Let the actual two-second background poll run after a manual reload.
        window.executor().advance_clock(Duration::from_secs(2));
        ready(&mut window, &view, |p| {
            !p.loading
                && replay
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|(tool, _)| tool == "run_report")
                    .count()
                    >= 3
        });
        window.update(|w, cx| {
            assert_eq!(snapshot(w, cx), before);
            w.scroll("tl-step-0-4", ScrollDelta::Lines(point(0., 100.)), cx);
            w.scroll("tl-step-0-4", ScrollDelta::Lines(point(0., 1.)), cx);
            assert_eq!(page(&view, cx).tree_scroll.offset().y, px(0.));
            assert_eq!(page(&view, cx).report_scroll.offset(), before.2);
            w.scroll("tl-step-0-4", ScrollDelta::Lines(point(0., -200.)), cx);
            w.scroll("tl-step-0-48", ScrollDelta::Lines(point(0., -1.)), cx);
            let p = page(&view, cx);
            assert_eq!(p.tree_scroll.offset().y, -p.tree_scroll.max_offset().y);
            assert_eq!(p.report_scroll.offset(), before.2);
        });
    }

    #[gpui_kit::test]
    fn short_tree_allows_the_report_to_scroll(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let mut r: Value = serde_json::from_str(REPORTS[1]).unwrap();
        let route = json!({"run":r["run"]["runId"]});
        r["errors"] = json!(vec!["报告提示"; 20]);
        let replay = Arc::new(Replay {
            reports: vec![r],
            ..Replay::default()
        });
        let (_probe, handle, view) = dashboard_window(&scope, &replay, route, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(900.)));
        ready(&mut window, &view, |p| p.report.is_some());
        window.update(|w, cx| {
            w.render_frame(cx);
            assert_eq!(page(&view, cx).tree_scroll.max_offset().y, px(0.));
            w.scroll(
                "tl-step-0-0",
                gpui_kit::ScrollDelta::Lines(point(0., -2.)),
                cx,
            );
            assert!(page(&view, cx).report_scroll.offset().y < px(0.));
        });
    }

    fn team_cases() -> Value {
        json!({"newer":["a"],"creators":{"a":"张三","b":"me"}})
    }
    fn team_status() -> Value {
        Replay::active_status()
    }

    #[gpui_kit::test]
    fn storage_dialog_protects_records_and_requires_explicit_cleanup(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            catalog: Some(json!([])),
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded);
        let click = |window: &mut VisualTestContext, id: &'static str| {
            window.update(|w, cx| {
                w.render_frame(cx);
                w.click(id, cx);
            });
            window.run_until_parked();
        };
        click(&mut window, "tl-tab-0");
        click(&mut window, "tl-storage");
        window.update(|w, cx| {
            w.render_frame(cx);
            w.find("tl-storage-panel");
            w.press("enter", cx);
        });
        click(&mut window, "ts-manage");
        click(&mut window, "ts-filter-3");
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find("ts-keep-demo").is_none());
        });
        click(&mut window, "ts-filter-1");
        click(&mut window, "ts-keep-demo");
        click(&mut window, "ts-filter-3");
        click(&mut window, "ts-keep-demo");
        click(&mut window, "ts-back");
        click(&mut window, "ts-defaults");
        click(&mut window, "ts-save");
        click(&mut window, "ts-preview");
        window.update(|w, cx| {
            w.render_frame(cx);
            w.press("enter", cx);
        });
        click(&mut window, "ts-cancel");
        window.simulate_resize(gpui_kit::size(px(520.), px(860.)));
        click(&mut window, "ts-preview");
        // Inspect the pending frame before the executor delivers the service reply.
        window.update(|w, cx| {
            w.render_frame(cx);
            let original = w.find("ts-confirm").bounds();
            w.click("ts-confirm", cx);
            w.render_frame(cx);
            let confirm = w.find("ts-confirm");
            assert_eq!(confirm.label(), Some("清理中"));
            assert_eq!(confirm.bounds(), original);
            assert_eq!(w.find("ts-cancel").disabled(), Some(true));
            w.click("ts-confirm", cx);
            w.press("enter", cx);
        });
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.find("ts-preview");
            assert!(w.try_find("ts-confirm").is_none());
        });
        click(&mut window, "ts-close");
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find("tl-storage-panel").is_none());
        });
        let calls = replay.calls.lock().unwrap();
        let changes: Vec<_> = calls
            .iter()
            .filter(|(k, _)| k == "storage_manage")
            .map(|(_, a)| a.clone())
            .collect();
        assert_eq!(
            changes,
            [
                json!({"action":"pin","runId":"demo","keep":true}),
                json!({"action":"pin","runId":"demo","keep":false}),
                json!({"action":"save","days":{"debug":7,"files":14,"regression":90}}),
                json!({"action":"clean","token":"batch"}),
            ]
        );
    }

    #[gpui_kit::test]
    fn team_dialogs_focus_fields_and_return_to_the_member_list(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            split: true,
            catalog: Some(json!([])),
            team_status: Some(team_status()),
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded && p.team.is_some());
        let ops = |replay: &Replay| -> Vec<String> {
            replay
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(t, _)| t == "team_bind")
                .map(|(_, a)| a["op"].as_str().unwrap_or_default().to_owned())
                .collect()
        };
        // Members: no button holds focus, so Enter does nothing.
        window.update(|w, cx| view.update(cx, |ws, cx| ws.team_dialog(team::Kind::Members, w, cx)));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.find("tl-team-members");
            assert!(w.try_find("tl-team-reset-0").is_none());
            w.find("tl-team-reset-1");
            w.find("tl-team-remove-2");
            w.press("enter", cx);
            w.render_frame(cx);
            w.find("tl-team-members");
            w.click("tl-team-reset-1", cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-team-members").is_none());
            w.click("tl-team-ok", cx);
        });
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.find("tl-team-members");
        });
        assert_eq!(ops(&replay), ["members", "resetPassword", "members"]);
        let reset = replay
            .calls
            .lock()
            .unwrap()
            .iter()
            .find(|(_, a)| a["op"] == "resetPassword")
            .unwrap()
            .1
            .clone();
        assert_eq!(reset["username"], "zhang");
        assert!(reset["password"].as_str().unwrap().len() >= 9);
        window.update(|w, cx| {
            w.press("escape", cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-team-members").is_none());
            assert!(page(&view, cx).team_focus.as_ref().unwrap().is_focused(w));
        });
        // Connect: the saved team is checked at once and the first field has focus.
        window.update(|w, cx| view.update(cx, |ws, cx| ws.team_dialog(team::Kind::Connect, w, cx)));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.find("tl-team-pick-0");
            w.find("tl-team-pick-1");
            w.press("enter", cx);
            w.render_frame(cx);
            // Focus starts in a text field, so Enter leaves the picker closed.
            assert!(w.try_find("tl-team-options-0").is_none());
            w.click("tl-team-pick-0", cx);
            w.render_frame(cx);
            w.find("tl-team-options-0");
            w.press("escape", cx);
            w.render_frame(cx);
            // Escape closes the option menu first and keeps the dialog open.
            assert!(w.try_find("tl-team-options-0").is_none());
            w.find("tl-team-pick-0");
            assert!(w.focused(cx).is_some());
            w.click("tl-team-ok", cx);
            w.press("escape", cx);
        });
        window.run_until_parked();
        let ops = ops(&replay);
        assert_eq!(ops.last().map(String::as_str), Some("check"));
        let check = replay
            .calls
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|(t, _)| t == "team_bind")
            .unwrap()
            .1
            .clone();
        assert_eq!(check["connection"], "c");
        // The run menu names what each batch does.
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find("tl-team-pick-0").is_none());
            w.find("tl-team-sync");
        });
    }

    #[gpui_kit::test]
    fn saved_definition_reuses_the_step_tree_without_reading_history(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            split: true,
            catalog: Some(json!([
                {"title":"No steps","projects":["api"],"published":false,"catalogKey":"empty"},
                {"title":"Saved","projects":["android","ios"],"published":false,"catalogKey":"one",
                 "definition":{"checks":["共同核对项"],"byProject":{"android":["共同核对项","仅 Android"]},
                  "source":"testlab/tests/a.spec.ts","line":9}}
            ])),
            reports: vec![serde_json::from_str(REPORTS[1]).unwrap()],
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded);
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click(("tl-definition", 0usize), cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-ev-0").is_none());
            w.click("tl-case-list", cx);
            w.render_frame(cx);
            w.click("tl-launch-search", cx);
            w.input("Saved", cx);
            w.render_frame(cx);
            w.click(("tl-definition", 1usize), cx);
            w.render_frame(cx);
            let p = page(&view, cx);
            let saved = p.definition.as_ref().unwrap();
            assert!(p.report.is_none());
            assert_eq!(saved.cases[0].attempts[0].steps.len(), 2);
            assert_eq!(saved.cases[1].attempts[0].steps.len(), 1);
            w.find("tl-source");
            assert!(w.try_find("tl-ev-2").is_none());
            assert!(w.try_find("tl-filter-true").is_none());
            assert!(w.try_find("tl-service-status").is_none());
            w.click("tl-step-0-1", cx);
            w.render_frame(cx);
            w.click("tl-ev-1", cx);
            w.render_frame(cx);
            let p = page(&view, cx);
            assert_eq!((p.step, p.evidence_tab), (Some(1), 1));
            w.press("right", cx);
            w.render_frame(cx);
            assert_eq!(page(&view, cx).evidence_tab, 0);
            w.click("tl-case-list", cx);
            w.render_frame(cx);
            w.find(("tl-definition", 1usize));
            assert!(w.try_find(("tl-definition", 0usize)).is_none());
        });
        window.run_until_parked();
        assert!(replay.calls.lock().unwrap().iter().all(|(tool, _)| {
            !matches!(tool.as_str(), "run_start" | "run_report" | "artifact_read")
        }));
    }

    #[gpui_kit::test]
    fn empty_catalog_keeps_legacy_publications_and_never_starts_a_run(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let mut debug: Value = serde_json::from_str(REPORTS[0]).unwrap();
        debug["run"]["purpose"] = json!("debug");
        let replay = Arc::new(Replay {
            catalog: Some(json!([])),
            team_cases: Some(team_cases()),
            team_status: Some(team_status()),
            reports: vec![debug],
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded);
        window.update(|w, cx| {
            w.render_frame(cx);
            let p = page(&view, cx);
            assert_eq!(p.tab, 4);
            assert!(p.overview.runs.is_empty());
            let empty = w.find("tl-empty").bounds();
            w.find("tl-empty-cases");
            w.find("tl-empty-agent");
            w.find("tl-team");
            assert!(w.find("tl-team-sync").bounds().bottom() < empty.top());
            w.find("tl-team-update");
            w.find("tl-team-publish");
            assert!(w.try_find("tl-launch-now-0").is_none());
            w.press("enter", cx);
            w.click("tl-tab-0", cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-team-sync").is_none());
            w.find("tl-empty-history");
            assert!(w.try_find("tl-empty-agent").is_none());
        });
        window.run_until_parked();
        assert!(
            replay
                .calls
                .lock()
                .unwrap()
                .iter()
                .all(|(tool, _)| tool != "run_start")
        );
    }

    #[gpui_kit::test]
    fn empty_catalog_with_history_shows_cases_guidance_and_preserves_history(
        cx: &mut TestAppContext,
    ) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            split: true,
            catalog: Some(json!([])),
            reports: vec![serde_json::from_str(REPORTS[1]).unwrap()],
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded);
        window.update(|w, cx| {
            w.render_frame(cx);
            assert_eq!(page(&view, cx).tab, 4);
            assert_eq!(page(&view, cx).overview.runs.len(), 1);
            w.find("tl-empty-cases");
            assert!(w.try_find("tl-no-match").is_none());
            w.click("tl-launch-search", cx);
            w.input("查询", cx);
            w.render_frame(cx);
            let query = page(&view, cx).catalog_query.as_ref().unwrap();
            assert_eq!(query.read(cx).value().as_ref(), "查询");
            w.find("tl-empty-cases");
            assert!(w.try_find("tl-no-match").is_none());
            w.click("tl-tab-0", cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-no-match").is_none());
            assert!(w.try_find("tl-empty").is_none());
        });
    }

    #[gpui_kit::test]
    fn invalid_catalog_and_empty_history_do_not_offer_to_create_a_case(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            split: true,
            catalog: Some(json!([])),
            catalog_issue: Some("invalid".to_owned()),
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        ready(&mut window, &view, |p| p.loaded);
        for width in [1120., 720.] {
            window.simulate_resize(gpui_kit::size(px(width), px(840.)));
            window.update(|w, cx| {
                w.render_frame(cx);
                w.find("tl-empty-invalid");
                assert!(w.try_find("tl-empty-agent").is_none());
                w.press("enter", cx);
                w.click("tl-tab-0", cx);
                w.render_frame(cx);
                w.find("tl-empty-history");
                assert!(w.try_find("tl-empty-devices").is_none());
                w.click("tl-tab-4", cx);
            });
        }
        assert!(
            replay
                .calls
                .lock()
                .unwrap()
                .iter()
                .all(|(tool, _)| tool != "run_start")
        );
    }

    #[gpui_kit::test]
    fn catalog_search_menu_and_launch_use_only_the_selected_case(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let mut debug: Value = serde_json::from_str(REPORTS[0]).unwrap();
        debug["run"]["purpose"] = json!("debug");
        let mut official: Value = serde_json::from_str(REPORTS[1]).unwrap();
        official["run"]["purpose"] = json!("regression");
        let replay = Arc::new(Replay {
            split: true,
            catalog: Some(json!([
                {"title":"List A","projects":["android","ios"],"published":true,"catalogKey":"one","id":"a","state":"published"},
                {"title":"List B","projects":["api"],"published":false,"catalogKey":"two","id":"b","state":"edited"}
            ])),
            reports: vec![debug, official],
            team_cases: Some(team_cases()),
            team_status: Some(team_status()),
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded);
        window.update(|w, cx| {
            w.render_frame(cx);
            let p = page(&view, cx);
            let status = w.find("tl-service-status").bounds();
            let actions = w.find("tl-agent").bounds();
            assert_eq!(actions.bottom(), status.bottom());
            assert!(actions.left() > status.right());
            assert_eq!(p.tab, 4);
            assert_eq!(p.overview.runs.len(), 1);
            assert!(
                w.find("tl-team-sync").bounds().bottom() < w.find("tl-launch-row-0").bounds().top()
            );
            assert_eq!(
                p.launch_notice("one", &["android".into(),"ios".into()], &[]),
                "已开始「List A」 · android + ios · 团队 v6，在「运行记录」里看进度"
            );
            assert_eq!(
                p.launch_notice("two", &["api".into()], &[]),
                "已开始「List B」 · api，在「运行记录」里看进度"
            );
            let search = w.find("tl-launch-search").bounds();
            assert_eq!(search.size.width, px(250.));
            assert_eq!(
                search.right(),
                w.find("tl-launch-row-0").bounds().right() + px(1.)
            );
            assert!(w.try_find("tl-launch-target-1").is_none());
            w.click("tl-launch-search", cx);
            w.input("  liSt b ", cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-launch-row-0").is_none());
            w.find("tl-launch-row-1");
            w.input("missing", cx);
            w.render_frame(cx);
            w.find("tl-no-match");
            w.press("cmd-a", cx);
            w.press("backspace", cx);
            w.render_frame(cx);
            w.click("tl-launch-now-0", cx);
        });
        window.run_until_parked();
        window.executor().advance_clock(Duration::from_millis(350));
        window.update(|w, cx| {
            w.render_frame(cx);
            w.press("enter", cx);
            w.render_frame(cx);
            w.find("tl-launch-dialog");
            w.click("tl-launch-submit", cx);
            w.render_frame(cx);
            w.find("tl-launch-dialog");
            w.click(("tl-launch-pick",0usize), cx);
            w.render_frame(cx);
            w.find("tl-launch-menu");
            w.press("enter", cx);
            w.render_frame(cx);
            w.find("tl-launch-menu");
            w.press("escape", cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-launch-menu").is_none());
            w.find("tl-launch-dialog");
            w.click(("tl-launch-pick",0usize), cx);
            w.render_frame(cx);
            w.press("down", cx);
            w.render_frame(cx);
            w.press("enter", cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-launch-menu").is_none());
            w.click("tl-launch-cancel", cx);
            w.render_frame(cx);
            assert!(page(&view, cx).catalog_selection.is_empty());
        });
        window.run_until_parked();
        window.executor().advance_clock(Duration::from_millis(350));
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find("tl-launch-dialog").is_none());
            w.click("tl-tab-0", cx);
            w.render_frame(cx);
            assert_eq!(page(&view, cx).tab, 0);
            assert!(w.try_find("tl-launch-search").is_none());
            w.press("home", cx);
            w.render_frame(cx);
            assert_eq!(page(&view, cx).tab, 4);
            view.read(cx).width.set(470.);
        });
        window.simulate_resize(gpui_kit::size(px(470.), px(860.)));
        window.update(|w, cx| {
            w.render_frame(cx);
            let status = w.find("tl-service-status").bounds();
            let actions = w.find("tl-agent").bounds();
            assert!(actions.top() >= status.bottom() + px(12.));
            assert!(actions.bottom() < w.find("tl-tab-4").bounds().top());
            let search = w.find("tl-launch-search").bounds();
            let row = w.find("tl-launch-row-0").bounds();
            assert!(search.top() >= w.find("tl-tab-3").bounds().bottom());
            assert!(row.top() > search.bottom());
            assert!(row.right() < px(470.));
            assert!(w.find("tl-launch-now-0").bounds().right() < row.right());
            w.click("tl-launch-now-0", cx);
        });
        window.run_until_parked();
        window.executor().advance_clock(Duration::from_millis(350));
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-launch-consent", cx);
            w.render_frame(cx);
            w.click(("tl-launch-platform",0usize), cx);
            w.render_frame(cx);
            w.click("tl-launch-submit", cx);
            w.render_frame(cx);
            w.find("tl-launch-dialog");
            w.click("tl-launch-consent", cx);
            w.render_frame(cx);
            w.click("tl-launch-submit", cx);
            w.render_frame(cx);
            assert_eq!(page(&view, cx).catalog_selection["one"], ["ios"]);
        });
        // A case started from the list stays on the list.
        ready(&mut window, &view, |p| {
            p.tab == 4 && !p.starting && !p.loading && p.report.is_none()
        });
        let calls = replay.calls.lock().unwrap();
        let launches: Vec<_> = calls
            .iter()
            .filter(|(tool, _)| tool == "run_start")
            .collect();
        assert_eq!(launches.len(), 1);
        let args = &launches[0].1;
        let phases: Vec<_> = calls
            .iter()
            .filter(|(_, args)| args["section"] == "launchOptions")
            .map(|(_, args)| args["refresh"].as_bool())
            .collect();
        assert_eq!(phases, [Some(false), Some(true), Some(false), Some(true)]);
        assert_eq!(args["projects"], json!(["ios"]));
        assert_eq!(args["catalogKey"], "one");
        assert_eq!(args["purpose"], "regression");
        assert_eq!(args["environment"], "device");
        assert_eq!(args["catalogLaunch"], true);
        assert_eq!(args["allowTestData"], true);
        assert_eq!(args["iosDevice"], "phone");
        assert!(args.get("androidDevice").is_none());
        assert_eq!(args["appIds"], json!({"ios":"com.example.ios"}));
        assert!(args["requestId"].as_str().is_some());
    }

    #[gpui_kit::test]
    fn catalog_launch_refreshes_an_open_picker_without_waiting_for_ios(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            split: true,
            catalog: Some(json!([
                {"title":"Mobile","projects":["android","ios"],"published":true,"catalogKey":"hotplug"}
            ])),
            reports: vec![serde_json::from_str(REPORTS[1]).unwrap()],
            devices: Mutex::new(vec![json!({
                "platform":"android","device":"usb-only","name":"USB phone","unavailable":"检查 USB 调试"
            })]),
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(390.), px(850.)));
        ready(&mut window, &view, |p| p.loaded);
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-launch-now-0", cx);
        });
        window.run_until_parked();
        window.executor().advance_clock(Duration::from_millis(350));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click(("tl-launch-platform", 1usize), cx);
            w.render_frame(cx);
            w.click(("tl-launch-pick", 0usize), cx);
        });
        window.run_until_parked();
        window.executor().advance_clock(Duration::from_millis(150));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.find("tl-launch-menu");
            w.click(("tl-launch-option", 0usize), cx);
            w.render_frame(cx);
            w.find("tl-launch-menu");
        });
        replay.devices.lock().unwrap().push(json!({
            "platform":"android","device":"new","name":"Connected phone","appId":"com.example"
        }));
        window.executor().advance_clock(Duration::from_millis(950));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.find("tl-launch-menu");
            w.press("down", cx);
            w.render_frame(cx);
            w.press("enter", cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-launch-menu").is_none());
            w.click("tl-launch-submit", cx);
        });
        window.run_until_parked();
        let calls = replay.calls.lock().unwrap();
        assert!(calls.iter().any(|(_, a)| {
            a["section"] == "launchOptions" && a["platform"] == "android"
                && a["watch"] == true && a["refresh"] == false
        }));
        let (_, args) = calls.iter().find(|(tool, _)| tool == "run_start").unwrap();
        assert_eq!(args["androidDevice"], "new");
        assert_eq!(args["projects"], json!(["android"]));
        assert!(args.get("iosDevice").is_none());
    }

    #[gpui_kit::test]
    fn catalog_launch_pairs_targets_and_scopes_consent_to_this_run(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let mut report: Value = serde_json::from_str(REPORTS[1]).unwrap();
        report["run"]["purpose"] = json!("regression");
        let replay = Arc::new(Replay {
            split: true,
            catalog: Some(json!([
                {"title":"Mobile","projects":["android","ios"],"published":true,"catalogKey":"one"},
                {"title":"API","projects":["api"],"published":false,"catalogKey":"two"}
            ])),
            reports: vec![report],
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(390.), px(850.)));
        ready(&mut window, &view, |p| p.loaded);
        for index in 0..2 {
            window.update(|w, cx| {
                w.render_frame(cx);
                w.click(format!("tl-launch-now-{index}"), cx);
            });
            window.run_until_parked();
            window.executor().advance_clock(Duration::from_millis(350));
            window.update(|w, cx| {
                w.render_frame(cx);
                if index == 0 {
                    w.click("tl-launch-consent", cx);
                    w.render_frame(cx);
                    w.click(("tl-launch-pick", 0usize), cx);
                    w.render_frame(cx);
                    w.click(("tl-launch-option", 0usize), cx);
                    w.render_frame(cx);
                    w.find("tl-launch-menu");
                    w.press("down", cx);
                    w.render_frame(cx);
                    w.press("enter", cx);
                    w.render_frame(cx);
                    w.click("tl-launch-submit", cx);
                    w.render_frame(cx);
                    assert!(page(&view, cx).catalog_selection.is_empty());
                    w.click("tl-launch-consent", cx);
                    w.render_frame(cx);
                    w.click("tl-launch-submit", cx);
                } else {
                    assert!(w.try_find("tl-launch-consent").is_none());
                    assert!(w.try_find(("tl-launch-pick", 0usize)).is_none());
                    w.press("enter", cx);
                    w.render_frame(cx);
                    assert!(!page(&view, cx).catalog_selection.contains_key("two"));
                    w.press("tab", cx);
                    w.render_frame(cx);
                    w.press("tab", cx);
                    w.render_frame(cx);
                    w.press("enter", cx);
                }
                w.render_frame(cx);
            });
            ready(&mut window, &view, |p| !p.starting && p.catalog_selection.len() == index + 1);
            window.executor().advance_clock(Duration::from_millis(350));
            window.run_until_parked();
        }
        let calls = replay.calls.lock().unwrap();
        let launches: Vec<_> = calls.iter().filter(|(name, _)| name == "run_start").collect();
        assert_eq!(launches.len(), 2);
        let mobile = &launches[0].1;
        assert_eq!(mobile["allowTestData"], true);
        assert_eq!(mobile["projects"], json!(["android", "ios"]));
        assert_eq!(mobile["androidDevice"], "pixel");
        assert_eq!(mobile["iosDevice"], "phone");
        assert_eq!(mobile["appIds"], json!({"android":"com.example.android","ios":"com.example.ios"}));
        let api = &launches[1].1;
        assert_eq!(api["projects"], json!(["api"]));
        assert_eq!(api["environment"], "local");
        for key in ["allowTestData", "appIds", "iosDevice", "androidDevice"] {
            assert!(api.get(key).is_none());
        }
    }

    #[gpui_kit::test]
    fn network_preflight_keeps_the_pending_selection_until_explicit_skip(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let mut report: Value = serde_json::from_str(REPORTS[1]).unwrap();
        report["run"]["purpose"] = json!("regression");
        let replay = Arc::new(Replay {
            reports: vec![report],
            preflight: true,
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(470.), px(860.)));
        ready(&mut window, &view, |p| p.loaded);
        window.update(|w, cx| {
            view.update(cx, |ws, cx| {
                ws.start_desktop_tests(
                    &replay.target(),
                    Some("run_start".into()),
                    json!({"projects":["ios"],"catalogKey":"only","environment":"staging"}),
                    None,
                    w,
                    cx,
                )
            });
        });
        ready(&mut window, &view, |p| !p.starting);
        window.executor().advance_clock(Duration::from_millis(350));
        window.update(|w, cx| {
            w.render_frame(cx);
            w.press("enter", cx);
            w.render_frame(cx);
            assert!(w.find("tl-net-skip").visible());
            w.click("tl-net-skip", cx);
        });
        ready(&mut window, &view, |p| p.report.is_some());
        let calls = replay.calls.lock().unwrap();
        let launches: Vec<_> = calls
            .iter()
            .filter(|(tool, _)| tool == "run_start")
            .collect();
        assert_eq!(launches.len(), 2);
        assert_eq!(launches[1].1["skipCapture"], true);
        assert_eq!(launches[1].1["catalogKey"], "only");
        assert_eq!(launches[1].1["projects"], json!(["ios"]));
        assert_eq!(launches[1].1["environment"], "staging");
    }

    #[gpui_kit::test]
    fn experience_lists_every_state_and_user_can_change_it(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            split: true,
            experience: Mutex::new(Some(json!({"token":"layout","team":false,"rows":[
                {"id":"note","category":"recovery","projects":["android"],"problem":"弹窗关闭后列表延迟移除","solution":"回读直到消失","reason":"finding"},
                {"id":"stale","category":"locator","projects":["android"],"problem":"切换筛选后","solution":"等列表加载完成","reason":"helper_changed"},
                {"id":"ready","category":"navigation","projects":["ios"],"problem":"列表刷新后","solution":"重新定位目标行"}
            ]}))),
            ..Default::default()
        });
        let (probe, handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            let probe = cx.new(|cx| MenuProbe {
                opened: 0,
                menu: Menu::new(cx, scope.lifetime(), pick_memo_state),
            });
            let (handle, view) = gpui_kit::open_window(Default::default(), cx, |w, cx| {
                let mount = Mount {
                    host: host(&probe, &scope, cx),
                    focus: cx.focus_handle(),
                    width: Rc::new(Cell::new(1120.)),
                    route: json!({"tab":"experience"}),
                    projects: vec![],
                    service: replay.service(),
                };
                (SURFACE.mount)(mount, w, cx).downcast::<Dashboard>().ok().unwrap()
            })
            .unwrap();
            (probe, handle, view)
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded && p.overview.has_experience);
        let top = |w: &Window, id: &'static str| w.find(id).bounds().origin.y;
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find("tl-memo-findings").is_none());
            assert!(top(w, "tl-memo-row-ready") < top(w, "tl-memo-row-stale"));
            assert!(top(w, "tl-memo-row-stale") < top(w, "tl-memo-row-note"));
            w.find("tl-memo-state-note");
            w.click("tl-memo-row-stale", cx);
            w.render_frame(cx);
            assert!(page(&view, cx).memo_open.contains("stale"));
            // Opening and dismissing the menu changes nothing.
            w.click("tl-memo-state-stale", cx);
        });
        assert_eq!(probe.read_with(&window, |p, _| p.opened), 1);
        // The status button sits over the row and must not expand or collapse it.
        window.update(|_, cx| assert!(page(&view, cx).memo_open.contains("stale")));
        assert!(!replay.calls.lock().unwrap().iter().any(|(t, _)| t == "experience_state"));
        window.update(|w, cx| {
            w.render_frame(cx);
            MEMO_PICK.set("已验证");
            w.click("tl-memo-state-stale", cx);
        });
        ready(&mut window, &view, |p| {
            !p.loading
                && !p.experience_loading
                && replay.experience.lock().unwrap().as_ref().unwrap()["rows"][1]["manual"] == true
        });
        assert!(replay.calls.lock().unwrap().contains(&(
            "experience_state".into(),
            json!({"token":"layout","id":"stale","state":"ready"})
        )));
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-memo-search", cx);
            w.input("延迟", cx);
            w.render_frame(cx);
            w.find("tl-memo-row-note");
            assert!(w.try_find("tl-memo-row-ready").is_none());
            w.input("无此内容", cx);
            w.render_frame(cx);
            w.find("tl-memo-empty");
        });
    }

    #[gpui_kit::test]
    fn experience_clear_is_scoped_and_enter_requires_button_focus(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            split: true,
            experience: Mutex::new(Some(
                json!({"token":"scoped","team":true,"rows":[{"id":"first","category":"navigation","projects":["ios"],"problem":"列表刷新后","solution":"重新定位目标行"},{"id":"second","category":"data","projects":["api"],"problem":"验证分页","solution":"准备多页数据"}]}),
            )),
            ..Default::default()
        });
        let (_probe, handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            let probe = cx.new(|cx| MenuProbe {
                opened: 0,
                menu: Menu::new(
                    cx,
                    scope.lifetime(),
                    |_: &mut MenuProbe, _, _, _, _, _, _| {},
                ),
            });
            let (handle, view) = gpui_kit::open_window(Default::default(), cx, |w, cx| {
                let mount = Mount {
                    host: host(&probe, &scope, cx),
                    focus: cx.focus_handle(),
                    width: Rc::new(Cell::new(1120.)),
                    route: json!({"tab":"experience"}),
                    projects: vec![],
                    service: replay.service(),
                };
                (SURFACE.mount)(mount, w, cx)
                    .downcast::<Dashboard>()
                    .ok()
                    .unwrap()
            })
            .unwrap();
            (probe, handle, view)
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        // Keep the device probe pending for the entire test. Neither navigation
        // nor a confirmed experience action should have to wait for it.
        ready(&mut window, &view, |p| {
            p.loaded && p.overview.has_experience
        });
        window.update(|w, cx| {
            assert!(page(&view, cx).fleet_loading);
            assert_eq!(page(&view, cx).tab, 3);
            for tab in [0, 1, 2, 3] {
                w.render_frame(cx);
                w.click(format!("tl-tab-{tab}"), cx);
                assert_eq!(page(&view, cx).tab, tab);
            }
            w.render_frame(cx);
            w.click("tl-experience-clear", cx);
            w.render_frame(cx);
            w.press("enter", cx);
            w.render_frame(cx);
            assert!(w.find("tl-reset-dialog").visible());
            assert!(replay.experience.lock().unwrap().is_some());
            w.press("escape", cx);
        });
        window.executor().advance_clock(Duration::from_millis(300));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(!w.find("tl-memo-delete-first").visible());
            w.hover("tl-memo-platform-first", cx);
            w.render_frame(cx);
            w.click("tl-memo-delete-first", cx);
            assert!(!page(&view, cx).memo_open.contains("first"));
            w.render_frame(cx);
            w.press("enter", cx);
            w.render_frame(cx);
            assert!(w.find("tl-reset-dialog").visible());
            assert_eq!(
                replay.experience.lock().unwrap().as_ref().unwrap()["rows"]
                    .as_array()
                    .unwrap()
                    .len(),
                2
            );
            w.click("tl-reset-confirm", cx);
        });
        ready(&mut window, &view, |p| {
            !p.loading
                && !p.experience_loading
                && replay.experience.lock().unwrap().as_ref().unwrap()["rows"][0]["id"] == "second"
        });
        assert!(replay.calls.lock().unwrap().contains(&(
            "experience_clear".into(),
            json!({"token":"scoped","id":"first"})
        )));
        window.executor().advance_clock(Duration::from_millis(300));
        window.run_until_parked();
        window.simulate_resize(gpui_kit::size(px(680.), px(850.)));
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-experience-clear", cx);
            w.render_frame(cx);
            w.click("tl-reset-confirm", cx);
        });
        ready(&mut window, &view, |p| {
            !p.loading && !p.experience_loading && replay.experience.lock().unwrap().is_none()
        });
        assert!(
            replay
                .calls
                .lock()
                .unwrap()
                .contains(&("experience_clear".into(), json!({"token":"scoped"})))
        );
    }

    #[gpui_kit::test]
    fn simulator_maintenance_requires_explicit_confirmation(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let existing = json!({"id":"source","name":"iPhone 17","platform":"ios","kind":"simulator","state":"offline","canReset":true,"canDelete":true});
        let mut broken = existing.clone();
        broken["id"] = json!("broken");
        let replay = Arc::new(Replay {
            devices: Mutex::new(vec![existing.clone()]),
            candidates: vec![existing, broken],
            ..Default::default()
        });
        let (_probe, handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            let probe = cx.new(|cx| MenuProbe {
                opened: 0,
                menu: Menu::new(cx, scope.lifetime(), pick_device_action),
            });
            let (handle, view) = gpui_kit::open_window(Default::default(), cx, |w, cx| {
                let mount = Mount {
                    host: host(&probe, &scope, cx),
                    focus: cx.focus_handle(),
                    width: Rc::new(Cell::new(1120.)),
                    route: json!({}),
                    projects: vec![],
                    service: replay.service(),
                };
                (SURFACE.mount)(mount, w, cx)
                    .downcast::<Dashboard>()
                    .ok()
                    .unwrap()
            })
            .unwrap();
            (probe, handle, view)
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded);
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-tab-2", cx);
        });
        ready(&mut window, &view, |p| !p.loading);
        let writes = || {
            replay
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(method, _)| SURFACE.user_actions.contains(&method.as_str()))
                .cloned()
                .collect::<Vec<_>>()
        };
        for width in [1120., 720.] {
            window.simulate_resize(gpui_kit::size(px(width), px(950.)));
            for action in ["从项目移除", "重置", "删除模拟器"] {
                window.update(|w, cx| {
                    w.render_frame(cx);
                    assert!(w.find("tl-more-source").visible());
                    PICK.set(action);
                    w.click("tl-more-source", cx);
                });
                window.update(|w, cx| {
                    w.render_frame(cx);
                    assert!(w.find("tl-reset-dialog").visible());
                    w.press("enter", cx);
                    w.render_frame(cx);
                    assert!(w.find("tl-reset-dialog").visible());
                    w.press("escape", cx);
                });
                window.executor().advance_clock(Duration::from_millis(300));
                window.run_until_parked();
                assert!(writes().is_empty());
            }
        }
        window.update(|w, cx| {
            w.render_frame(cx);
            PICK.set("网络采集…");
            w.right_click("tl-device-source", cx);
        });
        window.run_until_parked();
        window.executor().advance_clock(Duration::from_millis(350));
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.find("tl-network").visible());
            w.press("enter", cx);
            w.render_frame(cx);
            assert!(w.find("tl-net-start").visible());
            assert!(writes().is_empty());
            w.click("tl-net-start", cx);
        });
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.find("tl-ios-trust").visible());
            assert!(w.find("tl-net-fingerprint").visible());
            assert!(w.find("tl-net-check").visible());
            w.click("tl-net-expand", cx);
            w.render_frame(cx);
            assert!(w.find("tl-net-manual").visible());
            w.click("tl-net-preview", cx);
            w.render_frame(cx);
            assert!(w.find("tl-net-validate").visible());
            w.click("tl-net-desktop", cx);
            w.render_frame(cx);
            *replay.proxy.lock().unwrap() =
                Some(json!({"state":"connected","visited":true,"fingerprint":"ab".repeat(32)}));
            w.click("tl-net-check", cx);
        });
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.find("tl-net-finish").visible());
            w.press("enter", cx);
            w.render_frame(cx);
            assert!(w.find("tl-net-finish").visible());
            *replay.proxy.lock().unwrap() = None;
            w.click("tl-net-stop", cx);
        });
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.find("tl-net-start").visible());
            w.press("escape", cx);
        });
        window.executor().advance_clock(Duration::from_millis(350));
        window.run_until_parked();
        assert_eq!(
            writes()
                .iter()
                .map(|(_, a)| a["action"].clone())
                .collect::<Vec<_>>(),
            vec!["start", "stop"]
        );
        replay.calls.lock().unwrap().clear();
        for action in ["重置", "删除模拟器"] {
            window.update(|w, cx| {
                w.render_frame(cx);
                PICK.set(action);
                w.click("tl-more-source", cx);
            });
            window.update(|w, cx| {
                w.render_frame(cx);
                w.click("tl-reset-confirm", cx);
            });
            ready(&mut window, &view, |p| !p.device_busy && !p.loading);
            window.executor().advance_clock(Duration::from_millis(300));
            window.run_until_parked();
        }
        assert_eq!(
            writes(),
            vec![
                (
                    "device_manage".into(),
                    json!({"action":"reset","platform":"ios","id":"source"})
                ),
                ("simulator_delete".into(), json!({"id":"source"})),
            ]
        );
        window.update(|_, cx| assert!(page(&view, cx).overview.devices.is_empty()));
    }

    #[gpui_kit::test]
    fn remove_simulator_during_poll_keeps_other_cards_until_both_platforms_reply(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let avd = json!({"platform":"android","id":"avd","name":"A","kind":"emulator","state":"offline"});
        let sim = json!({"platform":"ios","id":"sim","name":"B","kind":"simulator","state":"offline"});
        let keep = json!({"platform":"ios","id":"keep","name":"C","kind":"simulator","state":"idle"});
        let replay = Arc::new(Replay {
            split: true,
            devices: Mutex::new(vec![keep.clone(), avd.clone(), sim.clone()]),
            candidates: vec![sim.clone()],
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded && !p.fleet_loading);
        *replay.fleet_partial.lock().unwrap() = Some(json!({
            "pending":true, "partial":true, "platforms":["android"], "devices":[avd]
        }));
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-tab-2", cx);
        });
        window.run_until_parked();
        window.update(|w, cx| {
            assert!(page(&view, cx).fleet_loading);
            assert_eq!(page(&view, cx).overview.devices.len(), 3);
            w.render_frame(cx);
            PICK.set("从项目移除");
            w.right_click("tl-device-sim", cx);
        });
        window.update(|w, cx| {
            w.render_frame(cx);
            *replay.fleet_partial.lock().unwrap() = Some(json!({
                "pending":true, "partial":true, "platforms":["android"], "devices":[avd,sim]
            }));
            w.click("tl-reset-confirm", cx);
        });
        window.run_until_parked();
        let assert_stable = |p: &Page| {
            assert_eq!(p.overview.devices.len(), 2);
            assert_eq!(p.overview.devices[0].id, "keep");
            assert_eq!(p.overview.devices[1].id, "avd");
        };
        for _ in 0..3 {
            window.update(|_, cx| {
                let p = page(&view, cx);
                assert!(p.fleet_loading && !p.device_busy);
                assert_stable(p);
            });
            ready(&mut window, &view, |p| !p.fleet_loading);
            window.update(|w, cx| {
                assert_stable(page(&view, cx));
                view.update(cx, |ws, cx| ws.load_test_reports(None, w, cx));
            });
            window.run_until_parked();
        }
        ready(&mut window, &view, |p| !p.fleet_loading);
        window.update(|_, cx| assert_stable(page(&view, cx)));
    }

    #[gpui_kit::test]
    fn remove_phone_requires_confirmation_and_refreshes_cards(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            split: true,
            devices: Mutex::new(vec![
                json!({"platform":"android","id":"physical","name":"A","kind":"device","state":"idle"}),
                json!({"platform":"ios","id":"new","name":"B","kind":"device","state":"offline"}),
                json!({"platform":"ios","id":"sim","name":"C","kind":"simulator","state":"idle"}),
                json!({"platform":"android","id":"avd","name":"D","kind":"emulator","state":"offline"}),
            ]),
            candidates: vec![
                json!({"platform":"ios","id":"new","name":"B","kind":"device","state":"device"}),
            ],
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded && !p.fleet_loading);
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-tab-2", cx);
        });
        ready(&mut window, &view, |p| {
            p.overview.devices.len() == 4 && !p.fleet_loading && !p.shots.is_loading()
        });
        let removals = || {
            replay
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(method, _)| method == "device_unregister")
                .map(|(_, args)| args.clone())
                .collect::<Vec<_>>()
        };
        for (index, (id, platform, kind)) in [
            ("physical", "android", "device"),
            ("new", "ios", "device"),
            ("sim", "ios", "simulator"),
            ("avd", "android", "emulator"),
        ]
            .into_iter()
            .enumerate()
        {
            window.simulate_resize(gpui_kit::size(
                px(if index % 2 == 0 { 1120. } else { 690. }),
                px(950.),
            ));
            for confirm in [false, true] {
                window.update(|w, cx| {
                    w.render_frame(cx);
                    PICK.set(if kind == "device" { "移除真机" } else { "从项目移除" });
                    if confirm {
                        w.right_click(format!("tl-device-{id}"), cx);
                    } else {
                        w.click(format!("tl-more-{id}"), cx);
                    }
                });
                window.update(|w, cx| {
                    w.render_frame(cx);
                    assert!(w.find("tl-reset-dialog").visible());
                    w.press("enter", cx);
                    w.render_frame(cx);
                    assert!(w.find("tl-reset-dialog").visible());
                    assert_eq!(removals().len(), index);
                    w.click(
                        if confirm {
                            "tl-reset-confirm"
                        } else {
                            "tl-reset-cancel"
                        },
                        cx,
                    );
                });
                window.executor().advance_clock(Duration::from_millis(350));
                window.run_until_parked();
                if !confirm {
                    assert_eq!(removals().len(), index);
                }
            }
            ready(&mut window, &view, |p| {
                !p.device_busy && !p.fleet_loading && p.overview.devices.len() == 3 - index
            });
            let mut expected = json!({"platform":platform,"id":id});
            if kind != "device" {
                expected["kind"] = json!(kind);
            }
            assert_eq!(removals()[index], expected);
            window.update(|w, cx| {
                w.render_frame(cx);
                assert!(!page(&view, cx).shots.has_image());
                assert!(w.try_find(format!("tl-device-{id}")).is_none());
            });
        }
    }

    #[gpui_kit::test]
    fn register_existing_simulator_excludes_registered_devices_phones_and_images(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let ios = json!({"platform":"ios","id":"sim","name":"iPhone","kind":"simulator","state":"offline"});
        let replay = Arc::new(Replay {
            split: true,
            devices: Mutex::new(vec![ios.clone()]),
            candidates: vec![
                ios,
                json!({"platform":"android","id":"image","name":"Image","kind":"image","state":"available"}),
                json!({"platform":"android","id":"physical","name":"Phone","kind":"device","state":"device"}),
                json!({"platform":"android","id":"avd","name":"Pixel 7","kind":"emulator","os":"Android 17","state":"device"}),
            ],
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(690.), px(950.)));
        ready(&mut window, &view, |p| p.loaded && !p.fleet_loading);
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-tab-2", cx);
        });
        ready(&mut window, &view, |p| p.overview.devices.len() == 1 && !p.fleet_loading);
        window.update(|w, cx| {
            w.render_frame(cx);
            PICK.set("登记已有模拟器…");
            w.click("tl-add-device", cx);
        });
        ready(&mut window, &view, |p| p.overview.devices.len() == 2 && !p.fleet_loading);
        assert!(replay.calls.lock().unwrap().iter().any(|(method, args)| {
            method == "device_manage" && *args == json!({"action":"register","platform":"android","id":"avd"})
        }));
    }

    #[gpui_kit::test]
    fn registration_captures_only_the_new_phone_once(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let replay = Arc::new(Replay {
            split: true,
            candidates: vec![
                json!({"platform":"android","id":"physical","name":"A","kind":"device","state":"device"}),
                json!({"platform":"ios","id":"new","name":"B","kind":"device","state":"device"}),
            ],
            ..Default::default()
        });
        let (_probe, handle, view) = catalog_window(&scope, &replay, cx);
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded && !p.fleet_loading);
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-tab-2", cx);
        });
        ready(&mut window, &view, |p| !p.fleet_loading);
        for (index, phone) in replay.candidates.iter().enumerate() {
            let platform = phone["platform"].as_str().unwrap();
            let id = phone["id"].as_str().unwrap();
            window.update(|w, cx| {
                view.update(cx, |ws, cx| {
                    ws.fleet_select("register".into(), platform.into(), id.into(), w, cx)
                });
            });
            ready(&mut window, &view, |p| {
                !p.device_busy && !p.fleet_loading && !p.shots.is_loading()
            });
            window.update(|w, cx| {
                w.render_frame(cx);
                assert_eq!(page(&view, cx).overview.devices.len(), index + 1);
                w.click(format!("tl-shot-{platform}-{id}"), cx);
                w.render_frame(cx);
                assert!(w.find("tl-shot-dialog").visible());
                w.press("escape", cx);
            });
        }
        window.executor().advance_clock(Duration::from_secs(12));
        window.run_until_parked();
        ready(&mut window, &view, |p| {
            !p.fleet_loading && !p.shots.is_loading()
        });
        let calls = replay.calls.lock().unwrap();
        let previews = calls
            .iter()
            .filter(|(_, a)| a["action"] == "preview")
            .map(|(_, a)| (&a["platform"], &a["id"]))
            .collect::<Vec<_>>();
        assert_eq!(
            previews,
            replay
                .candidates
                .iter()
                .map(|d| (&d["platform"], &d["id"]))
                .collect::<Vec<_>>()
        );
    }

    #[gpui_kit::test]
    fn simulator_card_precedes_the_service_reply_and_survives_boot(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let existing = json!({"id":"source","name":"iPhone 17","platform":"ios","kind":"simulator","state":"idle"});
        let mut broken = existing.clone();
        broken["id"] = json!("broken");
        let replay = Arc::new(Replay {
            devices: Mutex::new(vec![existing.clone()]),
            candidates: vec![existing, broken],
            ..Default::default()
        });
        let (_probe, handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            let probe = cx.new(|cx| MenuProbe {
                opened: 0,
                menu: Menu::new(cx, scope.lifetime(), pick_device_action),
            });
            let (handle, view) = gpui_kit::open_window(Default::default(), cx, |w, cx| {
                let mount = Mount {
                    host: host(&probe, &scope, cx),
                    focus: cx.focus_handle(),
                    width: Rc::new(Cell::new(1120.)),
                    route: json!({}),
                    projects: vec![],
                    service: replay.service(),
                };
                (SURFACE.mount)(mount, w, cx)
                    .downcast::<Dashboard>()
                    .ok()
                    .unwrap()
            })
            .unwrap();
            (probe, handle, view)
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(1120.), px(950.)));
        ready(&mut window, &view, |p| p.loaded);
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-tab-2", cx);
        });
        ready(&mut window, &view, |p| !p.loading);
        let position = window.update(|w, cx| {
            w.render_frame(cx);
            let origin = w.find("tl-add-device").bounds().origin;
            view.update(cx, |ws, cx| {
                ws.fleet_select("create".into(), "ios".into(), "source".into(), w, cx)
            });
            assert!(page(&view, cx).creating_simulator());
            w.render_frame(cx);
            assert!(w.find("tl-device-source").visible());
            let card = w.find("tl-device-pending-simulator");
            assert!(card.visible());
            assert_eq!(card.bounds().origin, origin);
            origin
        });
        ready(&mut window, &view, |p| {
            p.overview.devices.len() == 2 && p.pending_simulator.is_none()
        });
        window.update(|w, cx| {
            w.render_frame(cx);
            assert_eq!(w.find("tl-device-new").bounds().origin, position);
            assert!(w.try_find("tl-device-pending-simulator").is_none());
            assert_eq!(page(&view, cx).overview.devices[1].state, "booting");
            assert!(w.try_find("tl-refresh-ios-new").is_none());
        });
        replay.devices.lock().unwrap()[1]["state"] = json!("idle");
        window.executor().advance_clock(Duration::from_secs(3));
        ready(&mut window, &view, |p| {
            p.overview.devices[1].state == "idle"
        });
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-more-new", cx);
        });
        ready(&mut window, &view, |p| p.shots.has_image());
        assert!(
            replay
                .calls
                .lock()
                .unwrap()
                .iter()
                .rev()
                .find(|(k, _)| k == "workspace_snapshot")
                .unwrap()
                .1["refresh"]
                == true
        );
        window.update(|w, cx| {
            w.render_frame(cx);
            assert_eq!(w.find("tl-device-new").bounds().origin, position);
            view.update(cx, |ws, cx| {
                ws.fleet_select("create".into(), "ios".into(), "broken".into(), w, cx)
            });
            assert!(page(&view, cx).creating_simulator());
        });
        ready(&mut window, &view, |p| !p.device_busy && !p.loading);
        window.update(|_, cx| {
            let p = page(&view, cx);
            assert!(p.pending_simulator.is_none());
            assert_eq!(p.overview.devices.len(), 2);
            assert!(p.device_message.as_deref().unwrap().contains("镜像不可用"));
        });
    }

    #[gpui_kit::test]
    fn dual_platform_report_window(cx: &mut TestAppContext) {
        let scope = sdk::Scope::default();
        let width = Rc::new(Cell::new(1440.));
        let mut replay = paired_runs();
        let fixture = Arc::get_mut(&mut replay).unwrap();
        fixture.devices.lock().unwrap().push(json!({
            "platform":"ios","id":"physical","kind":"device","name":"Fixture","state":"idle"
        }));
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
                    "source":"device","scheme":"https","host":"demo.test","method":"POST","path":"/fixture","durationMs":64,"traceId":"fixture","status":200,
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
                    |state: &mut MenuProbe, lines, title, outline, place, w, cx| {
                        if title == "设备操作" {
                            return pick_device_action(state, lines, title, outline, place, w, cx);
                        }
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
                            ["新建 iOS 模拟器", "新建 Android 模拟器", "登记已有模拟器…", "登记真机…"]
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
                    if let Navigation::Gallery { images, index, .. } = nav {
                        cx.set_global(Frames(images, index));
                        return;
                    }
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
            for tab in [1, 2, 3, 0] {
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
                    ready(&mut window, &view, |p| p.shots.has_image());
                    let count = || {
                        replay
                            .calls
                            .lock()
                            .unwrap()
                            .iter()
                            .filter(|(_, args)| args["action"] == "preview")
                            .count()
                    };
                    // Locked phones can return a successful but solid black JPEG.
                    *replay.locked.lock().unwrap() = true;
                    let before = count();
                    window.update(|w, cx| {
                        w.render_frame(cx);
                        w.click("tl-more-physical", cx);
                    });
                    window.update(|w, cx| {
                        w.render_frame(cx);
                        assert!(w.try_find("tl-shot-ios-physical").is_none());
                        w.click("tl-more-physical", cx);
                    });
                    ready(&mut window, &view, |p| !p.shots.is_loading());
                    assert_eq!(count(), before + 1);
                    window.update(|_, cx| assert!(!page(&view, cx).shots.has_image()));
                    *replay.locked.lock().unwrap() = false;
                    window.update(|w, cx| {
                        w.render_frame(cx);
                        w.click(
                            if pass == 1 {
                                "tl-shot-ios-physical"
                            } else {
                                "tl-more-physical"
                            },
                            cx,
                        );
                    });
                    ready(&mut window, &view, |p| p.shots.has_image());
                    assert_eq!(count(), before + 2);
                    window.update(|w, cx| {
                        assert_eq!(probe.read(cx).opened, pass + 1);
                        w.render_frame(cx);
                        assert!(w.try_find("tl-reset-physical").is_none());
                        w.click("tl-shot-ios-physical", cx);
                        w.render_frame(cx);
                        assert!(w.find("tl-shot-dialog").visible());
                        w.press("enter", cx);
                        assert!(w.find("tl-shot-dialog").visible());
                        w.press("escape", cx);
                    });
                    window.executor().advance_clock(Duration::from_millis(450));
                    window.run_until_parked();
                    window.update(|w, cx| {
                        w.render_frame(cx);
                        assert!(w.try_find("tl-shot-dialog").is_none());
                    });
                } else {
                    window.update(|_, cx| assert!(!page(&view, cx).shots.has_image()));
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
                w.click("tl-http-scope", cx);
                w.render_frame(cx);
                assert!(w.find("tl-http-page-1").visible());
                let search = page(&view, cx).http_query.clone().unwrap();
                search.update(cx, |input, cx| input.set_value("missing", w, cx));
                w.render_frame(cx);
                assert!(w.try_find("tl-http-page-0").is_none());
                w.click("tl-http-reset", cx);
                w.render_frame(cx);
                assert!(w.find("tl-http-page-0").visible());
                w.click("tl-http-scope", cx);
                w.render_frame(cx);
                assert!(w.try_find("tl-http-page-1").is_none());
                w.click("tl-ev-1", cx);
            });
            ready(&mut window, &view, |p| p.artifact.image_loaded());
            window.update(|w, cx| {
                w.render_frame(cx);
                w.click("tl-shot-zoom", cx);
                w.render_frame(cx);
                let Frames(frames, index) = cx.global::<Frames>();
                assert_eq!(*index, 0);
                assert!(frames.len() >= 2);
                assert!(!(frames[0].load)().unwrap().bytes.is_empty());
                assert_ne!(page(&view, cx).artifact.current_id(), "extra-shot");
                assert!(page(&view, cx).artifact.preview_focused(w));
                assert_eq!(cx.global::<Opened>().0.len(), pass);
                let next = frames[1].clone();
                assert_eq!(next.name, "after.png");
                let ask = next.actions.iter().find(|a| a.label == "问 Agent").unwrap();
                (ask.invoke)((next.load)().unwrap(), w, cx);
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
                    let Frames(frames, index) = cx.global::<Frames>();
                    assert_eq!((*index, frames.len()), (0, 1));
                    let image = (frames[0].load)().unwrap();
                    let dimensions = image::ImageReader::new(std::io::Cursor::new(&image.bytes))
                        .with_guessed_format()
                        .unwrap()
                        .into_dimensions()
                        .unwrap();
                    let ratio = dimensions.0 as f32 / dimensions.1 as f32;
                    let expected = if platform == "ios" {
                        201. / 437.
                    } else {
                        180. / 400.
                    };
                    assert!((ratio - expected).abs() < 0.002);
                    assert_eq!(artifacts::visible(page(&view, cx)).len(), 1);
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
        hide_inspection: bool,
    }
    #[derive(Default)]
    struct Opened(Vec<(PathBuf, Value)>);
    struct Frames(Vec<dolina_gpui::surface::GalleryImage>, usize);
    impl gpui_kit::Global for Frames {}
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
                .when(!self.hide_inspection, |view| {
                    view.child(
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
                })
        }
    }

    struct LiveReceipt {
        service: Service,
        width: f32,
        outer: Entity<MessageScrollerState>,
    }
    impl Render for LiveReceipt {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let service = self.service.clone();
            let width = self.width;
            // Match the host's gesture owner. A plain overflow div won't catch
            // wheel packets intercepted by the conversation's virtual list.
            MessageScroller::new("test-chat", self.outer.clone(), move |i, w, cx| {
                if i != 1 {
                    return div().h(px(600.));
                }
                div().w(px(width)).child(
                    SURFACE.card.unwrap()(
                        service.clone(),
                        "demo".into(),
                        "run_start",
                        r#"{"runId":"34d77c37-5abc-4d85-8c84-436c51f73c60"}"#,
                        w,
                        cx,
                    )
                    .unwrap(),
                )
            })
            .size_full()
            .bg(color(theme::MAIN))
            .text_color(color(theme::TEXT))
        }
    }

    fn receipt_window(
        service: Service,
        cx: &mut TestAppContext,
    ) -> (
        VisualTestContext,
        Entity<LiveReceipt>,
        Entity<MessageScrollerState>,
    ) {
        let (handle, view, outer) = cx.update(|cx| {
            gpui_kit::init(cx);
            let outer = cx.new(|cx| MessageScrollerState::new(3, cx));
            let (handle, view) = gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| LiveReceipt {
                    service,
                    width: 790.,
                    outer: outer.clone(),
                })
            })
            .unwrap();
            (handle, view, outer)
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(820.), px(820.)));
        window.run_until_parked();
        window.update(|_, cx| outer.update(cx, |s, cx| s.scroll_to_item(1, cx)));
        window.run_until_parked();
        (window, view, outer)
    }

    #[gpui_kit::test]
    fn completed_history_wheel_in_chat(cx: &mut TestAppContext) {
        check_history_wheel(cx, 137);
    }

    #[gpui_kit::test]
    fn short_history_wheel_scrolls_chat(cx: &mut TestAppContext) {
        check_history_wheel(cx, 3);
    }

    fn check_history_wheel(cx: &mut TestAppContext, count: usize) {
        use gpui_kit::ScrollDelta;
        let mut report: Value = serde_json::from_str(REPORTS[0]).unwrap();
        report["run"]["projects"] = json!(["android"]);
        report["run"]["state"] = json!("passed");
        report["cases"].as_array_mut().unwrap().remove(0);
        let case = &mut report["cases"][0];
        case["stepCount"] = json!(count);
        case["trace"] = Value::Array((1..=count).map(|i| {
            json!({"stepId":i.to_string(),"title":format!("核对金额 {i}"),"durationMs":4000})
        }).collect());
        case["frames"] = Value::Array((1..=count.min(94)).map(|i| {
            json!({"stepId":i.to_string(),"id":format!("frame-{i}"),"name":"screen.png","contentType":"image/png","bytes":68,"purged":false})
        }).collect());
        let service = Arc::new(Replay {
            reports: vec![report],
            ..Default::default()
        })
        .service();
        let (mut window, view, outer) = receipt_window(service, cx);
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-actions-more", cx);
            w.render_frame(cx);
            let pos = outer.read(cx).logical_scroll_top();
            let list = "tl-actions-list";
            let first = "tl-action-android:android-case:1:1";
            let y = w.find(first).bounds().top();
            let wheel = |lines| ScrollDelta::Lines(point(0., lines));
            w.scroll(first, wheel(-1.), cx);
            if count == 3 {
                assert_ne!(outer.read(cx).logical_scroll_top(), pos);
                return;
            }
            assert_eq!(outer.read(cx).logical_scroll_top(), pos);
            let moved = w.find(first).bounds().top();
            assert!(moved < y);
            w.scroll(
                "tl-action-shot-android:android-case:5:5",
                ScrollDelta::Pixels(point(px(0.), px(-480.))),
                cx,
            );
            assert_eq!(w.find(first).bounds().top(), moved - px(480.));
            // A fixed lane header and empty padding must also route to the list.
            let bounds = w.find(list).bounds();
            for position in [
                point(bounds.center().x, bounds.top() + px(10.)),
                point(bounds.left() + px(2.), bounds.center().y),
            ] {
                let before = w.find(first).bounds().top();
                w.dispatch_event(
                    gpui_kit::PlatformInput::Scroll(gpui_kit::ScrollEvent {
                        position,
                        delta: wheel(-1.),
                        ..Default::default()
                    }),
                    cx,
                );
                w.render_frame(cx);
                assert!(w.find(first).bounds().top() < before);
                assert_eq!(outer.read(cx).logical_scroll_top(), pos);
            }
            w.scroll(list, wheel(-300.), cx);
            w.scroll(list, wheel(-1.), cx);
            assert!(w.find("tl-action-android:android-case:137:137").visible());
            assert_eq!(outer.read(cx).logical_scroll_top(), pos);
            w.scroll(list, wheel(300.), cx);
            w.scroll(list, wheel(1.), cx);
            assert_eq!(w.find(first).bounds().top(), y);
            assert_eq!(outer.read(cx).logical_scroll_top(), pos);
            view.update(cx, |s, cx| {
                s.width = 324.;
                cx.notify();
            });
            w.render_frame(cx);
            w.simulate_next_frame(cx);
            w.render_frame(cx);
            w.click(first, cx);
            let before = w.find(first).bounds().top();
            w.scroll(list, wheel(-2.), cx);
            assert!(w.find(first).bounds().top() < before);
            assert_eq!(outer.read(cx).logical_scroll_top(), pos);
            w.scroll("tl-actions", wheel(1.), cx);
            assert_ne!(outer.read(cx).logical_scroll_top(), pos);
        });
    }

    fn live_receipt() -> Arc<Replay> {
        let mut report: Value = serde_json::from_str(REPORTS[0]).unwrap();
        report["run"]["projects"] = json!(["ios", "android"]);
        report["run"]["state"] = json!("running");
        report["run"]["startedAt"] = json!(chrono::Utc::now() - chrono::Duration::seconds(67));
        report["run"]["endedAt"] = Value::Null;
        let titles = [
            "读取首单券规则",
            "新账号登录",
            "核对购物车",
            "添加优惠券",
            "结算商品金额",
            "结算首单优惠",
            "结算应付金额",
            "提交首单并核对订单实付",
            "订单实付金额",
            "后端订单金额",
            "恢复订单",
            "核对恢复结果",
        ];
        for (i, c) in report["cases"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .enumerate()
        {
            let n = 9 + i;
            c["title"] = json!("新用户首单满 50 减 10");
            c["attempts"] = json!([]);
            c["deviceLabel"] = json!(["iPhone 18 Pro", "Pixel 7"][i]);
            c["deviceKind"] = json!(["simulator", "device"][i]);
            c["result"] = if i == 0 { json!("failed") } else { Value::Null };
            c["plannedSteps"] = json!(12);
            c["stepCount"] = json!(n);
            let state = |j: usize| {
                if j < n {
                    "passed"
                } else if j > n {
                    "pending"
                } else if i == 0 {
                    "failed"
                } else {
                    "running"
                }
            };
            c["stepPlan"]=Value::Array((1..=12).map(|j|json!({"stepId":(j<=n).then(||j.to_string()),"title":titles[j-1],"state":state(j)})).collect());
            c["trace"]=Value::Array((1..=n).map(|j|json!({"stepId":j.to_string(),"title":titles[j-1],"durationMs":(state(j)!="running").then_some(if j==9 && i==0{15000}else{1400})})).collect());
            c["stepStates"] = Value::Array((1..=n).map(|j| json!(state(j))).collect());
            c["frames"]=Value::Array([2,8].iter().map(|j|json!({"stepId":j.to_string(),"id":format!("{i}-{j}"),"name":"screen.png","contentType":"image/png","bytes":68,"purged":false})).collect());
        }
        Arc::new(Replay {
            progress: Mutex::new(Some(report)),
            ..Default::default()
        })
    }
    #[gpui_kit::test]
    fn live_check_strip_keeps_results_and_geometry_until_recovery_finishes(cx: &mut TestAppContext) {
        let replay = live_receipt();
        let set = |completed: usize, done: bool| {
            let mut feed = replay.progress.lock().unwrap();
            let c = &mut feed.as_mut().unwrap()["cases"][1];
            c["stepPlanKind"] = json!("checks");
            c["result"] = if done { json!("passed") } else { Value::Null };
            for (i, check) in c["stepPlan"].as_array_mut().unwrap().iter_mut().enumerate() {
                check["state"] = if i < completed { json!("passed") } else { json!("pending") };
            }
        };
        set(9, false);
        let (mut window, _, _) = receipt_window(replay.service(), cx);
        let before = window.update(|w, cx| {
            w.render_frame(cx);
            let light = w.find("tl-light-android-9");
            assert!(light.label().unwrap().contains("用例执行中，此项待核对"));
            assert!(!w.find("tl-light-ios-9").label().unwrap().contains("执行中"));
            light.bounds()
        });
        for done in [false, true] {
            set(12, done);
            window.executor().advance_clock(Duration::from_secs(2));
            window.run_until_parked();
            window.update(|w, cx| {
                w.render_frame(cx);
                let light = w.find("tl-light-android-9");
                assert_eq!(light.bounds(), before);
                assert!(!light.label().unwrap().contains("待核对"));
                w.click("tl-light-android-9", cx);
                w.render_frame(cx);
                w.find("tl-actions-list");
                w.click("tl-actions-more", cx);
            });
        }
    }

    #[gpui_kit::test]
    fn live_lane_progress_gallery_and_nested_history(cx: &mut TestAppContext) {
        use gpui_kit::ScrollDelta;
        thread_local! { static GALLERY: std::cell::RefCell<(usize,Vec<(String,String)>)> = Default::default(); }
        let replay = live_receipt();
        let mut service = replay.service();
        service.navigate = |_, nav, _, _| {
            let Navigation::Gallery { index, images, .. } = nav else {
                panic!("expected gallery")
            };
            GALLERY.replace((
                index,
                images.into_iter().map(|i| (i.name, i.detail)).collect(),
            ));
        };
        let (mut window, view, outer) = receipt_window(service, cx);
        let first = "tl-action-ios:ios-case:1:1";
        let eighth = "tl-action-ios:ios-case:8:8";
        let failed = "tl-action-ios:ios-case:9:9";
        let android = "tl-action-android:android-case:10:10";
        let position = window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find(first).is_none());
            w.find(eighth);
            w.find(failed);
            assert!(w.try_find("tl-action-shot-ios:ios-case:9:9").is_none());
            w.click("tl-shots", cx);
            let (index, images) = GALLERY.take();
            assert_eq!((index, images.len()), (0, 4));
            assert_eq!(
                images[1],
                (
                    "iOS · 第 8 步 · 提交首单并核对订单实付".into(),
                    "iPhone 18 Pro · 模拟器".into()
                )
            );
            w.click("tl-lane-shots-android", cx);
            let (index, images) = GALLERY.take();
            assert_eq!((index, images.len()), (0, 2));
            assert!(
                images
                    .iter()
                    .all(|(name, m)| name.starts_with("Android") && m == "Pixel 7 · 真机")
            );
            w.click("tl-action-shot-ios:ios-case:8:8", cx);
            let (index, images) = GALLERY.take();
            assert_eq!((index, images.len()), (1, 4));
            w.click("tl-light-ios-11", cx);
            assert!(w.try_find("tl-actions-list").is_none());
            w.click("tl-actions-more", cx);
            w.render_frame(cx);
            w.find(first);
            let y = w.find(first).bounds().top();
            let pos = outer.read(cx).logical_scroll_top();
            for delta in [100., -200., -200., 100., 100.] {
                w.scroll("tl-actions-list", ScrollDelta::Lines(point(0., delta)), cx);
                assert_eq!(outer.read(cx).logical_scroll_top(), pos);
            }
            w.scroll(
                "tl-actions-list",
                ScrollDelta::Pixels(point(px(0.), px(-93.))),
                cx,
            );
            assert!(w.find(first).bounds().top() < y);
            w.find(first).bounds().top()
        });
        window.executor().advance_clock(Duration::from_secs(2));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            let y = w.find(first).bounds().top();
            assert_eq!(position, y);
            w.click("tl-actions-more", cx);
            w.click("tl-actions-more", cx);
            w.render_frame(cx);
            assert_eq!(w.find(first).bounds().top(), y);
            w.scroll("tl-actions-list", ScrollDelta::Lines(point(0., -200.)), cx);
        });
        let before = window.update(|w, cx| {
            w.render_frame(cx);
            w.find(android).bounds().top()
        });
        {
            let mut feed = replay.progress.lock().unwrap();
            let ios = &mut feed.as_mut().unwrap()["cases"][0];
            ios["stepCount"] = json!(10);
            ios["trace"]
                .as_array_mut()
                .unwrap()
                .push(json!({"stepId":"cleanup","title":"恢复订单","durationMs":200}));
        }
        window.executor().advance_clock(Duration::from_secs(2));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.find("tl-action-ios:ios-case:cleanup:10");
            assert_eq!(before, w.find(android).bounds().top());
            w.click(("tl-filter", 1usize), cx);
            assert!(w.try_find(android).is_none());
            w.click("tl-light-android-9", cx);
            w.simulate_next_frame(cx);
            w.render_frame(cx);
            assert!(w.try_find(first).is_none());
            assert!(w.find(android).visible());
            w.press("enter", cx);
            w.click("tl-actions-more", cx);
            view.update(cx, |s, cx| {
                s.width = 324.;
                cx.notify()
            });
            w.render_frame(cx);
            w.simulate_next_frame(cx);
            w.render_frame(cx);
            assert!(w.find("tl-light-ios-11").bounds().right() < px(335.));
            assert!(w.find("tl-lane-shots-ios").bounds().right() < px(335.));
        });
    }
    #[gpui_kit::test]
    fn scrolling_away_and_back_reuses_completed_card_and_disclosure(cx: &mut TestAppContext) {
        struct Row {
            visible: bool,
            service: Service,
            output: String,
        }
        impl Render for Row {
            fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                div().w_full().when(self.visible, |body| {
                    body.child(
                        SURFACE.card.unwrap()(
                            self.service.clone(),
                            "receipt".into(),
                            "run_start",
                            &self.output,
                            w,
                            cx,
                        )
                        .unwrap(),
                    )
                })
            }
        }
        let mut report: Value = serde_json::from_str(REPORTS[0]).unwrap();
        report["run"]["purpose"] = json!("debug");
        let output = json!({"runId":report["run"]["runId"]}).to_string();
        let replay = Arc::new(Replay {
            reports: vec![report],
            ..Default::default()
        });
        let service = replay.service();
        let (handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| Row {
                    visible: true,
                    service,
                    output,
                })
            })
            .unwrap()
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(860.), px(980.)));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-actions", cx);
            w.render_frame(cx);
            view.update(cx, |s, cx| {
                s.visible = false;
                cx.notify()
            });
            w.render_frame(cx);
            w.simulate_next_frame(cx);
            w.render_frame(cx);
            assert!(w.try_find("tl-card-open").is_none());
            view.update(cx, |s, cx| {
                s.visible = true;
                cx.notify()
            });
            w.render_frame(cx);
            w.find("tl-card-open");
            w.find("tl-history");
            w.click("tl-history", cx);
        });
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.has_active_sheet(cx));
            w.press("escape", cx);
        });
        let calls = replay.calls.lock().unwrap();
        let reads = calls
            .iter()
            .filter(|(t, _)| t == "run_report")
            .map(|(_, args)| args)
            .collect::<Vec<_>>();
        assert_eq!(reads.len(), 2);
        assert_eq!(reads[0]["card"], true);
        assert_eq!(reads[1]["historyOnly"], true);
    }

    #[gpui_kit::test]
    fn history_filters_archives_and_opens_the_selected_platform(cx: &mut TestAppContext) {
        let mut report: Value = serde_json::from_str(REPORTS[0]).unwrap();
        report["run"]["purpose"] = json!("debug");
        report["run"]["projects"] = json!(["android", "ios"]);
        let run = report["run"]["runId"].as_str().unwrap().to_owned();
        let mut archived = report.clone();
        archived["run"]["runId"] = json!(Uuid::new_v4());
        archived["run"]["archived"] = json!(true);
        let replay = Arc::new(Replay {
            reports: vec![report, archived],
            ..Default::default()
        });
        let mut service = replay.service();
        service.navigate = |_, nav, _, cx| {
            let Navigation::Page { project, route } = nav else {
                panic!("expected report")
            };
            cx.global_mut::<Opened>().0.push((project, route));
        };
        let project = service.provider.project.clone();
        let (handle, _) = cx.update(|cx| {
            gpui_kit::init(cx);
            cx.set_global(Opened::default());
            gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| Cards {
                    service,
                    run: run.clone(),
                    hide_inspection: false,
                })
            })
            .unwrap()
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(820.), px(950.)));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-history", cx)
        });
        window.run_until_parked();
        window.executor().advance_clock(Duration::from_millis(420));
        window.update(|w, cx| {
            w.render_frame(cx);
            w.simulate_next_frame(cx);
            w.render_frame(cx);
            assert!(w.try_find(("tl-debug", 1usize)).is_none());
            w.press("enter", cx);
            assert!(cx.global::<Opened>().0.is_empty());
            w.click(("tl-history-tab", 2usize), cx);
            w.render_frame(cx);
            w.click(("tl-debug", 0usize), cx);
            assert_eq!(
                cx.global::<Opened>().0,
                vec![(project, json!({"run":run,"platform":"ios"}))]
            );
        });
    }

    #[gpui_kit::test]
    fn cleaned_debug_card_keeps_summary_and_drops_stale_actions(cx: &mut TestAppContext) {
        let mut report: Value = serde_json::from_str(REPORTS[0]).unwrap();
        report["run"]["purpose"] = json!("debug");
        let run = report["run"]["runId"].as_str().unwrap().to_owned();
        let replay = Arc::new(Replay {
            reports: vec![report],
            ..Default::default()
        });
        let service = replay.service();
        let project = service.provider.project.clone();
        let (handle, _) = cx.update(|cx| {
            gpui_kit::init(cx);
            gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| Cards {
                    service,
                    run: run.clone(),
                    hide_inspection: false,
                })
            })
            .unwrap()
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.simulate_resize(gpui_kit::size(px(820.), px(950.)));
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.find("tl-card-open");
            w.find("tl-card-storage");
            *replay.archived.lock().unwrap() = true;
            cx.set_global(super::super::storage::Cleaned {
                project,
                ids: HashSet::from([run]),
            });
        });
        window.run_until_parked();
        window.update(|w, cx| {
            w.render_frame(cx);
            w.find("tl-card-storage");
            assert!(w.try_find("tl-card-open").is_none());
            assert!(w.try_find("tl-card-change").is_none());
        });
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
        let (handle, cards) = cx.update(|cx| {
            gpui_kit::init(cx);
            cx.set_global(Opened::default());
            gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| Cards {
                    service,
                    run: run.clone(),
                    hide_inspection: false,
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
        // Closing and reopening a receipt must not restore the old choice or repeat the write.
        for hidden in [true, false] {
            window.update(|w, cx| {
                cards.update(cx, |view, cx| {
                    view.hide_inspection = hidden;
                    cx.notify();
                });
                w.render_frame(cx);
                w.simulate_next_frame(cx);
                w.render_frame(cx);
                assert!(w.try_find(("tl-pj-pick", 1usize)).is_none());
            });
        }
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
                cx.new(|_| Cards {
                    service,
                    run,
                    hide_inspection: false,
                })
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

    // The list measures rows above the viewport before they are painted.
    // Entering a cold receipt by a small wheel delta must not push the
    // next message down by the height of the newly loaded screenshot.
    struct ExploreHistory(Service, Entity<MessageScrollerState>, String);
    impl Render for ExploreHistory {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let service = self.0.clone();
            let output = self.2.clone();
            MessageScroller::new("trace-chat", self.1.clone(), move |i, w, cx| match i {
                1 => div()
                    .w_full()
                    .child(
                        SURFACE.card.unwrap()(
                            service.clone(),
                            "history".into(),
                            "explore_start",
                            &output,
                            w,
                            cx,
                        )
                        .unwrap(),
                    )
                    .into_any_element(),
                2 => div()
                    .id("after-trace")
                    .test_support()
                    .h(px(160.))
                    .child("next")
                    .into_any_element(),
                _ => div().h(px(1400.)).into_any_element(),
            })
            .size_full()
        }
    }

    #[gpui_kit::test]
    fn exploration_history_scroll_keeps_next_message_in_position(cx: &mut TestAppContext) {
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
            .encode_image(&image::RgbImage::new(39, 84))
            .unwrap();
        for (width, size, legacy) in [
            (790., [390, 844], true),
            (790., [1080, 2400], false),
            (420., [390, 844], false),
        ] {
            let id = "c55c7e53-29d7-40ca-bdc2-a9a467facb21";
            let mut receipt = json!({"sessionId":id});
            if !legacy {
                receipt["screenSize"] = json!(size);
            }
            let service = Arc::new(Replay {
                trace: Mutex::new(json!({
                    "sessionId":id, "deviceName":"Fixture", "app":"example", "state":"ended",
                    "started":now_ms()-9000, "ended":now_ms(), "expires":now_ms()+9900,
                    "screenSize":size,"image":STANDARD.encode(&jpeg),
                    "actions":[{"action":"tap","label":"Continue","duration":45,"outcome":"done"}]
                })),
                ..Default::default()
            })
            .service();
            let (handle, outer) = cx.update(|cx| {
                gpui_kit::init(cx);
                let outer = cx.new(|cx| MessageScrollerState::new(4, cx));
                let (handle, _) = gpui_kit::open_window(Default::default(), cx, |_, cx| {
                    cx.new(|_| ExploreHistory(service, outer.clone(), receipt.to_string()))
                })
                .unwrap();
                (handle, outer)
            });
            let mut window = VisualTestContext::from_window(handle, cx);
            window.simulate_resize(gpui_kit::size(px(width), px(610.)));
            window.run_until_parked();
            for pass in 0..2 {
                let expected = window.update(|w, cx| {
                    outer.update(cx, |s, cx| s.scroll_to_item(2, cx));
                    w.render_frame(cx);
                    let start = w.find("after-trace").bounds().top();
                    w.scroll(
                        "after-trace",
                        gpui_kit::ScrollDelta::Pixels(point(px(0.), px(22.))),
                        cx,
                    );
                    start + px(22.)
                });
                window.run_until_parked();
                window.update(|w, cx| {
                    w.render_frame(cx);
                    w.simulate_next_frame(cx);
                    w.render_frame(cx);
                    let after = w.find("after-trace").bounds().top();
                    assert!(
                        (f32::from(after - expected)).abs() <= 2.,
                        "width {width} pass {pass} expected {expected:?} got {after:?}"
                    );
                    assert!(!outer.read(cx).is_following_tail());
                    outer.update(cx, |s, cx| s.scroll_to_end(cx));
                    w.render_frame(cx);
                });
            }
        }
    }

    #[gpui_kit::test]
    fn directory_card_reentry_keeps_the_next_row_at_the_same_height(cx: &mut TestAppContext) {
        struct History(Service, bool);
        impl Render for History {
            fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                let receipt = json!({"card":{
                    "title":"源码目录","status":{"tone":"done","text":"已记住"},
                    "dirs":(0..5).map(|i|json!({"name":format!("repo-{i}"),
                        "role":"移动端源码","detail":"main"})).collect::<Vec<_>>()
                }})
                .to_string();
                v_flex()
                    .w_full()
                    .when(self.1, |parent| {
                        parent.child(
                            SURFACE.card.unwrap()(
                                self.0.clone(),
                                "inspect".into(),
                                "project_inspect",
                                &receipt,
                                w,
                                cx,
                            )
                            .unwrap(),
                        )
                    })
                    .child(div().id("after-folders").test_support().h(px(40.)))
            }
        }
        let (handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| History(Arc::new(Replay::default()).service(), true))
            })
            .unwrap()
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        for width in [790., 420., 790.] {
            window.simulate_resize(gpui_kit::size(px(width), px(960.)));
            window.run_until_parked();
            window.update(|w, cx| {
                w.render_frame(cx);
                w.simulate_next_frame(cx);
                w.render_frame(cx);
                let original = w.find("after-folders").bounds().top();
                view.update(cx, |v, cx| {
                    v.1 = false;
                    cx.notify()
                });
                for _ in 0..3 {
                    w.render_frame(cx);
                    w.simulate_next_frame(cx);
                }
                assert!(w.find("after-folders").bounds().top() < original);
                view.update(cx, |v, cx| {
                    v.1 = true;
                    cx.notify()
                });
                w.render_frame(cx);
                assert_eq!(w.find("after-folders").bounds().top(), original);
            });
        }
    }

    struct Explore(Service, bool);
    impl Render for Explore {
        fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            if !self.1 {
                return v_flex();
            }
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
        let (handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| Explore(replay.service(), true))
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
        window.update(|w, cx| {
            w.render_frame(cx);
            w.click("tl-actions", cx);
            w.render_frame(cx);
            w.find(("tl-action", 0usize));
            view.update(cx, |view, cx| {
                view.1 = false;
                cx.notify()
            });
            w.render_frame(cx);
            w.simulate_next_frame(cx);
            w.render_frame(cx);
            assert!(w.try_find(("tl-action", 0usize)).is_none());
            view.update(cx, |view, cx| {
                view.1 = true;
                cx.notify()
            });
            w.render_frame(cx);
            w.find(("tl-action", 0usize));
        });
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
fn project_inspect_collapses_only_completed_cards_without_a_required_choice() {
    use dolina_gpui::surface::{CallState::*, CardDisplay::*, ToolCall};
    let provider = Arc::new(Replay::default()).service().provider;
    let policy = SURFACE.card_policy.unwrap();
    let display = |state, output: &str| {
        let call = ToolCall {
            method: "project_inspect",
            state,
            args: &Value::Null,
            output,
        };
        policy(
            &provider,
            call,
            &mut std::iter::empty(),
            &mut std::iter::empty(),
        )
    };
    let receipt = json!({"card":{
        "title":"项目", "status":{"tone":"done","text":"已记住"},
        "dirs":[{"name":"app","role":"Android","detail":"main"}]
    }});
    for output in [
        receipt.to_string(),
        json!({"structuredContent":receipt}).to_string(),
        json!({"content":[{"type":"text","text":receipt.to_string()}]}).to_string(),
    ] {
        assert_eq!(display(Done, &output), Inline);
        for state in [Pending, Running, Failed] {
            assert_eq!(display(state, &output), Default);
        }
    }
    let mut split = json!({"card":{
        "title":"项目", "status":{"tone":"done","text":"已记住"},
        "rows":[{"label":"业务源码","text":"app"}],
        "action":{"kind":"pickDirectory","tool":"source_bind","label":"换目录…","primary":false}
    }});
    assert_eq!(display(Done, &split.to_string()), Inline);
    split["card"]["action"]["primary"] = json!(true);
    assert_eq!(display(Done, &split.to_string()), Append);

    let mut choice = receipt.clone();
    choice["card"]["dirs"][0]["action"] =
        json!({"kind":"call","tool":"source_bind","label":"用于 Android"});
    assert_eq!(display(Done, &choice.to_string()), Append);
    let mut pending = receipt.clone();
    pending["card"]["status"] = json!({"tone":"pending","text":"测试分支待确认"});
    let conflicting = json!({
        "structuredContent":pending,
        "content":[{"type":"text","text":receipt.to_string()}]
    });
    assert_eq!(display(Done, &conflicting.to_string()), Append);
    let error = json!({"isError":true,"structuredContent":receipt});
    assert_eq!(display(Done, &error.to_string()), Append);
    assert_eq!(
        display(Done, r#"{"card":{"status":{"tone":"done"}}}"#),
        Append
    );
    assert_eq!(display(Done, "invalid"), Append);
}

#[test]
fn routine_status_uses_only_its_matching_run_card() {
    use dolina_gpui::surface::{CallState::*, CardDisplay::*, ToolCall};
    let provider = Arc::new(Replay::default()).service().provider;
    fn policy<'a>(
        provider: &Provider,
        call: dolina_gpui::surface::ToolCall<'a>,
        previous: &mut dyn Iterator<Item = dolina_gpui::surface::ToolCall<'a>>,
    ) -> dolina_gpui::surface::CardDisplay {
        SURFACE.card_policy.unwrap()(provider, call, previous, &mut std::iter::empty())
    }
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

#[test]
fn write_case_draft_references_the_bundled_test_task() {
    let page: Value = serde_json::from_str(include_str!("test-reports.json")).unwrap();
    let plugin: Value = serde_json::from_str(PACKAGE).unwrap();
    let alias = page["writePrompt"]
        .as_str()
        .unwrap()
        .strip_prefix('/')
        .unwrap();
    let command = plugin["contributes"]["slashCommands"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == alias)
        .unwrap();
    let task = &command["session"];
    assert_eq!(task["server"], page["server"]);
    assert_eq!(task["skill"], "testlab");
    assert_eq!(task["scope"], "tests");
    assert!(include_str!("../../../packages/plugin/skills/testlab/SKILL.md").contains("业务工程"));
}

#[test]
fn only_finished_debug_receipts_in_the_same_series_roll_up() {
    use dolina_gpui::surface::{CallState::*, CardDisplay::*, ToolCall};
    let provider = Arc::new(Replay::default()).service().provider;
    let policy = SURFACE.card_policy.unwrap();
    let id = Uuid::new_v4().to_string();
    let next_id = Uuid::new_v4().to_string();
    let a = json!({"runId":id,"purpose":"debug","series":"a"}).to_string();
    let b = json!({"runId":next_id,"purpose":"debug","series":"a"}).to_string();
    let spec = json!({"runId":id});
    let first = ToolCall {
        method: "run_start",
        state: Done,
        args: &Value::Null,
        output: &a,
    };
    let second = ToolCall {
        output: &b,
        ..first
    };
    let finished = ToolCall {
        method: "run_status",
        state: Done,
        args: &spec,
        output: r#"{"state":"failed"}"#,
    };
    let empty = || std::iter::empty();
    assert_eq!(
        policy(&provider, first, &mut empty(), &mut [second].into_iter()),
        Replace
    );
    assert_eq!(
        policy(
            &provider,
            first,
            &mut empty(),
            &mut [finished, second].into_iter()
        ),
        Covered
    );
    for bad in [
        b.replace("debug", "regression"),
        b.replace("\"a\"", "\"x\""),
    ] {
        assert_eq!(
            policy(
                &provider,
                first,
                &mut empty(),
                &mut [
                    finished,
                    ToolCall {
                        output: &bad,
                        ..second
                    }
                ]
                .into_iter()
            ),
            Replace
        );
    }
    let large = json!({"structuredContent":{"runId":id,"run":{"state":"passed"},"events":vec![json!({"x":2}); 10000]},"content":[{"type":"text","text":"ignored"}]}).to_string();
    for (output, completed) in [
        (large, true),
        (json!({"run":{"state":"passed"}}).to_string(), true),
        (json!({"content":[{"type":"text","text":r#"{"state":"passed"}"#}]}).to_string(), true),
        (json!({"structuredContent":{"runId":next_id,"state":"passed"}}).to_string(), false),
        (json!({"isError":true,"state":"passed"}).to_string(), false),
        (json!({"state":"running","run":{"state":"passed"}}).to_string(), false),
        (r#"{"state":"passed","events":["#.to_string(), false),
    ] {
        let report = ToolCall { method: "run_report", output: &output, ..finished };
        let folded = policy(&provider, second, &mut [report, first].into_iter(), &mut empty());
        assert_eq!(matches!(folded, Group(_)), completed);
        assert_eq!(policy(&provider, second, &mut [first, report].into_iter(), &mut empty()), Replace);
        assert_eq!(policy(&provider, first, &mut empty(), &mut [report, second].into_iter()) == Covered, completed);
    }
    let Group(group) = policy(
        &provider,
        second,
        &mut [finished, first].into_iter(),
        &mut empty(),
    ) else {
        panic!("missing series")
    };
    assert_eq!(
        run_card::payload(&group).unwrap()["history"],
        json!([next_id, id])
    );
}
