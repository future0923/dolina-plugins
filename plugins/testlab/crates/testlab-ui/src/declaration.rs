use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, sync::LazyLock};

use super::SURFACE;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TestReports {
    /// Read by installations from manifests before `api: ^1.4`. Newer manifests use `tools`.
    #[serde(
        default,
        rename = "toolCategories",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub tool_categories: BTreeMap<String, String>,
    pub title: String,
    pub server: String,
    pub list: String,
    pub report: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purge: Option<String>,
    #[serde(default, rename = "storageStatus", skip_serializing_if = "Option::is_none")]
    pub storage_status: Option<String>,
    #[serde(default, rename = "storageManage", skip_serializing_if = "Option::is_none")]
    pub storage_manage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repair: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configure: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub devices: Option<String>,
    #[serde(
        default,
        rename = "networkConfigure",
        skip_serializing_if = "Option::is_none"
    )]
    pub network_configure: Option<String>,
    #[serde(
        default,
        rename = "networkStatus",
        skip_serializing_if = "Option::is_none"
    )]
    pub network_status: Option<String>,
    #[serde(
        default,
        rename = "deleteSimulator",
        skip_serializing_if = "Option::is_none"
    )]
    pub delete_simulator: Option<String>,
    #[serde(default, rename = "unregisterPhone", skip_serializing_if = "Option::is_none")]
    pub unregister_phone: Option<String>,
    #[serde(
        default,
        rename = "clearExperience",
        skip_serializing_if = "Option::is_none"
    )]
    pub clear_experience: Option<String>,
    #[serde(
        default,
        rename = "deleteDiagnosis",
        skip_serializing_if = "Option::is_none"
    )]
    pub delete_diagnosis: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explore: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export: Option<String>,
    /// Lists runs for status indicators.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runs: Option<String>,
    /// Reads one run. A conversation card absorbs routine calls for its own run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Describes the repositories of the conversation project as a card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inspect: Option<String>,
    /// Receives a directory the user picked for that card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bind: Option<String>,
    /// Lists the projects the plugin remembers, for the settings card and the page's project menu.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<String>,
    /// Forgets one remembered project. The user starts it from the settings card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forget: Option<String>,
    /// Draft placed in the composer by "let the Agent write a case".
    #[serde(
        default,
        rename = "writePrompt",
        skip_serializing_if = "Option::is_none"
    )]
    pub write_prompt: Option<String>,
    /// URI scheme of references and exported files.
    #[serde(
        default,
        rename = "referenceScheme",
        skip_serializing_if = "Option::is_none"
    )]
    pub reference_scheme: Option<String>,
    /// Targets a run can cover, in page order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub platforms: Vec<Platform>,
}

/// One target of test runs, such as a mobile OS or an HTTP backend.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Platform {
    pub id: String,
    pub label: String,
    pub kind: PlatformKind,
    /// Caption of the menu item that creates an emulator. Without it the item is hidden.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create: Option<String>,
    /// What registering a physical device needs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub register: Option<String>,
    /// The build picker accepts folders, such as `.app` bundles.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub install_folders: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PlatformKind {
    /// Runs lease a device.
    Device,
    /// Runs call a service and lease nothing.
    Service,
}

// The new service manifest describes permissions and jobs only. The native
// plugin owns all page labels, platform metadata and mappings to these tools.
static PAGE: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("test-reports.json")).expect("embedded Test Lab page")
});

// The host has already validated job schemas. Check the contract used by
// this page and require one unambiguous, schedulable run provider.
fn run_job(value: &Value) -> bool {
    let Some(jobs) = value["jobs"].as_array() else {
        return false;
    };
    let mut candidates = jobs.iter().filter(|job| {
        let provider = &job["provider"];
        provider["kind"] == "mcp"
            && provider["server"] == SURFACE.server
            && provider["execute"] == PAGE["start"]
    });
    let Some(job) = candidates.next() else {
        return false;
    };
    let input = &job["input"];
    let projects = &input["properties"]["projects"];
    candidates.next().is_none()
        && job["id"] == "run"
        && job["version"] == 1
        && job["schedule"] == true
        && job["title"]
            .as_str()
            .is_some_and(|title| !title.trim().is_empty())
        && input["type"] == "object"
        && input["additionalProperties"] == false
        && input["required"].as_array().is_some_and(|keys| {
            keys.len() == 2
                && keys.iter().any(|key| key == "projects")
                && keys.iter().any(|key| key == "environment")
        })
        && input["properties"]["environment"]["type"] == "string"
        && projects["type"] == "array"
        && projects["minItems"] == 1
        && projects["items"]["type"] == "string"
}

fn compatible_tool(field: &str, category: &str, tools: &Value) -> bool {
    let Some(method) = PAGE[field].as_str() else {
        return false;
    };
    let spec = &tools[method];
    let flag = |key: &str, required: bool| match spec.get(key) {
        Some(value) => value.as_bool() == Some(required),
        None => !required,
    };
    let destructive = spec.get("destructiveWhen").and_then(Value::as_object);
    let valid_reset = if field == "devices" {
        destructive
            .is_some_and(|when| when.len() == 1 && when.get("action").is_some_and(|v| v == "reset"))
    } else {
        spec.get("destructiveWhen").is_none() || destructive.is_some_and(|when| when.is_empty())
    };
    spec["category"] == category
        && spec.get("target").is_none()
        && valid_reset
        && flag("userAction", SURFACE.user_actions.contains(&method))
        && flag(
            "uiOnly",
            matches!(
                field,
                "projects"
                    | "forget"
                    | "bind"
                    | "networkConfigure"
                    | "unregisterPhone"
                    | "deleteSimulator"
                    | "clearExperience"
                    | "deleteDiagnosis"
                    | "storageStatus"
                    | "storageManage"
            ),
        )
        && flag(
            "notifyChanges",
            matches!(field, "start" | "cancel" | "retry"),
        )
}

pub(super) fn accepts(value: &Value) -> bool {
    if value["server"] != SURFACE.server {
        return false;
    }
    let Some(tools) = value.get("tools") else {
        // Installed legacy packages still provide the complete page directly.
        return serde_json::from_value::<TestReports>(value.clone()).is_ok();
    };
    [
        ("list", "read"),
        ("report", "read"),
        ("artifact", "read"),
        ("runs", "read"),
        ("status", "read"),
        ("inspect", "read"),
        ("trace", "read"),
        ("export", "read"),
        ("projects", "read"),
        ("devices", "device"),
        ("networkConfigure", "device"),
        ("networkStatus", "read"),
        ("unregisterPhone", "destructive"),
        ("deleteSimulator", "destructive"),
        ("clearExperience", "destructive"),
        ("deleteDiagnosis", "destructive"),
        ("control", "device"),
        ("explore", "device"),
        ("start", "execute"),
        ("cancel", "execute"),
        ("retry", "execute"),
        ("bind", "execute"),
        ("forget", "execute"),
        ("purge", "destructive"),
        ("storageStatus", "read"),
        ("storageManage", "destructive"),
    ]
    .iter()
    .all(|&(field, category)| compatible_tool(field, category, tools))
        && ["team_bind"]
            .iter()
            .all(|method| {
                tools.get(*method).is_some_and(|spec| {
                    spec["category"] == "execute"
                        && spec["userAction"] == true
                        && spec["uiOnly"] == true
                        && spec.get("target").is_none()
                })
            })
        && tools.get("experience_state").is_none_or(|spec| {
            spec["category"] == "execute"
                && spec["userAction"] == true
                && spec["uiOnly"] == true
                && spec.get("target").is_none()
        })
        && tools.get("run_keep_state").is_none_or(|spec| {
            spec["category"] == "execute"
                && spec["notifyChanges"] == true
                && spec["userAction"] != true
                && spec["uiOnly"] != true
                && spec.get("target").is_none()
        })
        && run_job(value)
}

// Card policy runs for each timeline row. A validated provider can use its
// tool map directly, without parsing the page or its job on every paint.
pub(super) fn mapping(value: &Value) -> &Value {
    if value.get("tools").is_some() {
        &PAGE
    } else {
        value
    }
}

pub(super) fn resolve(value: &Value) -> Option<TestReports> {
    if value.get("tools").is_some() && !accepts(value) {
        return None;
    }
    let page: TestReports = serde_json::from_value(mapping(value).clone()).ok()?;
    (page.server == SURFACE.server).then_some(page)
}

pub(super) fn review(value: &Value) -> Option<dolina_gpui::surface::Review> {
    let page = resolve(value)?;
    let mut details = vec![format!(
        "侧栏页面 · {} · 读取 {} 的运行记录和报告",
        super::SURFACE.title,
        page.server
    )];
    if let Some(tool) = page.devices {
        details.push(format!("设备管理 · 使用 {tool} 登记和操作测试设备"));
    }
    if let Some(tool) = page.start {
        details.push(format!("运行菜单 · 使用 {tool} 执行当前项目的测试代码"));
    }
    Some(dolina_gpui::surface::Review {
        summary: format!("通过 {} 和 {} 读取运行和报告", page.list, page.report),
        details,
    })
}

#[test]
fn review_only_lists_enabled_actions() {
    let mut value =
        serde_json::json!({"title":"测试","server":"testlab","list":"recent","report":"detail"});
    assert_eq!(review(&value).unwrap().details.len(), 1);
    value["devices"] = "fleet".into();
    value["start"] = "launch".into();
    let r = review(&value).unwrap();
    assert_eq!(r.details.len(), 3);
    assert!(
        r.summary.contains("recent")
            && r.details[1].contains("fleet")
            && r.details[2].contains("launch")
    );
}
