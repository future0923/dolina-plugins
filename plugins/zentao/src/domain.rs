//! Translate only declared task fields. Unknown server data and attachment
//! URLs never cross the adapter boundary or select an HTTP target.
use crate::{Client, writeback};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use dolina_plugin_sdk::tasks::Error;
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::LazyLock};

const KINDS: [&str; 3] = ["bug", "task", "story"];
const MAX_IMAGE: usize = 2 * 1024 * 1024;
type Reply = Result<Value, Error>;

pub(crate) fn valid_id(id: &str) -> bool {
    (1..=10).contains(&id.len()) && !id.starts_with('0') && id.bytes().all(|b| b.is_ascii_digit())
}

pub(crate) fn text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

pub(crate) fn bounded(s: &str, max: usize) -> &str {
    &s[..s.floor_char_boundary(s.len().min(max))]
}

pub(crate) fn identity(value: &Value) -> &str {
    value
        .as_str()
        .or_else(|| value["account"].as_str())
        .unwrap_or_default()
}

fn person(value: &Value) -> &str {
    value["realname"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| identity(value))
}

fn named<'a>(payload: &'a Value, value: &'a Value) -> &'a str {
    let name = person(&payload["users"][identity(value)]);
    if name.is_empty() { person(value) } else { name }
}

fn clean_date(v: &Value) -> &str {
    v.as_str()
        .filter(|s| !s.starts_with("0000-"))
        .unwrap_or_default()
}

fn first<'a>(items: &[&'a Value]) -> &'a Value {
    items
        .iter()
        .copied()
        .find(|x| !x.is_null() && *x != "" && *x != false)
        .unwrap_or(&Value::Null)
}

// Keep the Worker's Object.entries order, including numbered build
// choices preceding named keys such as "trunk".
pub(crate) fn entries(map: &serde_json::Map<String, Value>) -> Vec<(&str, &Value)> {
    let mut entries = map.iter().map(|(k, v)| (k.as_str(), v)).collect::<Vec<_>>();
    entries.sort_by_key(|(key, _)| {
        if *key == "0" {
            0
        } else if valid_id(key) {
            key.parse::<u32>().unwrap_or(u32::MAX)
        } else {
            u32::MAX
        }
    });
    entries
}

pub(crate) fn rows(v: &Value) -> Vec<&Value> {
    match v {
        Value::Array(arr) => arr.iter().collect(),
        Value::Object(obj) => entries(obj).into_iter().map(|(_, v)| v).collect(),
        _ => vec![],
    }
}

pub(crate) fn plain(s: &str) -> String {
    static BREAK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)<(br\b[^>]*|/p|/div|/li|/tr)>").unwrap());
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]*>").unwrap());
    let spaced = BREAK.replace_all(s, "\n");
    TAG.replace_all(&spaced, "")
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
        .trim()
        .to_string()
}

fn status(value: &Value) -> &str {
    match value.as_str().unwrap_or("未知") {
        "active" => "激活",
        "resolved" => "已解决",
        "closed" => "已关闭",
        "wait" => "待处理",
        "doing" => "进行中",
        "done" => "已完成",
        "cancel" => "已取消",
        "draft" => "草稿",
        "reviewing" => "评审中",
        other => other,
    }
}

pub(crate) fn resolution(key: &str) -> Option<&'static str> {
    Some(match key {
        "fixed" => "已解决",
        "bydesign" => "设计如此",
        "duplicate" => "重复",
        "notrepro" => "无法重现",
        "postponed" => "延期",
        "willnotfix" => "不予解决",
        _ => return None,
    })
}

fn brief(kind: &str, id: &str, record: &Value) -> Value {
    let title = plain(&text(first(&[&record["title"], &record["name"]])));
    let updated = ["lastEditedDate", "assignedDate", "openedDate"]
        .iter()
        .map(|&key| clean_date(&record[key]))
        .find(|s| !s.is_empty())
        .unwrap_or_default();
    let raw = text(&record["severity"]);
    let severity = if kind != "bug" {
        ""
    } else {
        match raw.as_str() {
            "1" => "致命",
            "2" => "严重",
            "3" => "一般",
            "4" => "轻微",
            other => other,
        }
    };
    json!({
        "id":id, "kind":kind, "title":bounded(if title.is_empty(){id}else{&title},512),
        "status":bounded(status(&record["status"]),96), "updated":bounded(updated,96),
        "severity":bounded(severity,96), "path":format!("{kind}-view-{id}.html")
    })
}

fn other_story(kind: &str, r: &Value) -> bool {
    kind == "story"
        && r["type"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s != "story")
}

fn list(client: &mut dyn Client) -> Reply {
    let mut result = Vec::new();
    for (kind, key) in KINDS.into_iter().zip(["bugs", "tasks", "stories"]) {
        let mut seen = HashSet::new();
        let start = result.len();
        for page in 1..=4 {
            let payload = client.get(&format!(
                "my-work-{kind}-assignedTo-0-id_desc-0-50-{page}.json"
            ))?;
            let collection = &payload[key];
            if !collection.is_object() && !collection.is_array() {
                return Err(Error::Service);
            }
            let entries = rows(collection);
            let previous = seen.len();
            for record in &entries {
                let id = text(&record["id"]);
                if !valid_id(&id)
                    || !seen.insert(id.clone())
                    || identity(&record["assignedTo"]) != client.account()
                    || matches!(
                        record["status"].as_str(),
                        Some("closed" | "done" | "cancel")
                    )
                    // Resolved bugs can still be assigned to the reporter for verification.
                    || (kind != "bug" && record["status"] == "resolved")
                    || other_story(kind, record)
                {
                    continue;
                }
                result.push(brief(kind, &id, record));
                if result.len() - start == 100 {
                    break;
                }
            }
            if entries.len() < 50 || previous == seen.len() || result.len() - start == 100 {
                break;
            }
        }
    }
    result.sort_by(|a, b| b["updated"].as_str().cmp(&a["updated"].as_str()));
    Ok(Value::Array(result))
}

fn screenshots(files: &Value) -> Vec<Value> {
    let mut seen = HashSet::new();
    rows(files)
        .into_iter()
        .filter_map(|file| {
            let id = text(&file["id"]);
            let name = text(first(&[&file["title"], &file["name"]]));
            let ext = file["extension"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| name.rsplit('.').next())?
                .to_ascii_lowercase();
            if !valid_id(&id)
                || !matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp")
                || text(&file["size"]).parse::<f64>().unwrap_or(0.0) > MAX_IMAGE as f64
                || !seen.insert(id.clone())
            {
                return None;
            }
            let name = plain(&name).replace(char::is_control, " ");
            let name = name.trim();
            Some(json!({"id":id,"name":if name.is_empty(){"截图"}else{bounded(name,160)}}))
        })
        .take(4)
        .collect()
}

type Fields = Vec<(&'static str, String)>;
fn join(parts: &[&str]) -> String {
    parts
        .iter()
        .copied()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

fn fields(kind: &str, p: &Value, r: &Value, severity: &str) -> Fields {
    let mut fields = Fields::new();
    let mut add = |label, value: &str| {
        if !value.is_empty() {
            fields.push((label, bounded(value, 256).into()));
        }
    };
    if r["status"] == "closed" {
        let key = text(&r["resolution"]);
        let name = text(&r["resolutionName"]);
        add(
            "关闭信息",
            &join(&[
                named(p, &r["closedBy"]),
                clean_date(&r["closedDate"]),
                if name.is_empty() {
                    resolution(&key).unwrap_or(&key)
                } else {
                    &name
                },
            ]),
        );
    }
    if kind != "task" {
        add(
            "产品",
            &text(first(&[
                &r["productName"],
                &p["product"]["name"],
                &r["product"],
            ])),
        );
    }
    match kind {
        "bug" => {
            add("严重程度", severity);
            let raw = text(&r["type"]);
            let typ = match raw.as_str() {
                "codeerror" => "代码错误",
                "config" => "配置相关",
                "install" => "安装部署",
                "security" => "安全相关",
                "performance" => "性能问题",
                "designdefect" => "设计缺陷",
                other => other,
            };
            add(
                "Bug 类型",
                r["typeName"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(typ),
            );
            let builds = &r["openedBuild"];
            if let Some(items) = builds.as_array() {
                add(
                    "影响版本",
                    &items.iter().map(person).collect::<Vec<_>>().join("、"),
                );
            } else {
                add("影响版本", person(builds));
            }
        }
        "task" => {
            add(
                "所属执行",
                &text(first(&[
                    &r["executionName"],
                    &p["execution"]["name"],
                    &r["execution"],
                ])),
            );
            add("任务类型", &text(first(&[&r["typeName"], &r["type"]])));
            let hours = [("预计", "estimate"), ("消耗", "consumed"), ("剩余", "left")]
                .iter()
                .filter(|&&(_, key)| !r[key].is_null())
                .map(|&(label, key)| format!("{label} {}h", text(&r[key])))
                .collect::<Vec<_>>()
                .join(" · ");
            add("工时", &hours);
            add("截止", clean_date(&r["deadline"]));
        }
        _ => {
            add("来源", &text(first(&[&r["sourceName"], &r["source"]])));
            add("阶段", &text(first(&[&r["stageName"], &r["stage"]])));
            add("预计", &text(&r["estimate"]));
        }
    }
    let module = first(&[
        &r["moduleName"],
        &p["bugModule"]["name"],
        &p["taskModule"]["name"],
        &p["storyModule"]["name"],
        &r["module"],
    ]);
    add("模块", person(module));
    add("优先级", &text(&r["pri"]));
    add(
        "创建",
        &join(&[named(p, &r["openedBy"]), &text(&r["openedDate"])]),
    );
    if r["assignedTo"] != "closed" {
        add("指派给", named(p, &r["assignedTo"]));
    }
    fields
}

fn sections(kind: &str, p: &Value, r: &Value) -> Fields {
    static HEADING: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)^[\t ]*[\[【](步骤|结果|期望)[\]】][\t ]*").unwrap());
    let mut parts = Fields::new();
    if kind == "bug" {
        let steps = plain(&text(first(&[&p["steps"], &p["description"], &r["steps"]])));
        let mut markers = HEADING.captures_iter(&steps).peekable();
        if markers
            .peek()
            .is_some_and(|m| m.get(0).unwrap().start() == 0)
        {
            while let Some(m) = markers.next() {
                let from = m.get(0).unwrap().end();
                let to = markers
                    .peek()
                    .map_or(steps.len(), |x| x.get(0).unwrap().start());
                let label = match &m[1] {
                    "步骤" => "重现步骤",
                    "结果" => "结果",
                    _ => "期望",
                };
                let body = steps[from..to].trim();
                if !body.is_empty() {
                    parts.push((label, bounded(body, 8192).into()));
                }
                if parts.len() == 12 {
                    break;
                }
            }
        } else if !steps.is_empty() {
            parts.push(("重现步骤", bounded(&steps, 8192).into()));
        }
    }
    if parts.is_empty() {
        let body = plain(&text(first(&[
            &p["description"],
            &r["desc"],
            &p["spec"],
            &r["spec"],
        ])));
        if !body.is_empty() {
            parts.push(("描述", bounded(&body, 8192).into()));
        }
    }
    if kind == "story" {
        let verify = plain(&text(first(&[&p["verify"], &r["verify"]])));
        if !verify.is_empty() {
            parts.push(("验收标准", bounded(&verify, 8192).into()));
        }
    }
    parts
}

fn history(p: &Value, r: &Value) -> Vec<String> {
    let mut actions = rows(first(&[&p["actions"], &r["actions"]]));
    actions.retain(|a| a.is_object());
    actions.sort_by(|a, b| b["date"].as_str().cmp(&a["date"].as_str()));
    actions
        .into_iter()
        .take(10)
        .map(|a| {
            let summary = join(&[
                &text(&a["date"]),
                named(p, &a["actor"]),
                &text(&a["action"]),
                &plain(&text(&a["comment"])),
            ]);
            bounded(&summary, 1024).into()
        })
        .collect()
}

pub(crate) fn normalize_detail(p: &Value, kind: &str, id: &str, base: &str) -> Reply {
    let r = p.get(kind).ok_or(Error::Service)?;
    if r.is_null() {
        return Err(Error::Missing);
    }
    if !r.is_object() {
        return Err(Error::Service);
    }
    if text(&r["id"]) != id || other_story(kind, r) {
        return Err(Error::Missing);
    }
    let mut task = brief(kind, id, r);
    task["path"] = json!(format!("{base}{kind}-view-{id}.html"));
    task["fields"] = json!(fields(
        kind,
        p,
        r,
        task["severity"].as_str().unwrap_or_default()
    ));
    task["sections"] = json!(sections(kind, p, r));
    task["history"] = json!(history(p, r));
    task["screenshots"] = json!(screenshots(first(&[&p["files"], &r["files"]])));
    Ok(task)
}

fn detail(client: &mut dyn Client, kind: &str, id: &str) -> Reply {
    let p = client.get(&format!("{kind}-view-{id}.json"))?;
    normalize_detail(&p, kind, id, client.base_path())
}

fn kind(v: &Value) -> Result<&str, Error> {
    v.as_str()
        .filter(|k| KINDS.contains(k))
        .ok_or(Error::Invalid)
}

fn lookup(client: &mut dyn Client, task: &Value, id: &str) -> Reply {
    let kinds = task["kinds"]
        .as_array()
        .filter(|a| (1..=3).contains(&a.len()))
        .ok_or(Error::Invalid)?;
    let mut seen = HashSet::new();
    let kinds = kinds.iter().map(kind).collect::<Result<Vec<_>, _>>()?;
    if !kinds.iter().all(|k| seen.insert(k)) {
        return Err(Error::Invalid);
    }
    let mut result = Vec::new();
    for k in kinds {
        result.push(match detail(client, k, id) {
            Ok(task) => task,
            Err(Error::Denied) => json!({"issue":"denied"}),
            Err(Error::Missing) => json!({"issue":"missing"}),
            Err(Error::Service | Error::Unknown | Error::Invalid) => json!({"issue":"unknown"}),
            Err(err) => return Err(err),
        });
    }
    Ok(Value::Array(result))
}

fn image(client: &mut dyn Client, kind: &str, id: &str, image: &str) -> Reply {
    let task = detail(client, kind, id)?;
    if !task["screenshots"]
        .as_array()
        .is_some_and(|files| files.iter().any(|file| file["id"] == image))
    {
        return Err(Error::Denied);
    }
    let (mime, bytes) = client.image(&format!("file-read-{image}.html"))?;
    let mime = mime
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if bytes.is_empty()
        || bytes.len() > MAX_IMAGE
        || !matches!(
            mime.as_str(),
            "image/png" | "image/jpeg" | "image/webp" | "application/octet-stream"
        )
    {
        return Err(Error::Invalid);
    }
    Ok(json!({"data":STANDARD.encode(bytes)}))
}

pub(crate) fn dispatch(client: &mut dyn Client, method: &str, task: &Value) -> Reply {
    if method == "tasks.list" {
        return list(client);
    }
    let id = task["id"]
        .as_str()
        .filter(|s| valid_id(s))
        .ok_or(Error::Invalid)?;
    if method == "tasks.lookup" {
        return lookup(client, task, id);
    }
    let kind = kind(&task["kind"])?;
    match method {
        "tasks.get" => {
            let mut detail = detail(client, kind, id)?;
            if kind == "bug" {
                writeback::resolve_options(client, id, &mut detail)?;
            }
            Ok(detail)
        }
        "tasks.image" => image(
            client,
            kind,
            id,
            task["image"]
                .as_str()
                .filter(|s| valid_id(s))
                .ok_or(Error::Invalid)?,
        ),
        "tasks.write" if kind == "bug" => writeback::commit(client, id, task),
        _ => Err(Error::Invalid),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dolina_plugin_api::tasks::{Kind, decode_detail, decode_list};
    use std::collections::VecDeque;

    #[derive(Default)]
    struct Site {
        write_id: Option<&'static str>,
        reads: VecDeque<(&'static str, Reply)>,
        images: Vec<String>,
        posts: Vec<(String, Vec<(String, String)>)>,
        reply: Option<Reply>,
    }

    impl Client for Site {
        fn account(&self) -> &str {
            "qa"
        }
        fn allow_write(&self) -> bool {
            self.write_id.is_some()
        }
        fn write_id(&self) -> &str {
            self.write_id.unwrap_or_default()
        }
        fn base_path(&self) -> &str {
            "/zentao/"
        }
        fn get(&mut self, path: &str) -> Reply {
            let (expected, reply) = self.reads.pop_front().expect("unexpected read");
            assert_eq!(path, expected);
            reply
        }
        fn image(&mut self, path: &str) -> Result<(String, Vec<u8>), Error> {
            self.images.push(path.to_string());
            Ok((
                "image/png; charset=binary".into(),
                b"\x89PNG\r\n\x1a\n".to_vec(),
            ))
        }
        fn submit(&mut self, path: &str, form: &[(String, String)]) -> Reply {
            self.posts.push((path.to_owned(), form.to_vec()));
            self.reply
                .take()
                .expect("unapproved or repeated submission")
        }
    }

    #[test]
    fn list_keeps_my_open_work_only_and_stops_at_a_repeated_page() {
        let full = vec![
            json!({"id":42,"assignedTo":{"account":"qa"},"title":"<b>Bug</b>", "severity":2,"status":"active"});
            50
        ];
        let mut site = Site::default();
        for page in [
            "my-work-bug-assignedTo-0-id_desc-0-50-1.json",
            "my-work-bug-assignedTo-0-id_desc-0-50-2.json",
        ] {
            site.reads.push_back((page, Ok(json!({"bugs":full}))));
        }
        site.reads.push_back(("my-work-task-assignedTo-0-id_desc-0-50-1.json",Ok(json!({"tasks":{
            "1":{"id":1,"status":"resolved","assignedTo":"qa"},
            "2":{"id":2,"status":"doing","assignedTo":"other"},
            "42":{"id":42,"name":"任务","status":"doing","assignedTo":"qa","lastEditedDate":"0000-00-00","openedDate":"2026-01-01"}
        }}))));
        site.reads.push_back((
            "my-work-story-assignedTo-0-id_desc-0-50-1.json",
            Ok(json!({"stories":[{"id":43,"assignedTo":"qa","type":"requirement"}]})),
        ));
        let result = dispatch(&mut site, "tasks.list", &Value::Null).unwrap();
        let decoded = decode_list(result).unwrap();
        assert_eq!(decoded.len(), 2);
        assert_eq!(decoded[0].title, "任务");
        assert_eq!(decoded[0].updated, "2026-01-01");
        assert_eq!(decoded[1].title, "Bug");
        assert_eq!(decoded[1].severity, "严重");
    }

    #[test]
    fn lookup_preserves_kind_identity_and_converts_only_known_fields() {
        let mut site = Site::default();
        let bug = json!({"bug":{"id":42,"status":"closed","steps":"<p>【步骤】开始</p>[结果]A &amp; B<br/>[期望]结束",
            "openedBy":"qa","unknown":"private","files":null},
            "users":{"qa":{"realname":"验收"}},"actions":[{"actor":"qa","action":"commented","comment":"<b>验证</b>"}]});
        site.reads.push_back(("bug-view-42.json", Ok(bug)));
        site.reads.push_back((
            "task-view-42.json",
            Ok(json!({"task":{"id":"42","name":"T","estimate":0,"left":2}})),
        ));
        site.reads.push_back((
            "story-view-42.json",
            Ok(json!({"story":{"id":42,"spec":"需求","verify":"<p>验收</p>"}})),
        ));
        let input = json!({"id":"42","kinds":["bug","task","story"]});
        let data = dispatch(&mut site, "tasks.lookup", &input).unwrap();
        assert!(!data.to_string().contains("private"));
        let bug = decode_detail(data[0].clone(), Kind::Bug, "42").unwrap();
        assert_eq!(bug.path, "/zentao/bug-view-42.html");
        assert_eq!(bug.sections[1], ("结果".into(), "A & B".into()));
        assert_eq!(bug.history, ["验收 · commented · 验证"]);
        let task = decode_detail(data[1].clone(), Kind::Task, "42").unwrap();
        assert_eq!(task.fields[0].1, "预计 0h · 剩余 2h");
        let story = decode_detail(data[2].clone(), Kind::Story, "42").unwrap();
        assert_eq!(story.sections[1].1, "验收");
        site.reads
            .push_back(("bug-view-42.json", Err(Error::Denied)));
        site.reads
            .push_back(("task-view-42.json", Ok(json!({"task":null}))));
        site.reads
            .push_back(("story-view-42.json", Ok(json!({"unexpected":true}))));
        assert_eq!(
            dispatch(&mut site, "tasks.lookup", &input).unwrap(),
            json!([{"issue":"denied"},{"issue":"missing"},{"issue":"unknown"}])
        );
        for bad in [
            json!({"id":"42","kinds":["task","task"]}),
            json!({"id":"../42","kinds":["bug"]}),
        ] {
            assert!(dispatch(&mut site, "tasks.lookup", &bad).is_err());
        }
    }

    #[test]
    fn image_must_be_listed_on_the_requested_record_and_uses_only_file_id() {
        let mut site = Site::default();
        let payload = json!({"bug":{"id":42},"files":{
            "1":{"id":612,"title":"截图.png","url":"https://example.invalid/"},
            "2":{"id":613,"extension":"jpg","size":MAX_IMAGE+1}
        }});
        for _ in 0..2 {
            site.reads
                .push_back(("bug-view-42.json", Ok(payload.clone())));
        }
        let mut args = json!({"kind":"bug","id":"42","image":"613"});
        assert_eq!(
            dispatch(&mut site, "tasks.image", &args),
            Err(Error::Denied)
        );
        args["image"] = json!("612");
        let reply = dispatch(&mut site, "tasks.image", &args).unwrap();
        assert_eq!(reply["data"], "iVBORw0KGgo=");
        assert_eq!(site.images, ["file-read-612.html"]);
    }

    fn approved() -> Value {
        json!({"kind":"bug","id":"42","status":"激活","updated":"today","history":[],"operation":"comment","note":"<验收>\n& 确认"})
    }

    fn site_for_write() -> Site {
        Site {
            write_id: Some("42"),
            reads: VecDeque::from([(
                "bug-view-42.json",
                Ok(
                    json!({"bug":{"id":42,"status":"active","lastEditedDate":"today"},"actions":[]}),
                ),
            )]),
            ..Site::default()
        }
    }

    #[test]
    fn preview_active_bugs_without_a_grant_but_never_other_same_number_items() {
        let mut site = Site::default();
        for (kind, path) in [
            ("bug", "bug-view-42.json"),
            ("task", "task-view-42.json"),
            ("story", "story-view-42.json"),
        ] {
            site.reads
                .push_back((path, Ok(json!({(kind):{"id":42,"status":"active"}}))));
            if kind == "bug" {
                site.reads.push_back((
                    "bug-resolve-42.json",
                    Ok(json!({
                        "builds":{"8":"0.9.1","trunk":"主干","unknown":"ignore"},
                        "assignedTo":{"account":"reporter"}
                    })),
                ));
            }
            let item = dispatch(&mut site, "tasks.get", &json!({"id":"42","kind":kind})).unwrap();
            if kind == "bug" {
                assert_eq!(
                    item["resolve"],
                    json!({
                        "builds":[["8","0.9.1"],["trunk","主干"]],"build":"trunk","assignedTo":"reporter"
                    })
                );
            } else {
                assert!(item.get("resolve").is_none());
            }
        }
        assert!(site.reads.is_empty());
        assert_eq!(
            dispatch(&mut site, "tasks.write", &approved()),
            Err(Error::Denied)
        );
        assert!(site.posts.is_empty());
    }

    #[test]
    fn unavailable_preview_preserves_detail_but_propagates_session_expiry_and_revocation() {
        for problem in [
            Error::Denied,
            Error::Missing,
            Error::Revoked,
            Error::Expired,
        ] {
            let mut site = site_for_write();
            site.write_id = None;
            site.reads.push_back(("bug-resolve-42.json", Err(problem)));
            let result = dispatch(&mut site, "tasks.get", &approved());
            if matches!(problem, Error::Revoked | Error::Expired) {
                assert_eq!(result, Err(problem));
            } else {
                let item = result.unwrap();
                assert_eq!(item["status"], "激活");
                assert!(item.get("resolve").is_none());
            }
            assert!(site.posts.is_empty());
        }
    }

    #[test]
    fn wrong_scope_stale_history_or_invalid_resolution_never_submit() {
        for id in [None, Some(""), Some("41")] {
            let mut site = Site {
                write_id: id,
                ..Site::default()
            };
            assert!(dispatch(&mut site, "tasks.write", &approved()).is_err());
        }
        for invalid in [
            json!({"history":["outdated"]}),
            json!({"status":"已解决"}),
            json!({"updated":"yesterday"}),
            json!({"operation":"resolve","resolution":"duplicate","duplicate":"42","build":"trunk"}),
        ] {
            let mut request = approved();
            request
                .as_object_mut()
                .unwrap()
                .extend(invalid.as_object().unwrap().clone());
            let mut site = site_for_write();
            assert!(dispatch(&mut site, "tasks.write", &request).unwrap()["rejected"].is_string());
            assert!(site.posts.is_empty());
        }
    }

    #[test]
    fn lost_receipt_needs_new_matching_action_and_never_retries() {
        for actor in ["qa", "another"] {
            let mut site = site_for_write();
            site.reply = Some(Err(Error::Network));
            site.reads.push_back(("bug-view-42.json",Ok(json!({"bug":{"id":42,"status":"active"},
                "actions":[{"id":123,"actor":actor,"action":"commented","comment":"&lt;验收&gt;<br>&amp; 确认"}]}))));
            let result = dispatch(&mut site, "tasks.write", &approved());
            if actor == "qa" {
                assert_eq!(result, Ok(json!({"applied":true})));
            } else {
                assert_eq!(result, Err(Error::Unknown));
            }
            assert_eq!(site.posts.len(), 1);
            let (path, form) = &site.posts[0];
            assert_eq!(path, "action-comment-bug-42.json");
            assert_eq!(form[0].1, "&lt;验收&gt;<br>&amp; 确认");
        }
    }

    #[test]
    fn resolve_checks_server_builds_and_uses_current_assignee() {
        let mut site = site_for_write();
        site.reply = Some(Ok(json!({"result":"success"})));
        site.reads.push_back((
            "bug-resolve-42.json",
            Ok(json!({"builds":{"8":"0.9.1"},"assignedTo":{"account":"reporter"}})),
        ));
        site.reads.push_back((
            "bug-view-42.json",
            Ok(json!({"bug":{"id":42,"status":"resolved"},
            "actions":[{"id":"345","actor":"qa","action":"resolved","comment":"完成"}]})),
        ));
        let mut task = approved();
        task.as_object_mut().unwrap().extend(
            json!({"operation":"resolve","resolution":"fixed","build":"8","note":"完成"})
                .as_object()
                .unwrap()
                .clone(),
        );
        assert_eq!(
            dispatch(&mut site, "tasks.write", &task),
            Ok(json!({"applied":true}))
        );
        assert_eq!(site.posts[0].0, "bug-resolve-42.json");
        assert!(
            site.posts[0]
                .1
                .contains(&("assignedTo".into(), "reporter".into()))
        );
        assert!(
            site.posts[0]
                .1
                .contains(&("resolvedBuild".into(), "8".into()))
        );
    }
}
