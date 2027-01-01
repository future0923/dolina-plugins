//! Native Test Lab workspace. Compiled as a desktop extension, independent
//! of the shell's storage, session manager, tool broker and private GPUI views.
use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui_kit::assets::IconName as Lucide;

use gpui_kit::component::{Icon, WindowExt as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Animation, AnimationExt as _, AnyElement, App, AppContext as _, BoxShadow, ClipboardItem,
    Context, ElementId, FocusHandle, FontWeight, InteractiveElement, IntoElement,
    ParentElement as _, Render, Role, ScrollHandle, SharedString, StatefulInteractiveElement,
    Styled, WeakEntity, Window, div, point, px, relative,
};

use gpui_kit::{AnyView, TestSupportExt as _, assets::IconName};
use std::sync::Arc;

use dolina_gpui::{
    Host,
    menu::MenuPlace,
    surface::{Contribution, File, Mount, Navigation, Provider, Service},
    theme::{self, alpha, color},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

mod artifacts;
mod comparison;
mod dashboard;
mod evidence;
mod network;
mod report_menu;

#[cfg(test)]
mod contract_tests;
mod declaration;
mod definition;
mod explore_card;
mod project_card;
mod replay;
mod run_card;
mod status;
mod storage;
mod team;
use declaration::TestReports;
type Line = dolina_gpui::menu::Line<Dashboard>;
type MenuItem = dolina_gpui::menu::Entry<Dashboard>;
type Item = MenuItem;

pub const SURFACE: Contribution = Contribution {
    plugin: "testlab.mobile",
    server: "testlab",
    page: "reports",
    title: "测试",
    user_actions: &[
        "run_start",
        "device_manage",
        "network_configure",
        "device_unregister",
        "simulator_delete",
        "experience_clear",
        "diagnosis_delete",
        "run_cancel",
        "run_retry",
        "explore_control",
        "artifact_purge",
        "storage_manage",
        "source_bind",
        "project_forget",
        "team_bind",
        "experience_state",
    ],
    progress: Some(("run_start", "run_status")),
    accepts: declaration::accepts,
    mount,
    settings: None,
    review: Some(declaration::review),
    card_policy: Some(run_card::card_policy),
    card: Some(|service, key, method, output, w, cx| {
        run_card::conversation_card(Target::new(service), key, method, output, w, cx)
    }),
    indicator: Some(|service, compact, w, cx| {
        status::status_indicator(Target::new(service), compact, w, cx)
    }),
};

#[derive(Clone)]
struct Target {
    service: Service,
    source: TestReports,
}
impl std::ops::Deref for Target {
    type Target = Provider;
    fn deref(&self) -> &Provider {
        &self.service.provider
    }
}
impl PartialEq for Target {
    fn eq(&self, b: &Self) -> bool {
        self.plugin == b.plugin
            && self.project == b.project
            && self.snapshot == b.snapshot
            && self.source == b.source
    }
}
impl Target {
    fn new(service: Service) -> Self {
        let source = declaration::resolve(&service.provider.declaration)
            .expect("validated service declaration");
        Self { service, source }
    }
    fn navigate(&self, nav: Navigation, w: &mut Window, cx: &mut App) {
        (self.service.navigate)(self, nav, w, cx)
    }
    fn settings(&self, w: &mut Window, cx: &mut App) {
        self.navigate(Navigation::Settings, w, cx)
    }
    fn open(&self, id: Option<String>, w: &mut Window, cx: &mut App) {
        self.navigate(
            Navigation::Page {
                project: self.project.clone(),
                route: json!({"run":id}),
            },
            w,
            cx,
        )
    }
    fn active(&self) -> bool {
        self.backend.active()
    }
    fn state_revision(&self, notify: bool) -> u64 {
        self.backend.revision(notify)
    }
    fn read_tool(&self, tool: &str, args: &Value) -> Result<Value, String> {
        self.backend.read(tool, args)
    }
    fn call(&self, tool: &str, args: Value) -> Result<Value, String> {
        self.backend.call(tool, args)
    }
    fn lists_runs(&self) -> bool {
        self.source.runs.is_some()
    }
    fn run_states(&self, purpose: Option<&str>) -> Result<Vec<Run>, String> {
        let tool = self.source.runs.as_deref().ok_or("插件没有声明运行列表")?;
        let args = purpose.map_or_else(|| json!({}), |purpose| json!({"purpose":purpose}));
        serde_json::from_value(self.read_tool(tool, &args)?).map_err(|e| e.to_string())
    }
    /// URI scheme of references to this plugin's runs.
    pub(crate) fn scheme(&self) -> &str {
        self.source
            .reference_scheme
            .as_deref()
            .unwrap_or(&self.source.server)
    }
    fn live(&self, id: &str) -> Result<Loaded, String> {
        if let (Some(method), Some(start)) = (&self.source.status, &self.source.start) {
            let result = self.backend.progress(start, method, id);
            if let Ok(Some(data)) = result
                && let Ok(mut report) = serde_json::from_value::<Report>(data)
                && report.run.run_id == id
                // The shared progress feed is bounded. Fetch the metadata-only
                // card projection if its history or gallery would be incomplete.
                && !report.cases.iter().any(|c| c.step_count > c.trace.len() || c.frame_count > c.frames.len())
                && report.run.ended_at.is_none()
                && matches!(
                    report.run.state.as_str(),
                    "queued" | "building" | "running" | "cancelling"
                )
            {
                report.platforms.clone_from(&self.source.platforms);
                return Ok(Loaded::Report(Box::new(report)));
            }
        }
        let args = json!({"runId":id,"card":true});
        self.decode(Some(id), &args, self.read_tool(&self.source.report, &args))
    }
    fn read(&self, run: Option<&str>) -> Result<Loaded, String> {
        self.fetch(run, json!({}))
    }
    fn query<'a>(&'a self, run: Option<&str>, args: Value) -> (&'a str, Value) {
        match run {
            Some(id) => (&self.source.report, json!({"runId":id})),
            None => (&self.source.list, args),
        }
    }
    fn fetch(&self, run: Option<&str>, args: Value) -> Result<Loaded, String> {
        let (tool, input) = self.query(run, args);
        self.decode(run, &input, self.read_tool(tool, &input))
    }
    async fn fetch_visible(
        &self,
        owner: &WeakEntity<Dashboard>,
        cx: &mut gpui_kit::AsyncWindowContext,
        generation: u64,
        projection: Option<(Section, u64)>,
        run: Option<&str>,
        args: Value,
    ) -> Option<Result<Loaded, String>> {
        let (tool, input) = self.query(run, args);
        let result = dolina_gpui::read_recovery::read_while_open(
            cx,
            &self.backend,
            tool,
            &input,
            |cx, outage| {
                owner
                    .update(cx, |view, cx| {
                        view.recheck_plugin_page(cx);
                        let Some(state) = view
                            .plugin_surface
                            .open
                            .as_mut()
                            .filter(|o| o.generation == generation)
                            .and_then(|o| o.reports.as_mut())
                        else {
                            return false;
                        };
                        if state.error.is_some()
                            || projection.is_some_and(|(s, t)| {
                                s == Section::Devices && state.fleet_request != t
                            })
                        {
                            return false;
                        }
                        if let Some(error) = outage {
                            state.reconnecting.insert(
                                projection.map(|(s, _)| s),
                                format!("{}，正在自动重试。", error.message()),
                            );
                            cx.notify();
                        }
                        true
                    })
                    .unwrap_or(false)
            },
        )
        .await?;
        let target = self.clone();
        let run = run.map(str::to_owned);
        Some(
            cx.background_spawn(async move { target.decode(run.as_deref(), &input, result) })
                .await,
        )
    }
    fn decode(
        &self,
        run: Option<&str>,
        args: &Value,
        result: Result<Value, String>,
    ) -> Result<Loaded, String> {
        // The host deliberately hides MCP error text. Check the service's
        // capabilities only after a failed read, never on the normal open path.
        let read = |tool: &str, input: &Value| {
            result.or_else(|error| {
                if self.source.projects.is_some()
                    && let Ok(status) = self.read_tool("team_status", &json!({}))
                {
                    match status["step"].as_str() {
                        Some("login" | "connect" | "init") => return Err("请先登录 Test Lab".into()),
                        // The team database refused the session check. Name the cause
                        // the service mapped, since the host hides tool errors.
                        Some("offline") => {
                            let cause = status["error"].as_str().unwrap_or("团队数据库没有响应");
                            return Err(format!(
                                "连不上团队数据库（{cause}）。可以从团队菜单重新登录，或改回只在本机。"
                            ));
                        }
                        // An older daemon can still own this project's socket after
                        // a plugin upgrade. Only it needs the whole-snapshot call.
                        Some("local" | "active")
                            if tool == "workspace_snapshot"
                                && matches!(input["section"].as_str(), Some("open" | "overview"))
                                && status.get("workspaceSections").is_none() =>
                        {
                            return self.read_tool(tool, &json!({}));
                        }
                        _ => {}
                    }
                }
                Err(error)
            })
        };
        match run {
            None => {
                let data = read(&self.source.list, args)?;
                let data = if data.is_array() {
                    json!({"runs":data})
                } else {
                    data
                };
                let mut overview: dashboard::Overview =
                    serde_json::from_value(data).map_err(|e| e.to_string())?;
                // Keep debug runs accessible by direct report links, outside history and its metrics.
                overview
                    .runs
                    .retain(|run| run.purpose.as_deref().is_none_or(|p| p == "regression"));
                for device in &mut overview.devices {
                    if device.os.is_none() {
                        device.os = Some(dashboard::platform_label(
                            &self.source.platforms,
                            &device.platform,
                        ));
                    }
                    if device.state == "busy"
                        && let Some(id) = device.source_conversation
                    {
                        device.source_title = self.backend.conversation(id).map(|s| s.title);
                    }
                }
                if matches!(args["section"].as_str(), None | Some("open" | "overview")) {
                    self.state_revision(true);
                }
                Ok(Loaded::Runs(Arc::new(overview)))
            }
            Some(id) => {
                let data = read(&self.source.report, args)?;
                let mut report: Report = serde_json::from_value(data).map_err(|e| e.to_string())?;
                report.platforms.clone_from(&self.source.platforms);
                report.fill_platforms();
                report.source_title = report
                    .source_conversation
                    .and_then(|id| self.backend.conversation(id))
                    .map(|s| s.title);
                for diagnosis in &mut report.diagnoses {
                    if let Some(summary) = diagnosis
                        .source_conversation
                        .and_then(|id| self.backend.conversation(id))
                    {
                        diagnosis.agent = summary.agent;
                        diagnosis.source_title = Some(summary.title);
                    }
                }
                if report.run.run_id != id {
                    return Err("服务返回了其他运行的报告".into());
                }
                Ok(Loaded::Report(Box::new(report)))
            }
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct ReportLink {
    pub plugin: String,
    pub project: PathBuf,
    pub run: String,
    pub case: String,
    pub attempt: usize,
    pub step: String,
    pub title: String,
    pub summary: String,
}
fn detail(text: impl Into<SharedString>) -> gpui_kit::Div {
    div()
        .min_w_0()
        .text_size(px(12.))
        .text_color(color(theme::MUTED))
        .child(text.into())
}

fn panel_message(
    icon: IconName,
    title: &str,
    message: &str,
    end: Option<AnyElement>,
) -> AnyElement {
    h_flex()
        .p(px(14.))
        .gap(px(10.))
        .rounded(px(10.))
        .border_1()
        .border_color(color(theme::LINE))
        .child(
            Icon::new(icon)
                .size(px(16.))
                .text_color(color(theme::MUTED)),
        )
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(4.))
                .child(div().text_size(px(14.)).child(title.to_owned()))
                .child(detail(message.to_owned()).text_size(px(13.))),
        )
        .children(end)
        .into_any_element()
}
pub(crate) fn action(
    id: impl Into<ElementId>,
    icon: Option<IconName>,
    label: impl Into<SharedString>,
    primary: bool,
) -> impl IntoElement + StatefulInteractiveElement + Styled + gpui_kit::ParentElement {
    action_with_icon(
        id,
        icon.map(|icon| Icon::new(icon).size(px(14.)).into_any_element()),
        label,
        primary,
    )
}

fn action_with_icon(
    id: impl Into<ElementId>,
    icon: Option<AnyElement>,
    label: impl Into<SharedString>,
    primary: bool,
) -> impl IntoElement + StatefulInteractiveElement + Styled + gpui_kit::ParentElement {
    action_style(id, icon, label, primary, false)
}

fn action_style(
    id: impl Into<ElementId>,
    icon: Option<AnyElement>,
    label: impl Into<SharedString>,
    primary: bool,
    destructive: bool,
) -> impl IntoElement + StatefulInteractiveElement + Styled + gpui_kit::ParentElement {
    let label = label.into();
    h_flex()
        .id(id)
        .test_support()
        .role(Role::Button)
        .aria_label(label.clone())
        .tab_index(0)
        .h(px(28.))
        .flex_none()
        .px(px(10.))
        .gap(px(6.))
        .rounded(px(8.))
        .border_1()
        .border_color(if primary {
            color(theme::ACCENT)
        } else {
            color(theme::LINE)
        })
        .bg(if primary {
            color(theme::ACCENT)
        } else {
            color(theme::MAIN)
        })
        .text_color(if primary {
            color(theme::ACCENT_INK)
        } else {
            color(theme::TEXT_2)
        })
        .text_size(px(12.5))
        .whitespace_nowrap()
        .cursor_pointer()
        .hover(move |item| {
            let item = item.opacity(0.84);
            if destructive {
                item.text_color(color(theme::RED))
            } else {
                item
            }
        })
        .focus_visible(move |item| {
            let item = item.border_color(color(theme::ACCENT_TEXT));
            if destructive {
                item.text_color(color(theme::RED))
            } else {
                item
            }
        })
        .children(icon)
        .child(label)
}

fn now_ms() -> u64 {
    chrono::Utc::now().timestamp_millis() as u64
}
struct Dashboard {
    host: Host,
    plugin_surface: SurfaceState,
    projects: Vec<(PathBuf, String)>,
    width: Rc<Cell<f32>>,
}
struct SurfaceState {
    open: Option<OpenPage>,
    generation: u64,
    focus: FocusHandle,
}
struct OpenPage {
    target: Target,
    project: Option<PathBuf>,
    reports: Option<Page>,
    generation: u64,
    slot: Arc<()>,
}

impl Dashboard {
    fn recheck_plugin_page(&mut self, _cx: &mut Context<Self>) {
        if !self.host.lifetime.is_current() {
            self.plugin_surface.open.take();
        }
    }
    fn project_dirs(&self) -> Vec<PathBuf> {
        self.projects.iter().map(|p| p.0.clone()).collect()
    }
    fn project_title(&self, root: &Path) -> String {
        self.projects
            .iter()
            .find(|p| p.0 == root)
            .map(|p| p.1.clone())
            .unwrap_or_else(|| {
                root.file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned()
            })
    }
}
impl Render for Dashboard {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(page) = &self.plugin_surface.open else {
            return div().into_any_element();
        };
        let Some(state) = &page.reports else {
            return div().into_any_element();
        };
        self.render_test_reports(page, state, self.width.get(), w, cx)
    }
}
fn mount(m: Mount, w: &mut Window, cx: &mut App) -> AnyView {
    let target = Target::new(m.service);
    cx.new(|cx| {
        use gpui_kit::component::input::{InputEvent, InputState};
        let mut page = Page::new(cx);
        let query = cx.new(|cx| InputState::new(w, cx).placeholder("搜索用例"));
        cx.subscribe(&query, |_, _, event, cx| {
            if matches!(
                event,
                InputEvent::Change | InputEvent::Focus | InputEvent::Blur
            ) {
                cx.notify();
            }
        })
        .detach();
        page.catalog_query = Some(query);
        let memo = cx.new(|cx| InputState::new(w, cx).placeholder("搜索"));
        cx.subscribe(&memo, |_, _, event, cx| {
            if matches!(
                event,
                InputEvent::Change | InputEvent::Focus | InputEvent::Blur
            ) {
                cx.notify();
            }
        })
        .detach();
        page.memo_query = Some(memo);
        let search = cx.new(|cx| InputState::new(w, cx).placeholder("域名、路径、状态码或追踪 ID"));
        cx.subscribe(&search, |ws: &mut Dashboard, _, event, cx| {
            if matches!(event, InputEvent::Change)
                && let Some(state) = ws
                    .plugin_surface
                    .open
                    .as_mut()
                    .and_then(|o| o.reports.as_mut())
            {
                state.http_open = None;
                cx.notify();
            }
        })
        .detach();
        page.http_query = Some(search);
        if m.route["tab"] == "experience" {
            page.tab = 3;
        }
        page.reference = serde_json::from_value(m.route.clone()).ok();
        page.initial_platform = m.route["platform"].as_str().map(str::to_owned);
        let run = m
            .route
            .get("run")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if run.is_some() {
            page.tab = 0;
        }
        if m.route.get("focusProject") == Some(&Value::Bool(true))
            && let Some(focus) = page.project_focus.clone()
        {
            w.on_next_frame(move |w, cx| w.focus(&focus, cx));
        }
        let open = OpenPage {
            project: Some(target.project.clone()),
            target,
            reports: Some(page),
            generation: 0,
            slot: Arc::new(()),
        };
        let mut view = Dashboard {
            host: m.host,
            plugin_surface: SurfaceState {
                open: Some(open),
                generation: 0,
                focus: m.focus,
            },
            projects: m.projects,
            width: m.width,
        };
        // A report can stand on its own. Do not queue it behind device discovery.
        view.load_test_reports(run, w, cx);
        view.load_report_projects(w, cx);
        view.load_team(w, cx);
        view
    })
    .into()
}
#[derive(Clone, Debug, Deserialize)]
struct AppSource {
    app: String,
    revision: String,
    commit: String,
    #[serde(default)]
    builds: Vec<InstalledBuild>,
}

#[derive(Clone, Debug, Deserialize)]
struct InstalledBuild {
    platform: String,
    #[serde(default)]
    revision: String,
    #[serde(default)]
    commit: String,
    #[serde(default)]
    repository: String,
}

impl AppSource {
    fn summary(&self, platforms: &dashboard::Platforms) -> String {
        if self.builds.iter().any(|b| {
            !b.commit.is_empty() && (b.commit != self.commit || b.revision != self.revision)
        }) {
            return self
                .builds
                .iter()
                .map(|b| {
                    let commit = if b.commit.is_empty() {
                        &self.commit
                    } else {
                        &b.commit
                    };
                    let revision = if b.revision.is_empty() {
                        &self.revision
                    } else {
                        &b.revision
                    };
                    format!(
                        "{} {} · {}",
                        dashboard::platform_label(platforms, &b.platform),
                        revision,
                        commit.chars().take(8).collect::<String>()
                    )
                })
                .collect::<Vec<_>>()
                .join(" · ");
        }
        format!(
            "{} {} · {}",
            self.app,
            self.revision,
            self.commit.chars().take(8).collect::<String>()
        )
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    #[serde(default)]
    kept: bool,
    #[serde(default)]
    archived: bool,
    purpose: Option<String>,
    source: Option<AppSource>,
    source_plan: Option<String>,
    plan_title: Option<String>,
    run_id: String,
    state: String,
    outcome: Option<String>,
    started_at: chrono::DateTime<chrono::Utc>,
    ended_at: Option<chrono::DateTime<chrono::Utc>>,
    failed_cases: Option<usize>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    environment: String,
    #[serde(default)]
    platforms: Vec<dashboard::Platform>,
    #[serde(default)]
    projects: Vec<String>,
    #[serde(default)]
    flaky: Vec<String>,
}
#[derive(Deserialize)]
struct Report {
    #[serde(default, rename = "stepPlansByProject")]
    step_plans_by_project: HashMap<String, Vec<PlannedStep>>,
    #[serde(default, rename = "stepPlanKindsByProject")]
    step_plan_kinds_by_project: HashMap<String, String>,
    #[serde(default, rename = "projectStates")]
    project_states: HashMap<String, String>,
    #[serde(default)]
    history: Vec<Run>,
    retention: Option<u32>,
    #[serde(default)]
    network: Value,
    #[serde(skip)]
    platforms: Vec<crate::declaration::Platform>,
    #[serde(default)]
    diagnoses: Vec<Diagnosis>,
    #[serde(rename = "sourceConversation")]
    source_conversation: Option<uuid::Uuid>,
    #[serde(skip)]
    source_title: Option<String>,
    #[serde(default)]
    planned: usize,
    #[serde(default, rename = "buildLog")]
    build_log: String,
    #[serde(default, rename = "plannedByProject")]
    planned_by_project: std::collections::BTreeMap<String, usize>,
    #[serde(rename = "queuePosition")]
    queue_position: Option<usize>,
    #[serde(rename = "phaseTitle")]
    phase_title: Option<String>,
    run: Run,
    summary: Summary,
    cases: Vec<Case>,
    #[serde(default)]
    errors: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Diagnosis {
    id: String,
    at: chrono::DateTime<chrono::Utc>,
    verified: Vec<String>,
    inferred: Vec<String>,
    missing: Vec<String>,
    source_conversation: Option<uuid::Uuid>,
    #[serde(skip)]
    source_title: Option<String>,
    #[serde(skip)]
    agent: Option<String>,
}
#[derive(Deserialize)]
struct Summary {
    passed: usize,
    failed: usize,
    total: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlannedStep {
    title: String,
    state: StepState,
    step_id: Option<String>,
}
#[derive(Default, Deserialize)]
struct Case {
    #[serde(rename = "stepPlanKind")]
    step_plan_kind: Option<String>,
    #[serde(rename = "stepPlan", default)]
    step_plan: Vec<PlannedStep>,
    #[serde(rename = "frameCount", default)]
    frame_count: usize,
    #[serde(rename = "deviceKind")]
    device_kind: Option<String>,
    #[serde(rename = "stepStates", default)]
    step_states: Vec<StepState>,
    #[serde(rename = "plannedSteps", default)]
    planned_steps: usize,
    #[serde(rename = "stepCount", default)]
    step_count: usize,
    #[serde(rename = "lastStep")]
    last_step: Option<String>,
    #[serde(default)]
    frames: Vec<artifacts::Artifact>,
    #[serde(default)]
    trace: Vec<Step>,
    #[serde(rename = "logicalCaseId")]
    logical_id: Option<String>,
    #[serde(rename = "deviceLabel")]
    device_label: Option<String>,
    #[serde(rename = "caseId", default)]
    id: String,
    title: String,
    project: String,
    file: String,
    line: usize,
    result: Option<String>,
    attempts: Vec<Attempt>,
}
#[derive(Default, Deserialize)]
struct Attempt {
    #[serde(default)]
    artifacts: Vec<artifacts::Artifact>,
    #[serde(rename = "durationMs")]
    duration_ms: Option<u64>,
    steps: Vec<Step>,
    checks: Vec<Value>,
    observations: Vec<Value>,
    error: Option<String>,
}
impl Attempt {
    // The card numbers rows as shown in the report, excluding internal runner hooks.
    fn displayed_step_number(&self, index: usize) -> usize {
        1 + self
            .steps
            .iter()
            .take(index)
            .filter(|step| step.in_tree())
            .count()
    }

    fn failed_step(&self) -> Option<usize> {
        let steps = &self.steps;
        // A failed Playwright assertion also marks its enclosing business step as failed.
        steps
            .iter()
            .position(|step| {
                step.error.is_some()
                    && step.evidence.iter().any(|record| {
                        record.kind == "check" && record.data["expected"] != record.data["actual"]
                    })
            })
            .or_else(|| {
                steps
                    .iter()
                    .position(|s| s.error.is_some() && !s.evidence.is_empty())
            })
            .or_else(|| steps.iter().position(|s| s.error.is_some()))
    }

    fn initial_step(&self) -> Option<usize> {
        self.failed_step()
            .or_else(|| {
                self.steps.iter().rposition(|s| {
                    self.duration_ms.is_none()
                        && s.at_ms.is_some()
                        && s.business()
                        && s.state(true) == StepState::Running
                })
            })
            .or_else(|| self.steps.iter().position(Step::business))
            .or_else(|| self.steps.iter().position(Step::in_tree))
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum StepState {
    Passed,
    Failed,
    Running,
    Skipped,
    #[serde(other)]
    Pending,
}

impl StepState {
    fn phase(self) -> &'static str {
        match self {
            Self::Passed => "passed",
            Self::Failed => "failed",
            Self::Running => "running",
            Self::Skipped => "skipped",
            Self::Pending => "not_run",
        }
    }

    fn settled(self, live: bool) -> Self {
        if !live && self == Self::Running {
            Self::Pending
        } else {
            self
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    at_ms: Option<u64>,
    #[serde(default)]
    skipped: bool,
    #[serde(default)]
    artifacts: Vec<artifacts::Artifact>,
    #[serde(default)]
    step_id: String,
    parent_id: Option<String>,
    title: String,
    semantic: Option<String>,
    category: Option<String>,
    duration_ms: Option<u64>,
    error: Option<String>,
    #[serde(default)]
    evidence: Vec<Record>,
}
impl Step {
    fn state(&self, live: bool) -> StepState {
        if self.skipped {
            StepState::Skipped
        } else if self.error.is_some() {
            StepState::Failed
        } else if self.duration_ms.is_some() {
            StepState::Passed
        } else if live {
            StepState::Running
        } else {
            StepState::Pending
        }
    }

    // Standalone Playwright attachments have a transport-generated title.
    // Keep the recorded title and step ID intact for matching and replay.
    fn label(&self) -> &str {
        if let Some(question) = self.title.strip_prefix("人工操作 · ") {
            return if question.starts_with("请在设备上登录测试账号") {
                "等待登录测试账号"
            } else {
                question
            };
        }
        if self.category.as_deref() == Some("test.attach") {
            for record in &self.evidence {
                if let Some(label) = record.data["label"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return label;
                }
            }
        }
        &self.title
    }

    fn initial_tab(&self) -> usize {
        if self.error.is_none()
            && !self.evidence.is_empty()
            && self.evidence.iter().all(|r| r.kind == "http")
        {
            2
        } else {
            0
        }
    }

    fn business(&self) -> bool {
        self.semantic.as_deref().map_or_else(
            || self.category.as_deref().is_none_or(|k| k == "test.step"),
            |kind| matches!(kind, "business" | "assertion"),
        )
    }
    fn in_tree(&self) -> bool {
        self.business() || !self.evidence.is_empty()
    }
}
#[derive(Deserialize)]
struct Record {
    kind: String,
    data: Value,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
enum Section {
    Devices,
    Experience,
    Cases,
}

enum Loaded {
    Runs(Arc<dashboard::Overview>),
    Report(Box<Report>),
}

// The report tree disappears in the compact detail view. Its disappearance
// can remove overflow and otherwise flip the next frame back to two columns.
// Keep the same 10 px scrollbar lane for the tree, detail and comparison.
fn page_gutter(report_open: bool, overflows: bool) -> f32 {
    if report_open || overflows { 10. } else { 0. }
}

fn page_inner_width(width: f32, gutter: f32, padding: f32) -> f32 {
    ((width - gutter).min(1180.) - 2. * padding).max(1.)
}

#[derive(Default)]
pub(crate) struct Page {
    pub(crate) projects: Vec<dashboard::ProjectRow>,
    pub(crate) project_focus: Option<FocusHandle>,
    overview: Arc<dashboard::Overview>,
    tab: usize,
    loaded: bool,
    tab_focus: Vec<FocusHandle>,
    definition: Option<definition::Definition>,
    catalog_query: Option<gpui_kit::Entity<gpui_kit::component::input::InputState>>,
    catalog_selection: HashMap<String, Vec<String>>,
    memo_query: Option<gpui_kit::Entity<gpui_kit::component::input::InputState>>,
    memo_open: HashSet<String>,
    memo_anchors: std::cell::RefCell<HashMap<String, ScrollHandle>>,
    project_anchor: ScrollHandle,
    team: Option<Arc<team::Status>>,
    team_focus: Option<FocusHandle>,
    publish_focus: Option<FocusHandle>,
    team_anchor: ScrollHandle,
    team_busy: bool,
    run_anchor: ScrollHandle,
    baseline_anchor: ScrollHandle,
    device_anchor: ScrollHandle,
    more_anchor: ScrollHandle,
    device_busy: bool,
    fleet_loading: bool,
    fleet_request: u64,
    experience_loading: bool,
    shots: dashboard::DeviceShots,
    resetting_device: Option<(String, String)>,
    pending_simulator: Option<dashboard::Device>,
    last_created: Option<(String, String)>,
    device_message: Option<String>,
    starting: bool,
    report: Option<Arc<Report>>,
    diagnosis_panel: Option<FocusHandle>,
    pending_diagnosis: Option<String>,
    deleting_diagnosis: bool,
    loading: bool,
    error: Option<String>,
    reconnecting: HashMap<Option<Section>, String>,
    requested: Option<String>,
    after_overview: Option<String>,
    initial_platform: Option<String>,
    filter: usize,
    reference: Option<ReportLink>,
    failed_only: bool,
    groups: HashSet<String>,
    expanded_cases: HashSet<usize>,
    tree_folds: HashMap<String, evidence::TreeFold>,
    step_focus: Option<FocusHandle>,
    report_scroll: ScrollHandle,
    tree_scroll: ScrollHandle,
    evidence_anchor: Option<gpui_kit::ScrollAnchor>,
    evidence_heading: Option<FocusHandle>,
    compare_focus: Option<FocusHandle>,
    picked: bool,
    evidence_tab: usize,
    http_open: Option<usize>,
    http_all: bool,
    http_filter: String,
    http_query: Option<gpui_kit::Entity<gpui_kit::component::input::InputState>>,
    artifact: artifacts::Selection,
    evidence_focus: Vec<FocusHandle>,
    comparison_steps: Option<Arc<[evidence::ChatStep; 2]>>,
    baseline: Option<Arc<Report>>,
    comparison_parent: Option<Box<Page>>,
    time_link_focus: Option<(String, FocusHandle)>,
    comparing: Option<String>,
    comparison_error: Option<String>,
    unchanged_expanded: bool,
    unchanged_focus: Option<[FocusHandle; 2]>,
    case: usize,
    step: Option<usize>,
    attempt: usize,
}
impl Page {
    pub(crate) fn new(cx: &mut Context<Dashboard>) -> Self {
        let report_scroll = ScrollHandle::new();
        Self {
            project_focus: Some(cx.focus_handle()),
            team_focus: Some(cx.focus_handle()),
            publish_focus: Some(cx.focus_handle()),
            evidence_anchor: Some(gpui_kit::ScrollAnchor::for_handle(report_scroll.clone())),
            report_scroll,
            evidence_heading: Some(cx.focus_handle()),
            compare_focus: Some(cx.focus_handle()),
            unchanged_focus: Some([cx.focus_handle(), cx.focus_handle()]),
            evidence_focus: (0..4).map(|_| cx.focus_handle()).collect(),
            tab: 4,
            tab_focus: (0..5).map(|_| cx.focus_handle()).collect(),
            ..Default::default()
        }
    }
    // An in-flight attempt can contain just runner hooks when first shown.
    // Re-evaluate the automatic selection as evidence arrives, but keep any
    // step explicitly picked in the tree, via a reference or in comparison.
    fn follow_attempt(&mut self, report: &Report) {
        if self.picked || self.step_focus.is_some() || self.comparison_steps.is_some() {
            return;
        }
        let Some(case) = report.cases.get(self.case) else {
            return;
        };
        self.attempt = case.attempts.len().saturating_sub(1);
        self.step = case.attempts.last().and_then(Attempt::initial_step);
    }
    fn select_case(&mut self, index: usize) {
        self.case = index;
        self.http_all = false;
        self.http_filter.clear();
        self.http_open = None;
        self.attempt = self
            .report
            .as_ref()
            .and_then(|r| r.cases.get(index))
            .map_or(0, |c| c.attempts.len().saturating_sub(1));
        self.select_attempt(self.attempt);
    }
    fn select_attempt(&mut self, index: usize) {
        self.comparison_steps = None;
        self.http_all = false;
        self.http_filter.clear();
        self.http_open = None;
        self.attempt = index;
        self.step = self
            .report
            .as_ref()
            .and_then(|r| r.cases.get(self.case))
            .and_then(|c| c.attempts.get(index))
            .and_then(Attempt::initial_step);
    }
}

#[derive(Clone)]
enum Select {
    Storage,
    History,
    Keep(String, bool),
    Source(uuid::Uuid),
    Agent,
    RunMenu,
    Definition(String),
    Launch(String),
    Devices,
    DeviceAction(String, String, String),
    Tab(usize),
    ClearExperience(Option<String>),
    MemoOpen(String),
    MemoState(String),
    Diagnoses,
    DiagnosisChat(uuid::Uuid),
    DiagnosisConfirm(Option<String>),
    DiagnosisDelete(String),
    Reload,
    Run(String),
    Back,
    Filter(usize),
    Case(usize),
    Step(usize, usize, FocusHandle, bool),
    Group(String),
    FailedOnly(bool),
    Evidence(usize),
    Http(usize),
    HttpScope,
    HttpFilter(String),
    HttpReset,
    OpenSource,
    RetryFailed,
    More,
    Artifact(String),
    Zoom,
    Steps,
    Ask,
    Compare,
    BaselineMenu,
    ToggleUnchanged(FocusHandle),
    ComparisonTime {
        run: String,
        case: String,
        step: String,
        peer_case: String,
    },
    ComparisonCase(String, bool, Option<String>, Option<(String, String)>),
    BackToReport,
    Attempt(usize),
}
fn trigger(
    element: gpui_kit::Stateful<gpui_kit::Div>,
    choice: Select,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let deleting = matches!(choice, Select::DiagnosisConfirm(Some(_)));
    let case_title = matches!(choice, Select::Definition(_));
    let retry = matches!(choice, Select::Reload);
    let memo_state = matches!(choice, Select::MemoState(_));
    // Row controls are drawn over the row's own toggle.
    let overlay = memo_state || matches!(choice, Select::ClearExperience(Some(_)));
    let key = choice.clone();
    element
        .test_support()
        .role(Role::Button)
        .tab_index(0)
        .cursor_pointer()
        .hover(move |el| {
            if case_title {
                el
            } else if deleting {
                el.text_color(color(theme::RED))
            } else if retry {
                el.bg(color(theme::RAISED_2)).border_color(color(0x3a3a40))
            } else if memo_state {
                el.bg(color(theme::RAISED)).text_color(color(theme::TEXT))
            } else {
                el.bg(color(theme::HOVER))
            }
        })
        .focus_visible(|el| el.border_1().border_color(color(theme::ACCENT_TEXT)))
        .on_click(cx.listener(move |ws, _, window, cx| {
            if overlay {
                cx.stop_propagation();
            }
            ws.test_report_select(choice.clone(), window, cx)
        }))
        .on_key_down(
            cx.listener(move |ws, event: &gpui_kit::KeyDownEvent, window, cx| {
                if matches!(event.keystroke.key.as_str(), "enter" | "space") {
                    cx.stop_propagation();
                    ws.test_report_select(key.clone(), window, cx);
                }
            }),
        )
        .into_any_element()
}
fn pill(
    id: String,
    label: String,
    selected: bool,
    choice: Select,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    trigger(
        h_flex()
            .id(id)
            .aria_label(label.clone())
            .aria_selected(selected)
            .px(px(10.))
            .h(px(28.))
            .rounded(px(7.))
            .when(selected, |el| el.bg(color(theme::RAISED_2)))
            .text_size(px(12.5))
            .child(label),
        choice,
        cx,
    )
}
fn dismiss_panel(event: &gpui_kit::KeyDownEvent, window: &mut Window, cx: &mut App) {
    if event.keystroke.key == "escape" {
        cx.stop_propagation();
        window.close_dialog(cx);
    }
}

fn frame() -> gpui_kit::Div {
    v_flex()
        .bg(color(theme::LANE))
        .w_full()
        .min_w_0()
        .rounded(px(12.))
        .border_1()
        .border_color(color(theme::LINE))
        .overflow_hidden()
}
fn status(state: &str) -> (&'static str, theme::Tone, IconName) {
    match state {
        "blocked" => ("环境阻塞", theme::ORANGE, Lucide::TriangleAlert),
        "case_error" => ("用例异常", theme::RED, Lucide::TriangleAlert),
        "assertion_failed" => ("断言失败", theme::RED, Lucide::X),
        "not_run" => ("未执行", theme::MUTED, Lucide::Minus),
        "passed" => ("通过", theme::GREEN, Lucide::Check),
        "failed" => ("失败", theme::RED, Lucide::X),
        "queued" => ("排队中", theme::MUTED, Lucide::Clock),
        "building" => ("构建中", theme::ACCENT_TEXT, Lucide::Wrench),
        "error" => ("出错", theme::RED, Lucide::TriangleAlert),
        "running" => ("运行中", theme::ACCENT_TEXT, Lucide::Clock),
        "flaky" => ("不稳定", theme::ORANGE, Lucide::TriangleAlert),
        "cancelled" => ("已取消", theme::MUTED, Lucide::Minus),
        "interrupted" => ("已中断", theme::MUTED, Lucide::Minus),
        "skipped" => ("已跳过", theme::MUTED, Lucide::Minus),
        "cancelling" => ("正在取消", theme::MUTED, Lucide::Clock),
        _ => ("待完成", theme::MUTED, Lucide::Clock),
    }
}
fn glyph(state: &str) -> gpui_kit::Div {
    let (_, tone, icon) = status(state);
    h_flex()
        .flex_none()
        .size(px(22.))
        .items_center()
        .justify_center()
        .rounded_full()
        .bg(theme::alpha(tone, 0.14))
        .child(Icon::new(icon).size(px(12.)).text_color(color(tone)))
}
fn value(v: &Value) -> String {
    v.as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v.to_string())
}
fn plain_error(text: &str) -> String {
    let mut chars = text.chars().peekable();
    let mut output = String::new();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' && chars.next_if_eq(&'[').is_some() {
            for c in chars.by_ref() {
                if ('@'..='~').contains(&c) {
                    break;
                }
            }
        } else if !ch.is_control() || ch == '\n' {
            output.push(ch);
        }
    }
    output
}

impl Dashboard {
    pub(crate) fn load_test_reports(
        &mut self,
        run: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.fetch_reports(run, false, window, cx);
    }
    fn refresh_fleet(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self
            .plugin_surface
            .open
            .as_ref()
            .and_then(|page| page.reports.as_ref())
            .is_some_and(|state| state.overview.split)
        {
            self.load_section(Section::Devices, true, window, cx);
        } else {
            self.fetch_reports(None, true, window, cx);
        }
    }
    // A page generation owns all its projections. Within one generation a
    // manual device refresh can also supersede an earlier inventory read.
    fn load_section(
        &mut self,
        section: Section,
        refresh: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(open) = self.plugin_surface.open.as_mut() else {
            return;
        };
        let Some(state) = open.reports.as_mut() else {
            return;
        };
        let generation = open.generation;
        let target = open.target.clone();
        if section == Section::Devices {
            if state.device_busy {
                return;
            }
            state.fleet_request += 1;
            state.fleet_loading = true;
        } else if section == Section::Experience {
            state.experience_loading = true;
        }
        let ticket = state.fleet_request;
        let watch = section == Section::Devices && state.tab == 2;
        cx.spawn_in(window, async move |ws, cx| {
            let mut args = json!({"section":section,"refresh":refresh});
            if watch {
                args["watch"] = json!(true);
            }
            let mut polls = 0;
            let result = loop {
                let Some(reply) = target
                    .fetch_visible(&ws, cx, generation, Some((section, ticket)), None, args)
                    .await
                else {
                    return;
                };
                if section != Section::Devices
                    || !matches!(&reply, Ok(Loaded::Runs(data)) if data.pending)
                {
                    break reply;
                }
                if let Ok(Loaded::Runs(data)) = reply
                    && data.partial
                {
                    let _ = ws.update_in(cx, |ws, _, cx| {
                        if let Some(page) = ws
                            .plugin_surface
                            .open
                            .as_mut()
                            .filter(|o| o.generation == generation)
                            .and_then(|o| o.reports.as_mut())
                            .filter(|p| {
                                p.fleet_request == ticket
                                    && p.error.is_none()
                                    && p.pending_simulator.is_none()
                            })
                        {
                            Arc::make_mut(&mut page.overview)
                                .merge(section, Arc::unwrap_or_clone(data));
                            cx.notify();
                        }
                    });
                }
                polls += 1;
                if polls > 60 {
                    break Err("读取设备超时".into());
                }
                let delay = if polls < 5 { 250 } else { 500 };
                cx.background_executor()
                    .timer(Duration::from_millis(delay))
                    .await;
                let current = ws
                    .read_with(cx, |ws, _| {
                        ws.plugin_surface
                            .open
                            .as_ref()
                            .filter(|open| open.generation == generation)
                            .and_then(|open| open.reports.as_ref())
                            .is_some_and(|state| {
                                state.fleet_request == ticket && state.error.is_none()
                            })
                    })
                    .unwrap_or(false);
                if !current {
                    return;
                }
                args = json!({"section":"deviceStatus"});
                if watch {
                    args["watch"] = json!(true);
                }
            };
            let _ = ws.update_in(cx, |ws, window, cx| {
                ws.recheck_plugin_page(cx);
                let Some(state) = ws
                    .plugin_surface
                    .open
                    .as_mut()
                    .filter(|open| open.generation == generation)
                    .and_then(|open| open.reports.as_mut())
                else {
                    return;
                };
                if state.error.is_some() {
                    return;
                }
                if section == Section::Devices && ticket != state.fleet_request {
                    return;
                }
                state.reconnecting.remove(&Some(section));
                if section == Section::Devices {
                    state.fleet_loading = false;
                    if state.creating_simulator() {
                        return;
                    }
                } else if section == Section::Experience {
                    state.experience_loading = false;
                }
                let unchanged = matches!(&result,Ok(Loaded::Runs(data)) if data.unchanged);
                if !unchanged {
                    cx.notify();
                }
                match result {
                    Ok(Loaded::Runs(data)) if data.unchanged => {}
                    Ok(Loaded::Runs(data)) => {
                        Arc::make_mut(&mut state.overview)
                            .merge(section, Arc::unwrap_or_clone(data));
                    }
                    Err(error) if error == "请先登录 Test Lab" => {
                        state.error = Some(error);
                        state.overview = Default::default();
                        state.shots = Default::default();
                        return;
                    }
                    Err(error) => {
                        window.push_notification(error, cx);
                        return;
                    }
                    Ok(Loaded::Report(_)) => unreachable!(),
                }
                if section != Section::Devices {
                    return;
                }
                state.reconcile_simulator();
                let captures = state.shots.refresh(&state.overview);
                let devices = &state.overview.devices;
                let active = devices
                    .iter()
                    .any(|d| matches!(d.state.as_str(), "booting" | "busy"));
                if active || state.tab == 2 {
                    cx.spawn_in(window, async move |ws, cx| {
                        cx.background_executor()
                            .timer(Duration::from_millis(if active { 2000 } else { 850 }))
                            .await;
                        let _ = ws.update_in(cx, |ws, w, cx| {
                            let current = ws
                                .plugin_surface
                                .open
                                .as_ref()
                                .filter(|o| o.generation == generation)
                                .and_then(|o| o.reports.as_ref())
                                .is_some_and(|p| {
                                    p.fleet_request == ticket
                                        && (active || p.tab == 2)
                                        && !p.device_busy
                                        && p.error.is_none()
                                });
                            if current {
                                ws.load_section(Section::Devices, active, w, cx);
                            }
                        });
                    })
                    .detach();
                }
                for key in captures {
                    ws.capture_device(key, window, cx);
                }
            });
        })
        .detach();
    }
    fn fetch_reports(
        &mut self,
        run: Option<String>,
        refresh: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.recheck_plugin_page(cx);
        let Some(page) = self.plugin_surface.open.as_mut() else {
            return;
        };
        let target = &page.target;
        let Some(state) = &mut page.reports else {
            return;
        };
        // The device might already be registered on the server before the
        // create reply identifies it. The reply always requests a fresh list.
        if run.is_none() && state.creating_simulator() {
            return;
        }
        // A chat link can arrive while opening the workspace's first overview.
        // Let that read populate the run list used by platform lanes and comparison.
        if !state.loaded && state.loading && state.requested.is_none() && run.is_some() {
            state.after_overview = run;
            return;
        }
        state.comparison_steps = None;
        if state.requested != run {
            state.comparison_parent = None;
        }
        state.after_overview = None;
        self.plugin_surface.generation += 1;
        page.generation = self.plugin_surface.generation;
        state.loading = true;
        state.error = None;
        state.reconnecting.clear();
        state.requested = run.clone();
        let args = if refresh && target.source.devices.is_some() {
            json!({"refresh":true})
        } else if run.is_none() && target.source.list == "workspace_snapshot" {
            json!({"section": if state.loaded { "overview" } else { "open" }})
        } else {
            json!({})
        };
        let (generation, target) = (page.generation, target.clone());
        cx.notify();
        cx.spawn_in(window, async move |ws, cx| {
            let Some(result) = target
                .fetch_visible(&ws, cx, generation, None, run.as_deref(), args)
                .await
            else {
                return;
            };
            let _ = ws.update_in(cx, |ws, window, cx| {
                ws.recheck_plugin_page(cx);
                let Some(state) = ws
                    .plugin_surface
                    .open
                    .as_mut()
                    .filter(|p| p.generation == generation)
                    .and_then(|p| p.reports.as_mut())
                else {
                    return;
                };
                state.reconnecting.remove(&None);
                state.loading = false;
                if state.creating_simulator() && state.requested.is_none() {
                    return;
                }
                let mut captures = Vec::new();
                let follow = state.after_overview.take();
                let mut split = false;
                let mut reload_team = false;
                match result {
                    Ok(Loaded::Runs(runs)) => {
                        if !state.loaded && state.tab == 4 && runs.catalog.is_none() {
                            state.tab = 0;
                        }
                        // Edited or published cases change the team's sync bar.
                        reload_team = state.loaded
                            && state.overview.catalog_fingerprint() != runs.catalog_fingerprint();
                        state.loaded = true;
                        state.install_overview(runs);
                        split = state.overview.split;
                        if !split {
                            state.reconcile_simulator();
                            captures = state.shots.refresh(&state.overview);
                        }
                        state.report = None;
                        if let Some(id) =
                            follow.or_else(|| state.reference.as_ref().map(|link| link.run.clone()))
                        {
                            ws.load_test_reports(Some(id), window, cx);
                            return;
                        }
                    }
                    Ok(Loaded::Report(report)) => {
                        state.definition = None;
                        let platform = state.initial_platform.take();
                        let case = report
                            .cases
                            .iter()
                            .position(|c| {
                                platform.as_ref().is_none_or(|p| p == &c.project)
                                    && c.result.as_deref() == Some("failed")
                            })
                            .or_else(|| {
                                report
                                    .cases
                                    .iter()
                                    .position(|c| platform.as_ref() == Some(&c.project))
                            })
                            .unwrap_or(0);
                        let same = state.report.as_ref().is_some_and(|old| {
                            old.run.run_id == report.run.run_id
                                && old.cases.get(state.case).is_some_and(|c| {
                                    report
                                        .cases
                                        .get(state.case)
                                        .is_some_and(|new| new.id == c.id)
                                })
                        });
                        if same
                            && state
                                .report
                                .as_ref()
                                .is_some_and(|old| old.run.ended_at.is_none())
                        {
                            state.follow_attempt(&report);
                        }
                        state.report = Some(Arc::from(report));
                        if !same {
                            state.tree_scroll = ScrollHandle::new();
                            if let Some(query) = &state.http_query {
                                query.update(cx, |input, cx| input.set_value("", window, cx));
                            }
                            state.select_case(case);
                            state.groups.clear();
                            state.expanded_cases.clear();
                            state.tree_folds.clear();
                            state.step_focus = None;
                            if let Some(selected) =
                                state.report.as_ref().and_then(|r| r.cases.get(case))
                            {
                                state.groups.insert(selected.project.clone());
                                state.expanded_cases.insert(case);
                            }
                            state.artifact = Default::default();
                            state.failed_only = false;
                            state.picked = false;
                            state.evidence_tab = 0;
                        }
                        if let Some(link) = state.reference.take() {
                            let located = state.report.as_ref().and_then(|r| r.locate_step(&link));
                            if let Some((group, index, step)) = located {
                                state.case = index;
                                state.attempt = link.attempt;
                                state.step = Some(step);
                                state.picked = true;
                                state.groups.clear();
                                state.expanded_cases.clear();
                                state.groups.insert(group);
                                state.expanded_cases.insert(index);
                            } else {
                                window.push_notification("这次运行中找不到引用的步骤", cx);
                            }
                        }
                    }
                    Err(_) if follow.is_some() => {
                        ws.load_test_reports(follow, window, cx);
                        return;
                    }
                    Err(error) => {
                        state.shots = Default::default();
                        state.error = Some(error);
                    }
                }
                let active = state.error.is_none()
                    && if let Some(r) = &state.report {
                        matches!(
                            r.run.state.as_str(),
                            "queued" | "building" | "running" | "cancelling"
                        )
                    } else {
                        state.overview.runs.iter().any(|r| {
                            matches!(
                                r.state.as_str(),
                                "queued" | "building" | "running" | "cancelling"
                            )
                        }) || !split
                            && state
                                .overview
                                .devices
                                .iter()
                                .any(|d| matches!(d.state.as_str(), "booting" | "busy"))
                    };
                let idle =
                    (!active && state.report.is_none() && state.error.is_none()).then(|| {
                        state
                            .overview
                            .runs
                            .iter()
                            .map(|r| (r.run_id.clone(), r.state.clone()))
                            .collect()
                    });
                // Device connections can change without a run or database update.
                if !split
                    && !active
                    && idle.is_some()
                    && state.tab == 2
                    && !state.overview.devices.is_empty()
                {
                    cx.spawn_in(window, async move |ws, cx| {
                        cx.background_executor()
                            .timer(Duration::from_secs(12))
                            .await;
                        let _ = ws.update_in(cx, |ws, w, cx| {
                            let visible = ws
                                .plugin_surface
                                .open
                                .as_ref()
                                .filter(|o| o.generation == generation)
                                .and_then(|o| o.reports.as_ref())
                                .is_some_and(|p| p.tab == 2 && !p.device_busy && !p.loading);
                            if visible {
                                ws.refresh_fleet(w, cx);
                            }
                        });
                    })
                    .detach();
                }
                if active {
                    let requested = state.requested.clone();
                    // Bypass the inventory cache while booting. Android can
                    // come online between two otherwise identical snapshots.
                    let check_boot = !split
                        && requested.is_none()
                        && state.overview.devices.iter().any(|d| d.state == "booting");
                    cx.spawn_in(window, async move |ws, cx| {
                        cx.background_executor().timer(Duration::from_secs(2)).await;
                        let _ = ws.update_in(cx, |ws, w, cx| {
                            if ws
                                .plugin_surface
                                .open
                                .as_ref()
                                .is_some_and(|o| o.generation == generation)
                            {
                                ws.fetch_reports(requested, check_boot, w, cx);
                            }
                        });
                    })
                    .detach();
                }
                if split {
                    if state.overview.cached {
                        ws.load_test_reports(None, window, cx);
                        return;
                    }
                    let mysql = state.overview.mysql;
                    ws.load_section(Section::Experience, false, window, cx);
                    if mysql {
                        ws.load_section(Section::Cases, false, window, cx);
                    }
                    ws.load_section(Section::Devices, refresh, window, cx);
                }
                if let Some(known) = idle
                    && let Some(target) = ws.plugin_surface.open.as_ref().map(|o| &o.target)
                {
                    ws.watch_idle_runs(target.clone(), generation, known, window, cx);
                }
                for key in captures {
                    ws.capture_device(key, window, cx);
                }
                if reload_team {
                    ws.load_team(window, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }
    fn ask_comparison(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.plugin_surface.open.as_ref() else {
            return;
        };
        let target = &page.target;
        let Some(steps) = page
            .reports
            .as_ref()
            .and_then(|p| p.comparison_steps.clone())
        else {
            return;
        };
        let target = target.clone();

        let origin = target.clone();
        let requested = steps.clone();
        cx.spawn_in(window, async move |ws, cx| {
            let result = cx
                .background_spawn(async move { evidence::comparison_files(&target, &requested) })
                .await;
            let _ = ws.update_in(cx, |ws, w, cx| {
                let active = ws
                    .plugin_surface
                    .open
                    .as_ref()
                    .and_then(|o| o.reports.as_ref())
                    .filter(|p| p.comparing.is_none() && p.picked)
                    .and_then(|p| p.comparison_steps.as_ref());
                if !active.is_some_and(|s| Arc::ptr_eq(s, &steps)) {
                    return;
                }
                let files = match result {
                    Ok(files) => files,
                    Err(err) => {
                        w.push_notification(format!("无法读取对比证据：{err}"), cx);
                        return;
                    }
                };

                origin.navigate(
                    Navigation::Draft {
                        source: steps[0].source,
                        files,
                        text: "请对照这两次运行的断言和截图，解释这一步的差异。".into(),
                    },
                    w,
                    cx,
                );
            });
        })
        .detach();
    }

    fn test_report_select(&mut self, select: Select, window: &mut Window, cx: &mut Context<Self>) {
        self.recheck_plugin_page(cx);
        let Some(page) = self.plugin_surface.open.as_mut() else {
            return;
        };
        let Some(state) = page.reports.as_mut() else {
            return;
        };
        match select {
            Select::History => {
                if let Some(r) = state.report.as_ref() {
                    replay::history(page.target.clone(), r, &[], window, cx)
                }
            }
            Select::Storage => {
                storage::open(page.target.clone(), Some(cx.weak_entity()), window, cx)
            }
            Select::Keep(id, keep) => storage::pin(page.target.clone(), id, keep, window, cx),
            Select::Agent => {
                let draft = page
                    .target
                    .source
                    .write_prompt
                    .clone()
                    .unwrap_or_else(|| "/test".into());

                let target = &page.target;
                target.navigate(
                    Navigation::Draft {
                        source: None,
                        text: draft,
                        files: vec![],
                    },
                    window,
                    cx,
                );
            }
            Select::Source(id) => {
                let target = &page.target;
                target.navigate(Navigation::Conversation(id), window, cx);
            }
            Select::Devices => {
                if !state.device_busy && !state.fleet_loading {
                    self.refresh_fleet(window, cx);
                }
                self.fleet_menu(window, cx);
            }
            Select::DeviceAction(action, platform, id) => {
                self.fleet_select(action, platform, id, window, cx)
            }
            Select::RunMenu => self.test_run_menu(window, cx),
            Select::Definition(key) => {
                state.open_definition(key, &page.target.source.platforms);
                window.focus(&self.plugin_surface.focus, cx);
            }
            Select::Launch(key) => {
                if !state.starting {
                    dashboard::launch_dialog(state, &page.target, &key, window, cx);
                }
            }
            Select::ClearExperience(id) => self.confirm_experience(id, window, cx),
            Select::MemoOpen(id) => {
                if !state.memo_open.remove(&id) {
                    state.memo_open.insert(id);
                }
            }
            Select::MemoState(id) => self.memo_state_menu(id, window, cx),
            Select::Tab(tab) => {
                state.shots = Default::default();
                state.tab = tab;
                state.tab_focus[tab].focus(window, cx);
                if tab == 2 {
                    state.shots.request_on_entry();
                    if !state.device_busy && !state.loading && !state.fleet_loading {
                        self.refresh_fleet(window, cx);
                    }
                }
            }
            Select::Run(id) if state.overview.runs.iter().any(|r| r.run_id == id) => {
                state.shots = Default::default();
                self.load_test_reports(Some(id), window, cx)
            }
            Select::Reload => {
                let run = state.requested.clone();
                self.load_test_reports(run, window, cx);
            }
            Select::Back if state.definition.is_some() => {
                state.definition = None;
                window.focus(&self.plugin_surface.focus, cx);
            }
            Select::Back => {
                state.comparing = None;
                state.baseline = None;
                self.load_test_reports(None, window, cx);
                window.focus(&self.plugin_surface.focus, cx);
            }
            Select::Filter(i) => state.filter = i,
            Select::Case(i) => {
                let open = !state.expanded_cases.remove(&i);
                if open {
                    state.expanded_cases.insert(i);
                }
                evidence::toggle_fold(&mut state.tree_folds, format!("case-{i}"), open);
            }
            Select::Group(group) => {
                let open = !state.groups.remove(&group);
                evidence::toggle_fold(&mut state.tree_folds, format!("group-{group}"), open);
                if open {
                    state.groups.insert(group);
                }
            }
            Select::FailedOnly(only) => state.failed_only = only,
            Select::Step(c, i, focus, compact) => {
                if state.case != c {
                    state.select_case(c);
                }
                state.comparison_steps = None;
                state.step = Some(i);
                state.http_all = false;
                state.http_filter.clear();
                state.http_open = None;
                state.step_focus = Some(focus);
                if compact && let Some(heading) = state.evidence_heading.clone() {
                    window.on_next_frame(move |w, cx| w.focus(&heading, cx));
                }
                state.picked = true;
                state.evidence_tab = evidence::initial_tab(state);
            }
            Select::Steps => {
                state.comparison_steps = None;
                state.picked = false;
                if let Some(focus) = state.step_focus.clone() {
                    window.on_next_frame(move |w, cx| w.focus(&focus, cx));
                }
            }
            Select::Diagnoses => evidence::open_diagnoses(page, window, cx),
            Select::DiagnosisChat(id) => {
                window.close_dialog(cx);
                page.target
                    .navigate(Navigation::Conversation(id), window, cx);
            }
            Select::DiagnosisConfirm(id) => {
                if !state.deleting_diagnosis {
                    state.pending_diagnosis = id;
                    if let Some(focus) = &state.diagnosis_panel {
                        window.focus(focus, cx);
                    }
                }
            }
            Select::DiagnosisDelete(id) => evidence::delete_diagnosis(page, id, window, cx),
            Select::More => report_menu::open(self, window, cx),
            Select::RetryFailed => {
                let target = &page.target;
                let Some(report) = &state.report else { return };
                let target = target.clone();
                let args = json!({"runId":report.run.run_id});
                self.start_desktop_tests(
                    &target,
                    target.source.retry.clone(),
                    args,
                    None,
                    window,
                    cx,
                );
            }
            Select::OpenSource => {
                if let (Some(root), Some(case)) = (
                    page.project.clone(),
                    state.definition.as_ref().and_then(|d| d.cases.get(state.case))
                        .or_else(|| state.report.as_ref().and_then(|r| r.cases.get(state.case))),
                ) {
                    open_code(
                        CodeFile::Project {
                            root,
                            file: case.file.clone(),
                            line: case.line,
                        },
                        window,
                        cx,
                    );
                }
            }
            Select::HttpScope => {
                state.http_all = !state.http_all;
                state.http_open = None;
                state.http_filter.clear();
            }
            Select::HttpFilter(filter) => {
                state.http_open = None;
                state.http_filter = filter;
            }
            Select::HttpReset => {
                state.http_open = None;
                state.http_filter.clear();
                if let Some(query) = &state.http_query {
                    query.update(cx, |input, cx| input.set_value("", window, cx));
                }
            }
            Select::Http(i) => state.http_open = (state.http_open != Some(i)).then_some(i),
            Select::Evidence(tab) => {
                state.evidence_tab = tab;
                state.evidence_focus[tab].focus(window, cx);
                if matches!(tab, 1 | 3)
                    && let Some(id) = artifacts::visible(state).first().map(|a| a.id.clone())
                {
                    self.read_test_artifact(id, window, cx);
                }
            }
            Select::Artifact(id) => self.read_test_artifact(id, window, cx),
            Select::Zoom => artifacts::zoom(&page.target, state, window, cx),
            Select::Ask if state.definition.is_some() => {
                if let Some(draft) = state.definition.as_ref().and_then(|d| d.draft(state)) {
                    page.target.navigate(draft, window, cx);
                }
            }
            Select::Ask if state.comparison_steps.is_some() => self.ask_comparison(window, cx),
            Select::Ask => {
                let target = &page.target;
                let Some(file) = evidence::reference(state, target) else {
                    return;
                };

                target.navigate(
                    Navigation::Draft {
                        source: state.report.as_ref().and_then(|r| r.source_conversation),
                        files: vec![file],
                        text: "帮我分析这一步的结果。".into(),
                    },
                    window,
                    cx,
                );
            }
            Select::Compare if state.comparison_parent.is_some() => {
                if let Some(parent) = state.comparison_parent.take() {
                    *state = *parent;
                    if let Some((_, focus)) = state.time_link_focus.clone() {
                        window.on_next_frame(move |w, cx| w.focus(&focus, cx));
                    }
                }
            }
            Select::Compare => {
                let Some(report) = &state.report else {
                    return;
                };
                let Some(other) = state
                    .overview
                    .runs
                    .iter()
                    .find(|r| {
                        r.run_id != report.run.run_id
                            && r.started_at < report.run.started_at
                            && r.ended_at.is_some()
                    })
                    .or_else(|| {
                        state
                            .overview
                            .runs
                            .iter()
                            .find(|r| r.run_id != report.run.run_id && r.ended_at.is_some())
                    })
                else {
                    window.push_notification("还没有可对比的其他运行", cx);
                    return;
                };
                let id = other.run_id.clone();
                self.load_baseline(id, window, cx);
            }
            Select::ToggleUnchanged(focus) => {
                state.unchanged_expanded = !state.unchanged_expanded;
                window.focus(&focus, cx);
            }
            Select::BaselineMenu => self.choose_baseline(window, cx),
            Select::ComparisonCase(case_id, in_baseline, step_id, peer) => {
                let target = &page.target;
                let pair = (|| {
                    let old = state.baseline.as_ref()?;
                    let new = state.report.as_ref()?;
                    let (selected, other) = if in_baseline { (old, new) } else { (new, old) };
                    let (peer_case, peer_step) = peer.as_ref()?;
                    Some(Arc::new([
                        evidence::ChatStep::from_comparison(
                            selected,
                            &case_id,
                            step_id.as_deref()?,
                            in_baseline,
                            target,
                        )?,
                        evidence::ChatStep::from_comparison(
                            other,
                            peer_case,
                            peer_step,
                            !in_baseline,
                            target,
                        )?,
                    ]))
                })();
                if in_baseline {
                    let Some(base) = state.baseline.take() else {
                        return;
                    };
                    state.requested = Some(base.run.run_id.clone());
                    state.report = Some(base);
                }
                self.show_comparison_case(case_id, step_id, pair, window, cx);
            }
            Select::ComparisonTime {
                run,
                case,
                step,
                peer_case,
            } => {
                let target = &page.target;
                let (Some(base), Some(current)) = (&state.baseline, &state.report) else {
                    return;
                };
                let in_baseline = base.run.run_id == run;
                let (report, other) = if in_baseline {
                    (base, current)
                } else {
                    (current, base)
                };
                if report.run.run_id != run {
                    return;
                }
                let report = report.clone();
                let pair = (|| {
                    let selected = report.cases.iter().find(|c| c.id == case)?;
                    let peer = other.cases.iter().find(|c| c.id == peer_case)?;
                    let peer_step = comparison::time_target(peer, Some(selected))?;
                    Some(Arc::new([
                        evidence::ChatStep::from_comparison(
                            &report,
                            &case,
                            &step,
                            in_baseline,
                            target,
                        )?,
                        evidence::ChatStep::from_comparison(
                            other,
                            &peer_case,
                            &peer_step.step_id,
                            !in_baseline,
                            target,
                        )?,
                    ]))
                })();
                let mut child = Page::new(cx);
                child.loaded = true;
                child.overview = state.overview.clone();
                child.report = Some(report);
                child.requested = Some(run.clone());
                state.time_link_focus = Some((comparison::time_id(&run, &case), cx.focus_handle()));
                let parent = std::mem::replace(state, child);
                state.comparison_parent = Some(Box::new(parent));
                self.show_comparison_case(case, Some(step), pair, window, cx);
            }
            Select::BackToReport => {
                state.baseline = None;
                state.comparing = None;
                state.comparison_error = None;
                if let Some(focus) = state.compare_focus.clone() {
                    window.on_next_frame(move |w, cx| w.focus(&focus, cx));
                }
            }

            Select::Attempt(i) => state.select_attempt(i),
            Select::Run(_) => return,
        }
        cx.notify();
    }
    fn show_comparison_case(
        &mut self,
        case_id: String,
        step_id: Option<String>,
        pair: Option<Arc<[evidence::ChatStep; 2]>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self
            .plugin_surface
            .open
            .as_mut()
            .and_then(|p| p.reports.as_mut())
        else {
            return;
        };
        let Some(report) = &state.report else { return };
        let Some(index) = report.cases.iter().position(|c| c.id == case_id) else {
            return;
        };
        state.groups.insert(report.cases[index].project.clone());
        state.expanded_cases.insert(index);
        let target_step = step_id.and_then(|id| {
            report.cases[index]
                .attempts
                .last()?
                .steps
                .iter()
                .position(|s| s.step_id == id)
        });
        state.select_case(index);
        state.comparison_steps = pair;
        if target_step.is_some() {
            state.step = target_step;
        }
        state.comparing = None;
        state.baseline = None;
        state.failed_only = false;
        state.picked = true;
        state.evidence_tab = evidence::initial_tab(state);
        state.artifact = Default::default();
        if let Some(focus) = state.evidence_heading.clone() {
            window.on_next_frame(move |w, cx| w.focus(&focus, cx));
        }
        if target_step.is_some()
            && let Some(anchor) = state.evidence_anchor.clone()
        {
            window.on_next_frame(move |w, cx| {
                anchor.scroll_to(w, cx);
                w.on_next_frame(|w, _| w.refresh());
            });
        }
        if target_step.is_some()
            && let Some((_, _, attempt, step)) = evidence::selection(state)
            && let Some(image) = artifacts::step_images(attempt, step).first()
        {
            let id = image.id.clone();
            state.evidence_tab = 1;
            self.read_test_artifact(id, window, cx);
        }
    }
    pub(crate) fn render_test_reports(
        &self,
        page: &OpenPage,
        state: &Page,
        width: f32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let scroll = state.definition.as_ref().map_or(&state.report_scroll, |d| &d.scroll);
        let gutter = page_gutter(
            state.report.is_some() || state.definition.is_some(),
            scroll.max_offset().y > px(0.),
        );
        let padding = if width < 600. { 20. } else { 40. };
        let inner = page_inner_width(width, gutter, padding);
        let mut body = v_flex()
            .w_full()
            .max_w(px(1180.))
            .mx_auto()
            .px(px(padding))
            .pt(px(60.))
            .pb(px(64.))
            .gap(px(20.));
        let locked = state
            .error
            .as_deref()
            .is_some_and(|e| e.contains("请先登录 Test Lab"));
        // A direct run link skips the overview, so `loaded` can stay false
        // for the entire report. Keep the header mounted between polls.
        if !locked
            && state.definition.is_none()
            && (state.report.is_some()
                || state.loaded
                || !state.loading
                || !state.reconnecting.is_empty())
        {
            body = body.child(dashboard::header(self, page, state, inner, cx));
        }
        if locked {
            let message = match state.team.as_ref().filter(|t| t.bound()) {
                Some(team) => format!(
                    "{} 连接了团队 {}，登录后就能运行团队用例。",
                    self.project_title(&page.target.project),
                    team.label()
                ),
                None => "这个项目连接了团队，登录后就能运行团队用例。".into(),
            };
            body = body.child(panel_message(
                Lucide::Users,
                "登录 Test Lab",
                &message,
                Some(
                    h_flex()
                        .gap(px(8.))
                        .child(
                            gpui_kit::component::button::Button::new("tl-team-local")
                                .outline()
                                .label("改回只在本机")
                                .on_click(cx.listener(|ws, _, w, cx| ws.team_unbind_prompt(w, cx))),
                        )
                        .child(
                            gpui_kit::component::button::Button::new("tl-team-login")
                                .outline()
                                .label("登录…")
                                .on_click(cx.listener(|ws, _, w, cx| {
                                    ws.team_dialog(team::Kind::Connect, w, cx)
                                })),
                        )
                        .into_any_element(),
                ),
            ));
        } else if let Some(definition) = &state.definition {
            body = body
                .child(definition.breadcrumb(self.project_title(&page.target.project), cx))
                .child(evidence::split(state, inner, window, cx));
        } else if let Some(error) = state
            .error
            .as_ref()
            .or_else(|| state.reconnecting.values().next())
        {
            body = body.child(panel_message(
                Lucide::TriangleAlert,
                "读取测试记录失败",
                error,
                Some(trigger(
                    h_flex()
                        .id("tl-retry")
                        .aria_label("重试")
                        .flex_none()
                        .px(px(10.))
                        .h(px(26.))
                        .rounded(px(7.))
                        .border_1()
                        .border_color(color(theme::LINE))
                        .bg(color(theme::RAISED))
                        .text_color(color(theme::TEXT_2))
                        .text_size(px(12.))
                        .font_weight(FontWeight::MEDIUM)
                        .child("重试"),
                    Select::Reload,
                    cx,
                )),
            ));
        } else if let Some(report) = &state.report {
            body = body.child(if state.comparing.is_some() {
                comparison::view(state, report, inner, cx)
            } else {
                report_view(state, report, inner, window, cx)
            });
        } else {
            {
                let target = &page.target;
                body = body.child(dashboard::body(
                    state,
                    target,
                    self.project_title(&target.project),
                    inner,
                    window,
                    cx,
                ));
            }
        }
        div()
            .id("native-test-reports")
            .track_scroll(scroll)
            .test_support()
            .key_context("DolinaPluginPage")
            .flex_1()
            .min_w_0()
            .h_full()
            .pr(px(gutter))
            .overflow_y_scroll()
            .child(body)
            .into_any_element()
    }
}

fn ring_caption(passed: usize, total: usize) -> (String, &'static str) {
    if total == 0 {
        ("0".into(), "未执行")
    } else {
        (format!("{passed}/{total}"), "通过")
    }
}

fn ring(passed: usize, failed: usize, total: usize, size: f32, id: &str, cx: &App) -> AnyElement {
    let reduced = cx.reduce_motion();
    let (count, label) = ring_caption(passed, total);
    let drawing = gpui_kit::canvas(
        |_, _, _| {},
        move |b, _, w, cx| {
            let r = size * 36. / 84.;
            // Start the entrance on the first result, not on the empty loading frame.
            let has_results = total > 0 && (passed > 0 || failed > 0);
            let age = (!reduced && has_results).then(|| {
                let start = w.use_keyed_state("tl-ring-start", cx, |_, _| Instant::now());
                start.read(cx).elapsed().as_secs_f32()
            });
            let fraction = |delay: f32| {
                age.map_or(1., |age| {
                    theme::ease(((age - delay) / 0.9).clamp(0., 1.), [0.2, 0.8, 0.2, 1.])
                })
            };
            let mut arc = |start: f32, length: f32, tone| {
                if length <= 0. {
                    return;
                }
                let line_width = size * 7. / 84.;
                let mut path = gpui_kit::PathBuilder::stroke(px(line_width)).with_style(
                    gpui_kit::PathStyle::Stroke(gpui_kit::StrokeOptions {
                        line_width,
                        line_cap: gpui_kit::LineCap::Round,
                        ..Default::default()
                    }),
                );
                let count = (length * 100.).ceil() as usize;
                for i in 0..=count {
                    let theta =
                        (start + length * i as f32 / count as f32 - 0.25) * std::f32::consts::TAU;
                    let p = point(
                        b.center().x + px(r * theta.cos()),
                        b.center().y + px(r * theta.sin()),
                    );
                    if i == 0 {
                        path.move_to(p)
                    } else {
                        path.line_to(p)
                    }
                }
                if let Ok(path) = path.build() {
                    w.paint_path(path, color(tone));
                }
            };
            arc(0., 1., theme::TRACK);
            if !has_results {
                return;
            }
            let n = total as f32;
            let ok = passed as f32 / n;
            let circumference = 36. * std::f32::consts::TAU;
            let gap = 3. / circumference;
            arc(0., (ok - gap).max(0.) * fraction(0.), theme::GREEN);
            if failed > 0 {
                let length = (failed as f32 / n - gap).max(2. / circumference);
                arc(ok, length * fraction(0.15), theme::RED);
            }
            let duration = if failed > 0 { 1.05 } else { 0.9 };
            if age.is_some_and(|age| age < duration) {
                w.request_animation_frame();
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full();
    v_flex()
        .id(format!("tl-ring-{id}"))
        .size(px(size))
        .flex_none()
        .relative()
        .items_center()
        .justify_center()
        .child(drawing)
        .child(
            div()
                .text_size(px(if size < 80. { 16. } else { 20. }))
                .font_weight(FontWeight::SEMIBOLD)
                .child(count),
        )
        .child(detail(label).text_size(px(11.)))
        .into_any_element()
}
fn report_view(
    page: &Page,
    report: &Report,
    width: f32,
    window: &mut Window,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let r = &report.run;
    if r.archived {
        return v_flex()
            .gap(px(16.))
            .child(h_flex().child(dashboard::button(
                "tl-back",
                "运行",
                Lucide::ChevronLeft,
                false,
                true,
                Select::Back,
                cx,
            )))
            .child(detail(format!(
                "{} · {} 项检查 · {} 项通过 · {} 项失败",
                r.title, report.summary.total, report.summary.passed, report.summary.failed
            )))
            .child(detail("详细记录已清理，保留当时的结论。"))
            .child(h_flex().child(dashboard::button(
                "tl-storage",
                "存储与清理",
                Lucide::Archive,
                false,
                true,
                Select::Storage,
                cx,
            )))
            .into_any_element();
    }
    let source = page.overview.runs.iter().find(|s| s.run_id == r.run_id);
    let title = source
        .map(|r| r.title.as_str())
        .filter(|t| !t.is_empty())
        .or_else(|| (!r.title.is_empty()).then_some(r.title.as_str()))
        .unwrap_or("运行报告");
    let (status, tone, _) = status(r.outcome.as_deref().unwrap_or(&r.state));
    let summary = &report.summary;
    let chip = if matches!(
        r.outcome.as_deref(),
        Some("blocked" | "case_error" | "assertion_failed" | "not_run")
    ) {
        status.into()
    } else if summary.failed > 0 {
        format!("{} 项失败", summary.failed)
    } else if r.state == "passed" {
        "全部通过".into()
    } else {
        status.into()
    };
    let narrow = width <= evidence::SINGLE_COLUMN;
    let mut info = v_flex()
        .flex_1()
        .min_w_0()
        .child(
            h_flex()
                .flex_wrap()
                .gap(px(8.))
                .child(
                    div()
                        .text_size(px(18.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(title.to_owned()),
                )
                .child(
                    detail(chip)
                        .px(px(8.))
                        .py(px(2.))
                        .rounded_full()
                        .text_color(color(tone))
                        .bg(alpha(tone, 0.1)),
                ),
        )
        .child(
            h_flex()
                .flex_wrap()
                .gap(px(10.))
                .mt(px(6.))
                .child(detail(dashboard::when(r)))
                .when_some(r.ended_at, |el, end| {
                    el.child(detail(format!(
                        "用时 {}",
                        dashboard::elapsed((end - r.started_at).num_milliseconds())
                    )))
                })
                .when_some(report.source_title.as_ref(), |row, title| {
                    row.child(
                        h_flex()
                            .gap(px(4.))
                            .child(Icon::new(Lucide::MessageCircle).size(px(12.)))
                            .child(detail(format!("对话「{title}」"))),
                    )
                })
                .when_some(r.source.as_ref(), |row, source| {
                    row.child(
                        h_flex()
                            .gap(px(4.))
                            .child(Icon::new(Lucide::GitBranch).size(px(12.)))
                            .child(detail(source.summary(&report.platforms))),
                    )
                })
                .when(r.source.is_none(), |row| {
                    row.child(detail(r.environment.clone()))
                })
                .child(detail("不调用模型")),
        );
    {
        let platforms = if r.platforms.is_empty() {
            source.map_or(&[][..], |run| run.platforms.as_slice())
        } else {
            &r.platforms
        };
        let planned = report.planned_lanes();
        let mut lanes: Vec<_> = platforms
            .iter()
            .filter(|p| !planned.contains_key(&p.name))
            .chain(planned.values())
            .collect();
        lanes.sort_by_key(|lane| dashboard::platform_rank(&report.platforms, &lane.name));
        for lane in lanes {
            let mut bar = h_flex().flex_1().min_w_0().gap(px(3.));
            for (i, result) in lane.results.iter().enumerate() {
                let segment = div()
                    .h(px(8.))
                    .rounded(px(2.))
                    .bg(color(if result == "not_run" {
                        theme::RAISED_2
                    } else {
                        self::status(result).1
                    }));
                let segment = if cx.reduce_motion() {
                    segment.w_full().into_any_element()
                } else {
                    let delay = (i as f32 * 0.022).min(0.55);
                    segment
                        .with_animation(
                            format!("tl-lane-{}-{}-{i}", r.run_id, lane.name),
                            Animation::new(Duration::from_secs_f32(0.35 + delay)),
                            move |el, t| {
                                let progress = theme::ease(
                                    ((t * (0.35 + delay) - delay) / 0.35).clamp(0., 1.),
                                    [0.2, 0.8, 0.2, 1.],
                                );
                                el.w(relative(progress)).opacity(progress)
                            },
                        )
                        .into_any_element()
                };
                bar = bar.child(div().flex_1().child(segment));
            }
            let device = report
                .cases
                .iter()
                .filter(|case| case.project == lane.name)
                .find_map(|case| case.device_label.as_deref())
                .or_else(|| {
                    (!dashboard::platform_uses_device(&report.platforms, &lane.name))
                        .then_some(r.environment.as_str())
                });
            let label = h_flex()
                .gap(px(5.))
                .w(px(if narrow { 96. } else { 210. }))
                .min_w_0()
                .child(detail(
                    dashboard::platform_label(&report.platforms, &lane.name).to_owned(),
                ))
                .when(!narrow, |row| {
                    row.when_some(device, |row, name| {
                        row.child(
                            detail(name.to_owned())
                                .min_w_0()
                                .truncate()
                                .text_color(color(theme::FAINT))
                                .text_size(px(11.5)),
                        )
                    })
                });
            let count = if lane.failed > 0 {
                format!("{} 失败/{}", lane.failed, lane.total)
            } else {
                format!("{}/{}", lane.passed, lane.total)
            };
            info = info.child(
                h_flex()
                    .mt(px(9.))
                    .gap(px(if narrow { 10. } else { 14. }))
                    .child(label)
                    .child(bar)
                    .child(
                        detail(count)
                            .font_family(theme::mono(cx))
                            .text_right()
                            .when(lane.failed > 0, |el| el.text_color(color(theme::RED)))
                            .w(px(if narrow { 60. } else { 76. })),
                    ),
            );
        }
    }
    let mut row = h_flex()
        .items_start()
        .gap(px(if narrow { 14. } else { 20. }))
        .child(ring(
            summary.passed,
            summary.failed,
            summary.total,
            if narrow { 64. } else { 84. },
            &r.run_id,
            cx,
        ))
        .child(info);
    let action = dashboard::button_control(
        "tl-compare",
        "对比…",
        Lucide::ArrowLeftRight,
        false,
        true,
        Select::Compare,
        cx,
    )
    .when_some(page.compare_focus.as_ref(), |b, h| b.track_focus(h));
    let actions = h_flex()
        .gap(px(8.))
        .flex_wrap()
        .child(action)
        .when(summary.failed > 0 && r.state == "failed", |row| {
            row.child(dashboard::button(
                "tl-retry-failed",
                "重跑失败",
                Lucide::RefreshCw,
                false,
                true,
                Select::RetryFailed,
                cx,
            ))
        })
        .child(trigger(
            h_flex()
                .id("tl-report-more")
                .track_scroll(&page.more_anchor)
                .size(px(28.))
                .justify_center()
                .rounded(px(7.))
                .aria_label("更多操作")
                .child(Icon::new(Lucide::Ellipsis).size(px(16.))),
            Select::More,
            cx,
        ));
    let mut header = frame()
        .rounded(px(14.))
        .gap(px(14.))
        .p(px(if narrow { 16. } else { 20. }))
        .bg(gpui_kit::linear_gradient(
            110.,
            gpui_kit::linear_color_stop(color(theme::LANE).blend(alpha(tone, 0.1)), 0.),
            gpui_kit::linear_color_stop(color(theme::LANE), 0.58),
        ));
    if narrow {
        header = header.child(row).child(actions);
    } else {
        row = row.child(actions);
        header = header.child(row);
    }
    let (back_label, back_action) = if page.comparison_parent.is_some() {
        ("两次对比", Select::Compare)
    } else {
        ("运行", Select::Back)
    };
    v_flex()
        .gap(px(16.))
        .child(
            h_flex()
                .gap(px(8.))
                .child(dashboard::button(
                    "tl-back",
                    back_label,
                    Lucide::ChevronLeft,
                    false,
                    true,
                    back_action,
                    cx,
                ))
                .child(
                    detail(format!("/   {}", r.run_id))
                        .min_w_0()
                        .flex_1()
                        .truncate(),
                )
                .when(!report.history.is_empty(), |row| {
                    row.child(dashboard::button(
                        "tl-all-debug",
                        "调试记录",
                        Lucide::Clock,
                        false,
                        true,
                        Select::History,
                        cx,
                    ))
                })
                .when(r.ended_at.is_some(), |row| {
                    row.child(dashboard::button(
                        "tl-keep",
                        if r.kept {
                            "取消保留"
                        } else {
                            "标记保留"
                        },
                        Lucide::Shield,
                        false,
                        true,
                        Select::Keep(r.run_id.clone(), !r.kept),
                        cx,
                    ))
                })
                .when(!report.diagnoses.is_empty(), |row| {
                    let label = format!("Agent 诊断 {}", report.diagnoses.len());
                    row.child(trigger(
                        h_flex()
                            .id("tl-diagnoses")
                            .aria_label(label.clone())
                            .flex_none()
                            .gap(px(6.))
                            .h(px(26.))
                            .px(px(10.))
                            .rounded(px(7.))
                            .text_size(px(12.))
                            .text_color(color(theme::MUTED))
                            .child(Icon::new(Lucide::Bot).size(px(14.)))
                            .child(label),
                        Select::Diagnoses,
                        cx,
                    ))
                }),
        )
        .child(header)
        .child(evidence::split(page, width, window, cx))
        .children(report.errors.iter().map(|e| detail(plain_error(e))))
        .into_any_element()
}
enum CodeFile {
    Project {
        root: PathBuf,
        file: String,
        line: usize,
    },
    Draft(String, String),
}

fn open_code(file: CodeFile, window: &mut Window, cx: &mut App) {
    use gpui_kit::component::input::{Editor, EditorState, Position};
    window
        .spawn(cx, async move |cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    use std::io::{Error, Read};
                    match file {
                        CodeFile::Project { root, file, line } => {
                            let root = root.canonicalize()?;
                            let path = root.join(&file).canonicalize()?;
                            if !path.starts_with(&root)
                                || !path.is_file()
                                || !matches!(
                                    path.extension().and_then(|s| s.to_str()),
                                    Some(
                                        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs"
                                    )
                                )
                            {
                                return Err(Error::other("用例源码必须是当前测试项目中的代码文件"));
                            }
                            let mut text = String::new();
                            const LIMIT: u64 = 8 * 1024 * 1024;
                            std::fs::File::open(&path)?
                                .take(LIMIT + 1)
                                .read_to_string(&mut text)?;
                            if text.len() as u64 > LIMIT {
                                return Err(Error::other("用例文件超过 8 MiB，无法预览"));
                            }
                            let title = path.strip_prefix(&root).unwrap().display().to_string();
                            Ok((title, text, line.max(1)))
                        }
                        CodeFile::Draft(name, text) => Ok((name, text, 1)),
                    }
                })
                .await;
            let _ = cx.update(|w, cx| {
                let (title, text, line) = match result {
                    Ok(code) => code,
                    Err(error) => {
                        w.push_notification(error.to_string(), cx);
                        return;
                    }
                };
                let row = line.min(text.lines().count().max(1)) - 1;
                let language = if title.ends_with("js") || title.ends_with("jsx") {
                    "javascript"
                } else {
                    "typescript"
                };
                let editor = cx.new(|cx| {
                    EditorState::new(w, cx)
                        .language(language)
                        .line_number(true)
                        .default_value(text)
                });
                let body = editor.clone();
                w.open_dialog(cx, move |d, w, _| {
                    d.centered()
                        .title(title.clone())
                        .width(px(820.).min(w.viewport_size().width - px(36.)))
                        .child(
                            Editor::new(&body)
                                .readonly(true)
                                .h(w.viewport_size().height * 0.6),
                        )
                });
                editor.update(cx, |state, cx| {
                    state.set_cursor_position(Position::new(row as u32, 0), w, cx)
                });
            });
        })
        .detach();
}

impl Report {
    // Keep the overall ring in cases. Replace only a platform's bar when
    // its entire plan is known, never mix steps and cases in one count.
    fn planned_lanes(&self) -> HashMap<String, dashboard::Platform> {
        let mut lanes = HashMap::new();
        let mut add = |project: &str, steps: &[PlannedStep]| {
            if steps.is_empty() {
                return;
            }
            lanes.insert(
                project.to_owned(),
                dashboard::Platform {
                    name: project.to_owned(),
                    total: steps.len(),
                    passed: steps
                        .iter()
                        .filter(|s| s.state == StepState::Passed)
                        .count(),
                    failed: steps
                        .iter()
                        .filter(|s| s.state == StepState::Failed)
                        .count(),
                    results: steps.iter().map(|s| s.state.phase().to_owned()).collect(),
                },
            );
        };
        for (project, steps) in &self.step_plans_by_project {
            add(project, steps);
        }
        let mut counts = HashMap::new();
        for c in &self.cases {
            *counts.entry(&c.project).or_insert(0) += 1;
        }
        for c in &self.cases {
            if counts[&c.project] == 1
                && self
                    .planned_by_project
                    .get(&c.project)
                    .copied()
                    .unwrap_or(1)
                    <= 1
            {
                add(&c.project, &c.step_plan);
            }
        }
        lanes
    }

    // A run opened directly from the Run button is newer than the dashboard
    // snapshot. Derive its lanes once from the same report, without another
    // device enumeration or a full workspace refresh.
    fn fill_platforms(&mut self) {
        if !self.run.platforms.is_empty() || self.cases.is_empty() {
            return;
        }
        let mut lanes = std::collections::BTreeMap::new();
        for case in &self.cases {
            let lane = lanes
                .entry(&case.project)
                .or_insert_with(|| dashboard::Platform {
                    name: case.project.clone(),
                    results: vec![],
                    total: 0,
                    passed: 0,
                    failed: 0,
                });
            let result = case.result.as_deref().unwrap_or("running");
            lane.total += 1;
            if lane.results.len() < 24 {
                lane.results.push(result.to_owned());
            }
            match result {
                "passed" | "flaky" => lane.passed += 1,
                "failed" => lane.failed += 1,
                _ => {}
            }
        }
        self.run.platforms = lanes.into_values().collect();
    }
    fn locate_step(&self, link: &ReportLink) -> Option<(String, usize, usize)> {
        if self.run.run_id != link.run {
            return None;
        }
        let index = self.cases.iter().position(|c| c.id == link.case)?;
        let case = &self.cases[index];
        let step = case
            .attempts
            .get(link.attempt)?
            .steps
            .iter()
            .position(|s| s.step_id == link.step)?;
        Some((case.project.clone(), index, step))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn standalone_evidence_keeps_its_identity_and_opens_the_matching_tab() {
        let mut s: Step = serde_json::from_value(json!({
            "category":"test.attach", "title":"Attach \"http\"", "stepId":"11",
            "evidence":[{"kind":"http","data":{"label":"POST /quote"}}]
        }))
        .unwrap();
        assert_eq!(s.label(), "POST /quote");
        assert_eq!(s.initial_tab(), 2);
        assert_eq!(s.step_id, "11");
        s.category = Some("test.step".into());
        s.title = "获取报价".into();
        assert_eq!(s.label(), "获取报价");
        s.evidence.push(Record {
            kind: "check".into(),
            data: json!({}),
        });
        assert_eq!(s.initial_tab(), 0);
        s.category = Some("test.attach".into());
        s.evidence = vec![Record {
            kind: "observe".into(),
            data: json!({"label":"结算页"}),
        }];
        assert_eq!(s.label(), "结算页");
        s.evidence.clear();
        assert_eq!(s.label(), "获取报价");
        assert_eq!(s.initial_tab(), 0);
    }

    #[test]
    fn card_counts_the_same_steps_as_the_report_tree() {
        let attempt: Attempt = serde_json::from_value(json!({
            "checks": [], "observations": [], "steps": [
                {"stepId":"1","title":"fixture","category":"hook"},
                {"stepId":"2","title":"登录","category":"test.step"},
                {"stepId":"3","title":"expect","category":"expect"},
                {"stepId":"4","title":"请求","category":"api","evidence":[{"kind":"http","data":{}}]},
                {"stepId":"5","title":"断言","category":"expect","error":"不符"}
            ]
        })).unwrap();
        assert_eq!(
            attempt.displayed_step_number(attempt.initial_step().unwrap()),
            3
        );
    }

    #[test]
    fn opens_the_mismatched_check_inside_a_failed_business_step() {
        let attempt: Attempt = serde_json::from_value(json!({
            "checks": [], "observations": [], "steps": [
                {"stepId":"25","title":"结算","error":"优惠不符",
                 "evidence":[{"kind":"http","data":{"status":200}}]},
                {"stepId":"31","parentId":"25","title":"试算金额",
                 "evidence":[{"kind":"check","data":{"expected":1000,"actual":1000}}]},
                {"stepId":"37","parentId":"25","title":"显示金额","error":"优惠不符",
                 "evidence":[{"kind":"check","data":{"expected":1000,"actual":900}}]}
            ]
        }))
        .unwrap();
        assert_eq!(attempt.initial_step(), Some(2));
    }
}
