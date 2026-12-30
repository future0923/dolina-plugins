//! Run the existing Worker unchanged and the linked Rust adapter against the
//! very same HTTP transcripts. Neither implementation can issue network I/O.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use dolina_plugin_sdk::tasks::{Error, Request, Response, Transport};
use dolina_zentao::ADAPTER;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    env,
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
};

const PREFIX: &str = "/lab/site/";
const LOGIN: &str = "/lab/site/user-login.html";

fn get(path: &str, payload: Value) -> Value {
    json!({"method":"GET","path":path,"body":{"status":"success","data":payload.to_string()}})
}
fn session() -> Vec<Value> {
    vec![
        json!({"method":"GET","path":"api-getsessionid.json","body":{"sessionName":"sid","sessionID":"initial-id-123"}}),
        json!({"method":"GET","path":"user-refreshRandom.html","body":"12345"}),
        json!({"method":"POST","path":"user-login.html","body":{"result":"success"}}),
    ]
}

struct Site {
    trace: VecDeque<Value>,
    cookie: Option<&'static str>,
    writes: usize,
    writable: bool,
}

impl Transport for Site {
    fn base_path(&self) -> &str {
        LOGIN
    }
    fn account(&self) -> &str {
        "tester"
    }
    fn secret(&self) -> &str {
        "fixture"
    }
    fn allow_write(&self) -> bool {
        self.writable
    }
    fn write_id(&self) -> &str {
        if self.writable { "42" } else { "" }
    }
    fn local(&self) -> bool {
        false
    }
    fn send(&mut self, req: Request<'_>) -> Result<Response, Error> {
        let step = self.trace.pop_front().expect("extra native request");
        assert_eq!(req.path.strip_prefix(PREFIX), step["path"].as_str());
        assert!(req.cookie == self.cookie, "unexpected session");
        assert_eq!(req.form.is_some(), step["method"] == "POST");
        assert_eq!(req.image, step["image"].is_string());
        let mut response = Response {
            status: step["status"].as_u64().unwrap_or(200) as u16,
            ..Default::default()
        };
        match step["path"].as_str().unwrap() {
            "api-getsessionid.json" => self.cookie = Some("sid=initial-id-123"),
            "user-login.html" => {
                self.cookie = Some("sid=rotated-id-123");
                response
                    .cookies
                    .push("sid=rotated-id-123; Path=/lab/site/; HttpOnly".into());
            }
            _ => {
                if let Some(form) = req.form {
                    self.writes += 1;
                    if let Some(fields) = step["fields"].as_object() {
                        for (key, expected) in fields {
                            let actual = form
                                .iter()
                                .filter(|(k, _)| k == key)
                                .map(|(_, v)| v)
                                .collect::<Vec<_>>();
                            assert_eq!(&json!(actual), expected);
                        }
                    }
                    assert!(
                        form.iter()
                            .any(|(k, v)| k == "comment" && v == "确认&lt;修复&gt;")
                    );
                }
            }
        }
        if step["drop"] == true {
            return Err(Error::Network);
        }
        if let Some(image) = step["image"].as_str() {
            response.body = STANDARD.decode(image).unwrap();
            response.content_type = "image/png".into();
        } else {
            response.body = match &step["body"] {
                Value::String(s) => s.as_bytes().to_vec(),
                v => serde_json::to_vec(v).unwrap(),
            };
        }
        assert!(response.body.len() <= req.limit);
        Ok(response)
    }
}

fn replay(trace: Vec<Value>, calls: &[(&str, Value)], expected_writes: usize) -> Vec<Value> {
    let mut child = Command::new("node")
        .env_clear()
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .env("PATH", env::var_os("PATH").unwrap())
        .envs(["SystemRoot", "TEMP", "TMP"].into_iter().filter_map(|k| env::var_os(k).map(|v| (k, v))))
        .env("REPLAY_RESPONSES", serde_json::to_string(&trace).unwrap())
        .args(["--import", "./tests/offline-fetch.mjs", "./tests/legacy-worker/main.mjs"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("Node 24+ and local Worker");
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut sequence = 0;
    let mut rpc = |method: &str, params: Value| {
        let id = sequence;
        sequence += 1;
        writeln!(
            input,
            "{}",
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
        )
        .unwrap();
        let frame: Value =
            serde_json::from_str(&output.next().expect("unexpected Worker exit").unwrap()).unwrap();
        assert_eq!(frame["id"], id);
        frame
    };
    let init = rpc("initialize", json!({"protocolVersion":1,"api":"1.9"}));
    assert_eq!(init["result"]["protocolVersion"], 1);
    let mut site = Site {
        trace: trace.into(),
        cookie: None,
        writes: 0,
        writable: expected_writes != 0,
    };
    let mut native = (ADAPTER.create)();
    let mut output = Vec::new();
    for (method, task) in calls {
        let frame = rpc(
            method,
            json!({"source":"zentao","task":task,
                "connection":{"url":"https://fixture.invalid/lab/site/user-login.html","account":site.account(),
                    "secret":site.secret(),"allowWrite":site.allow_write(),"writeBug":site.write_id()}
            }),
        );
        let result = native.dispatch(&mut site, method, task);
        if !frame["error"].is_null() {
            assert_eq!(*method, "tasks.write");
            assert_eq!(frame["error"]["message"], "handler_failed");
            assert_eq!(result, Err(Error::Unknown));
            output.push(Value::Null);
        } else {
            let value = result.unwrap();
            assert_eq!(value, frame["result"], "different response for {method}");
            output.push(value);
        }
    }
    drop(input);
    assert!(
        child.wait().unwrap().success(),
        "Worker did not consume exactly the expected trace"
    );
    assert!(site.trace.is_empty());
    assert_eq!(site.writes, expected_writes);
    output
}

#[test]
fn inbox_keeps_resolved_bugs_only_when_still_assigned() {
    let mut trace = session();
    trace.extend([
        get(
            "my-work-bug-assignedTo-0-id_desc-0-50-1.json",
            json!({"bugs":[
                {"id":1,"status":"resolved","assignedTo":{"account":"tester"}},
                {"id":2,"status":"resolved","assignedTo":"someone-else"},
                {"id":3,"status":"closed","assignedTo":"tester"},
                {"id":1,"status":"resolved","assignedTo":"tester"}
            ]}),
        ),
        get(
            "my-work-task-assignedTo-0-id_desc-0-50-1.json",
            json!({"tasks":[{"id":4,"status":"resolved","assignedTo":"tester"}]}),
        ),
        get(
            "my-work-story-assignedTo-0-id_desc-0-50-1.json",
            json!({"stories":[{"id":5,"status":"resolved","assignedTo":"tester"}]}),
        ),
    ]);
    let results = replay(trace, &[("tasks.list", Value::Null)], 0);
    let items = results[0].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], "1");
    assert_eq!(items[0]["kind"], "bug");
    assert_eq!(items[0]["status"], "已解决");
}

#[test]
fn same_site_same_number_read_parity() {
    let mut trace = session();
    let bug = json!({"id":42,"title":"<b>问题</b>","status":"active","severity":"2","assignedTo":{"account":"tester"},
        "lastEditedDate":"2026-12-01","steps":"<p>[步骤]打开记录</p><p>【结果】等待</p>","unknown":{"private":true},
        "files":[{"id":27,"title":"截图.png","url":"https://other.invalid/"}]});
    let task = json!({"id":"42","name":"任务","status":"closed","assignedTo":"closed","deadline":null,"estimate":0,"left":2});
    let story = json!({"id":42,"title":"需求","type":"story","status":"active","spec":"描述","verify":"<p>验收</p>"});
    let detail = json!({"bug":bug,"users":{"tester":"验收员"},"actions":[{"actor":"tester","action":"commented","comment":"说明"}]});
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
    trace.extend([
        get(
            "my-work-bug-assignedTo-0-id_desc-0-50-1.json",
            json!({"bugs":{"42":bug}}),
        ),
        get(
            "my-work-task-assignedTo-0-id_desc-0-50-1.json",
            json!({"tasks":[task]}),
        ),
        get(
            "my-work-story-assignedTo-0-id_desc-0-50-1.json",
            json!({"stories":[story]}),
        ),
        get("bug-view-42.json", detail.clone()),
        get("task-view-42.json", json!({"task":task})),
        get("story-view-42.json", json!({"story":story})),
        json!({"method":"GET","path":"bug-view-44.json","status":403,"body":{}}),
        json!({"method":"GET","path":"task-view-44.json","status":404,"body":{}}),
        get("story-view-44.json", json!({"story":null})),
        get("bug-view-42.json", detail.clone()),
        get(
            "bug-resolve-42.json",
            json!({"builds":{"trunk":"主干"},"assignedTo":"tester"}),
        ),
        get("bug-view-42.json", detail),
        json!({"method":"GET","path":"file-read-27.html","image":png}),
    ]);
    let results = replay(
        trace,
        &[
            ("tasks.list", Value::Null),
            (
                "tasks.lookup",
                json!({"id":"42","kinds":["bug","task","story"]}),
            ),
            (
                "tasks.lookup",
                json!({"id":"44","kinds":["bug","task","story"]}),
            ),
            ("tasks.get", json!({"id":"42","kind":"bug"})),
            ("tasks.image", json!({"id":"42","kind":"bug","image":"27"})),
        ],
        0,
    );
    assert_eq!(results[0].as_array().unwrap().len(), 1);
    assert_eq!(results[1][2]["sections"][1][1], "验收");
    assert_eq!(
        results[2],
        json!([{"issue":"denied"},{"issue":"missing"},{"issue":"missing"}])
    );
    assert_eq!(results[3]["path"], "/lab/site/bug-view-42.html");
    assert_eq!(results[4]["data"], png);
    assert!(!json!(results).to_string().contains("private"));
}

#[test]
fn one_bug_lost_post_receipt_is_checked_once_without_a_second_post() {
    let bug = json!({"id":42,"title":"问题","status":"active","lastEditedDate":"today"});
    let draft = json!({"id":"42","kind":"bug","status":"激活","updated":"today","history":[],"operation":"comment","note":"确认<修复>"});
    for actor in ["tester", "different"] {
        let mut trace = session();
        trace.extend([
            get("bug-view-42.json",json!({"bug":bug,"actions":[]})),
            json!({"method":"POST","path":"action-comment-bug-42.json","drop":true}),
            get("bug-view-42.json",json!({"bug":bug,"actions":[{"id":300,"action":"commented","actor":actor,"comment":"确认&lt;修复&gt;"}]})),
        ]);
        let output = replay(trace, &[("tasks.write", draft.clone())], 1);
        if actor == "tester" {
            assert_eq!(output[0], json!({"applied":true}));
        } else {
            assert_eq!(output[0], Value::Null);
        }
    }
}

#[test]
fn resolve_and_activate_share_the_reviewed_fields_and_recheck_results() {
    let open = json!({"id":42,"title":"问题","status":"active","lastEditedDate":"before"});
    let fixed = json!({"id":42,"title":"问题","status":"resolved","lastEditedDate":"after","openedBuild":"8,9","resolvedBy":"developer"});
    let choices =
        json!({"builds":{"trunk":"主干","8":"0.9.1"},"assignedTo":{"account":"reporter"}});
    let actions =
        json!([{"id":100,"action":"resolved","actor":"tester","comment":"确认&lt;修复&gt;"}]);
    let mut trace = session();
    trace.extend([
        get("bug-view-42.json",json!({"bug":open})),
        get("bug-resolve-42.json",choices.clone()),
        get("bug-view-42.json",json!({"bug":open})),
        get("bug-resolve-42.json",choices),
        json!({"method":"POST","path":"bug-resolve-42.json","body":{"result":"success"},"fields":{
            "assignedTo":["reporter"],"resolution":["duplicate"],"duplicateBug":["43"],"resolvedBuild":["8"]}}),
        get("bug-view-42.json",json!({"bug":fixed,"actions":actions})),
        get("bug-view-42.json",json!({"bug":fixed,"actions":actions})),
        json!({"method":"POST","path":"bug-activate-42.json","body":{"result":"success"},"fields":{
            "assignedTo":["developer"],"openedBuild[]":["8","9"]}}),
        get("bug-view-42.json",json!({"bug":open,"actions":[{"id":101,"action":"activated","actor":"tester","comment":"确认&lt;修复&gt;"}]})),
    ]);
    let results = replay(
        trace,
        &[
            ("tasks.get", json!({"kind":"bug","id":"42"})),
            (
                "tasks.write",
                json!({"kind":"bug","id":"42","operation":"resolve","note":"确认<修复>","status":"激活","updated":"before","history":[],"assignedTo":"reporter","resolution":"duplicate","duplicate":"43","build":"8"}),
            ),
            (
                "tasks.write",
                json!({"kind":"bug","id":"42","operation":"activate","note":"确认<修复>","status":"已解决","updated":"after","history":["tester · resolved · 确认<修复>"]}),
            ),
        ],
        2,
    );
    assert_eq!(results[0]["resolve"]["assignedTo"], "reporter");
    assert_eq!(
        results[1..],
        [json!({"applied":true}), json!({"applied":true})]
    );
}
