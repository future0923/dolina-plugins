//! Bug-only commit following host confirmation. Every path sends at most one
//! mutation. After a lost reply we can check evidence, never replay the POST.
use crate::{
    Client,
    domain::{
        bounded, entries, identity, normalize_detail, plain, resolution, rows, text, valid_id,
    },
};
use dolina_plugin_sdk::tasks::Error;
use serde_json::{Value, json};
use std::collections::HashSet;

type Reply = Result<Value, Error>;
type Form = Vec<(String, String)>;

fn build_key(key: &str) -> bool {
    key == "trunk" || valid_id(key)
}

pub(crate) fn resolve_options(
    client: &mut dyn Client,
    id: &str,
    task: &mut Value,
) -> Result<(), Error> {
    if task["kind"] != "bug" || task["status"] != "激活" {
        return Ok(());
    }
    // Reading possible resolutions is independent of the host's one-use
    // write approval. A user may be able to read a Bug but not resolve it.
    let options = match client.get(&format!("bug-resolve-{id}.json")) {
        Ok(options) => options,
        Err(Error::Denied | Error::Missing | Error::Service | Error::Network) => return Ok(()),
        Err(error) => return Err(error),
    };
    let Some(map) = options["builds"].as_object() else {
        return Ok(());
    };
    let builds = entries(map)
        .into_iter()
        .filter(|(k, _)| build_key(k))
        .take(100)
        .map(|(key, name)| (key, bounded(&plain(&text(name)), 128).to_owned()))
        .collect::<Vec<_>>();
    let assigned = identity(&options["assignedTo"]);
    if !builds.is_empty() && assigned.len() <= 128 {
        let build = if builds.iter().any(|(key, _)| *key == "trunk") {
            "trunk"
        } else {
            builds[0].0
        };
        task["resolve"] = json!({"builds":builds,"build":build,"assignedTo":assigned});
    }
    Ok(())
}

fn rejected(message: &str) -> Reply {
    Ok(json!({"rejected":bounded(message,256)}))
}

fn actions(payload: &Value) -> Vec<&Value> {
    if payload["actions"].is_null() {
        rows(&payload["bug"]["actions"])
    } else {
        rows(&payload["actions"])
    }
}

fn post_and_verify(
    client: &mut dyn Client,
    before: &Value,
    task: &Value,
    path: &str,
    form: &Form,
) -> Reply {
    let ids = actions(before)
        .iter()
        .map(|a| text(&a["id"]))
        .collect::<HashSet<_>>();
    let reply = client.submit(path, form);
    if let Err(Error::Revoked | Error::Expired) = reply {
        return reply;
    }
    let id = text(&task["id"]);
    let after = client.get(&format!("bug-view-{id}.json"))?;
    let (action, status) = match task["operation"].as_str() {
        Some("resolve") => ("resolved", "resolved"),
        Some("activate") => ("activated", "active"),
        _ => (
            "commented",
            before["bug"]["status"].as_str().ok_or(Error::Unknown)?,
        ),
    };
    let matching = actions(&after).into_iter().any(|a| {
        let key = text(&a["id"]);
        !key.is_empty()
            && !ids.contains(&key)
            && a["action"] == action
            && identity(&a["actor"]) == client.account()
            && plain(&text(&a["comment"])) == text(&task["note"]).trim()
    });
    if text(&after["bug"]["id"]) == id && after["bug"]["status"] == status && matching {
        return Ok(json!({"applied":true}));
    }
    if let Ok(reply) = reply
        && reply["result"] == "fail"
    {
        // Do not expose a raw response (some servers echo submitted fields).
        return rejected("服务器拒绝了写回，请核对事项状态和权限");
    }
    Err(Error::Unknown)
}

pub(crate) fn commit(client: &mut dyn Client, id: &str, task: &Value) -> Reply {
    if !client.allow_write() || client.write_id() != id || task["kind"] != "bug" {
        return Err(Error::Denied);
    }
    let Some(note) = task["note"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 4096)
    else {
        return rejected("写回说明无效");
    };
    let before = client.get(&format!("bug-view-{id}.json"))?;
    let r = &before["bug"];
    if text(&r["id"]) != id {
        return rejected("工单编号不匹配");
    }
    let current = normalize_detail(&before, "bug", id, client.base_path())?;
    if current["status"] != task["status"]
        || current["updated"] != task["updated"]
        || task
            .get("history")
            .is_some_and(|h| h != &current["history"])
    {
        return rejected(&format!(
            "记录已变更：{}。{}",
            text(&current["status"]),
            text(&current["history"][0])
        ));
    }
    let operation = task["operation"].as_str();
    match operation {
        Some("comment") => {}
        Some("resolve") if r["status"] == "active" => {
            let key = task["resolution"].as_str().unwrap_or_default();
            if resolution(key).is_none() || !task["build"].as_str().is_some_and(build_key) {
                return rejected("解决方案或版本无效");
            }
            if key == "duplicate"
                && !task["duplicate"]
                    .as_str()
                    .is_some_and(|s| valid_id(s) && s != id)
            {
                return rejected("重复 Bug 编号无效");
            }
        }
        Some("activate") if r["status"] == "closed" || r["status"] == "resolved" => {}
        _ => return rejected("当前状态不支持此操作"),
    }
    let comment = note
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('\n', "<br>");
    let mut form = vec![("comment".into(), comment.clone())];
    let path = match operation {
        Some("comment") => {
            form.push(("actioncomment".into(), comment));
            format!("action-comment-bug-{id}.json")
        }
        Some("resolve") => {
            let path = format!("bug-resolve-{id}.json");
            let options = client.get(&path)?;
            let build = text(&task["build"]);
            if options["builds"].get(&build).is_none() {
                return rejected("解决版本无效");
            }
            let assigned = identity(&options["assignedTo"]);
            if task.get("assignedTo").is_some_and(|a| a != assigned) {
                return rejected("记录已变更：指派账号已变更");
            }
            form.push(("assignedTo".into(), assigned.to_owned()));
            form.push(("resolution".into(), text(&task["resolution"])));
            form.push(("resolvedBuild".into(), build));
            if task["resolution"] == "duplicate" {
                form.push(("duplicateBug".into(), text(&task["duplicate"])));
            }
            path
        }
        Some("activate") => {
            let resolved = identity(&r["resolvedBy"]);
            let owner = if resolved.is_empty() {
                client.account()
            } else {
                resolved
            };
            form.push(("assignedTo".into(), owner.into()));
            let builds = r["openedBuild"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("trunk");
            for build in builds.split(',') {
                form.push(("openedBuild[]".into(), build.into()));
            }
            format!("bug-activate-{id}.json")
        }
        _ => return Err(Error::Invalid),
    };
    post_and_verify(client, &before, task, &path, &form)
}
