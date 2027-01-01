use super::*;
use gpui_kit::{linear_color_stop, linear_gradient};
use std::collections::BTreeMap;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CatalogItem {
    pub(super) title: String,
    pub(super) projects: Vec<String>,
    published: bool,
    pub(super) catalog_key: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    file: Option<String>,
    /// In a team project: published, edited or draft.
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    pub(super) definition: definition::Saved,
}

/// Who created each team case and which cases the newest team version changed.
#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct TeamCases {
    newer: Vec<String>,
    creators: HashMap<String, String>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub(super) struct Overview {
    pub(super) split: bool,
    pub(super) pending: bool,
    pub(super) partial: bool,
    platforms: Vec<String>,
    #[serde(rename = "fleetScope")]
    fleet_scope: Option<String>,
    pub(super) unchanged: bool,
    pub(super) cached: bool,
    pub(super) mysql: bool,
    #[serde(rename = "hasDevices")]
    pub(super) has_devices: bool,
    #[serde(rename = "hasExperience")]
    pub(super) has_experience: bool,
    pub runs: Vec<Run>,
    pub(super) catalog: Option<Vec<CatalogItem>>,
    #[serde(rename = "catalogIssue")]
    catalog_issue: Option<String>,
    experience: Experience,
    #[serde(rename = "teamCases")]
    team_cases: Option<TeamCases>,
    rules: Vec<Rule>,
    pub(super) devices: Vec<Device>,
    candidates: Vec<Device>,
    issues: Vec<Issue>,
    #[serde(deserialize_with = "service_info")]
    service: ServiceInfo,
    reset: ResetText,
}
/// What the plugin says about resetting its devices.
#[derive(Clone, Deserialize)]
#[serde(default)]
pub(super) struct ResetText {
    /// Body of the reset confirmation.
    warning: SharedString,
}
impl Default for ResetText {
    fn default() -> Self {
        Self {
            warning: "抹掉这台设备里的 App、数据和登录状态，无法撤销。".into(),
        }
    }
}
/// The plugin's own service, such as its name and the runtime it drives.
#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub(super) struct ServiceInfo {
    label: String,
    detail: Option<String>,
}
/// Pre-1.4 plugins send only the service name.
fn service_info<'de, D: serde::Deserializer<'de>>(input: D) -> Result<ServiceInfo, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Field {
        Name(String),
        Info(ServiceInfo),
    }
    Ok(match Field::deserialize(input)? {
        Field::Name(label) => ServiceInfo {
            label,
            detail: None,
        },
        Field::Info(info) => info,
    })
}
#[derive(Clone, Deserialize)]
pub(super) struct Platform {
    pub(super) name: String,
    pub(super) results: Vec<String>,
    pub(super) total: usize,
    pub(super) passed: usize,
    pub(super) failed: usize,
}
#[derive(Clone, Deserialize)]
struct Rule {
    pub(super) id: String,
    title: String,
    cases: usize,
    change: Option<RuleChange>,
    platforms: BTreeMap<String, CellResult>,
    history: Vec<bool>,
}
#[derive(Clone, Deserialize)]
pub(super) struct RuleChange {
    at: chrono::DateTime<chrono::Utc>,
    source: String,
}
pub(super) fn change_badge(change: &RuleChange) -> gpui_kit::Div {
    let date = change.at.with_timezone(&chrono::Local).format("%m-%d");
    let label = if change.source.is_empty() {
        format!("{date} 改过")
    } else {
        format!("{date} 改过 · 依据 {}", change.source)
    };
    h_flex()
        .gap(px(4.))
        .px(px(6.))
        .rounded(px(5.))
        .bg(alpha(theme::ACCENT, 0.12))
        .text_color(color(theme::ACCENT_TEXT))
        .text_size(px(11.))
        .child(Icon::new(Lucide::Pencil).size(px(11.)))
        .child(label)
}
#[derive(Clone, Deserialize)]
struct CellResult {
    run: String,
    passed: bool,
}
#[derive(Clone, Deserialize)]
pub(super) struct Device {
    #[serde(default)]
    proxy: Option<String>,
    /// Display model, system version and frame, as the plugin presents them.
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    pub(super) os: Option<String>,
    #[serde(default)]
    frame: Option<String>,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    note: String,
    #[serde(default)]
    holder: Option<String>,
    #[serde(default, rename = "holderKind")]
    holder_kind: Option<String>,
    #[serde(default, rename = "estimatedReleaseAt")]
    estimated_release_at: Option<u64>,
    #[serde(default, rename = "sourceConversation")]
    pub(super) source_conversation: Option<uuid::Uuid>,
    #[serde(skip)]
    pub(super) source_title: Option<String>,
    #[serde(default, rename = "pct")]
    progress: Option<f32>,
    #[serde(default, rename = "canReset")]
    can_reset: bool,
    #[serde(default, rename = "canDelete")]
    can_delete: bool,
    #[serde(default)]
    managed: bool,
    #[serde(default, rename = "canStart")]
    can_start: Option<bool>,
    #[serde(default, deserialize_with = "preview_image")]
    preview: Option<Arc<gpui_kit::Image>>,
    #[serde(default)]
    captured: Option<u64>,
    name: String,
    pub(super) id: String,
    pub(super) platform: String,
    pub(super) state: String,
}
#[derive(Clone, Deserialize)]
struct Issue {
    #[serde(default)]
    platform: String,
    message: String,
}
fn muted(s: impl Into<SharedString>) -> gpui_kit::Div {
    div()
        .text_size(px(12.))
        .text_color(color(theme::FAINT))
        .child(s.into())
}
pub(super) type Platforms = [crate::declaration::Platform];

pub(super) fn platform_label(platforms: &Platforms, id: &str) -> String {
    platforms
        .iter()
        .find(|p| p.id == id)
        .map_or_else(|| id.to_owned(), |p| p.label.clone())
}
pub(super) fn platform_rank(platforms: &Platforms, id: &str) -> usize {
    platforms
        .iter()
        .position(|p| p.id == id)
        .unwrap_or(usize::MAX)
}
pub(super) fn platform_uses_device(platforms: &Platforms, id: &str) -> bool {
    platforms
        .iter()
        .find(|p| p.id == id)
        .is_none_or(|p| p.kind == crate::declaration::PlatformKind::Device)
}
pub(super) fn button(
    id: impl Into<ElementId>,
    text: &'static str,
    icon: Lucide,
    primary: bool,
    small: bool,
    choice: Select,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    button_control(id, text, icon, primary, small, choice, cx).into_any_element()
}
pub(super) fn button_control(
    id: impl Into<ElementId>,
    text: &'static str,
    icon: Lucide,
    primary: bool,
    small: bool,
    choice: Select,
    cx: &mut Context<Dashboard>,
) -> impl IntoElement + StatefulInteractiveElement {
    let keyboard = choice.clone();
    let destructive = matches!(&choice, Select::DeviceAction(verb, _, _) if verb == "delete");
    action_style(
        id,
        Some(Icon::new(icon).size(px(14.)).into_any_element()),
        text,
        primary,
        destructive,
    )
    .h(px(if small { 26. } else { 32. }))
    .px(px(if small { 10. } else { 14. }))
    .rounded(px(if small { 7. } else { 9. }))
    .text_size(px(if small { 12. } else { 13.5 }))
    .on_click(cx.listener(move |ws, _, w, cx| ws.test_report_select(choice.clone(), w, cx)))
    .on_key_down(cx.listener(move |ws, e: &gpui_kit::KeyDownEvent, w, cx| {
        if matches!(e.keystroke.key.as_str(), "enter" | "space") {
            cx.stop_propagation();
            ws.test_report_select(keyboard.clone(), w, cx)
        }
    }))
}
#[derive(Deserialize, Clone)]
pub(crate) struct ProjectRow {
    root: PathBuf,
    brief: String,
    source: String,
    runs: usize,
}

#[test]
fn platform_names_and_device_roles_belong_to_their_own_report() {
    let platforms = |label: &str, kind: &str| {
        serde_json::from_value::<Vec<crate::declaration::Platform>>(
            json!([{"id":"shared","label":label,"kind":kind}]),
        )
        .unwrap()
    };
    let devices = platforms("终端", "device");
    let services = platforms("接口", "service");
    assert_eq!(platform_label(&devices, "shared"), "终端");
    assert_eq!(platform_label(&services, "shared"), "接口");
    assert!(platform_uses_device(&devices, "shared"));
    assert!(!platform_uses_device(&services, "shared"));
    assert_eq!(platform_rank(&[], "shared"), usize::MAX);
    assert_eq!(platform_label(&[], "shared"), "shared");
}

fn project_header(
    open: &OpenPage,
    page: &Page,
    name: String,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let current = page
        .projects
        .iter()
        .find(|p| Some(&p.root) == open.project.as_ref());
    let team = super::team::chip(page, cx);
    let Some(focus) = page
        .project_focus
        .as_ref()
        .filter(|_| !page.projects.is_empty())
    else {
        return h_flex()
            .flex_wrap()
            .min_w_0()
            .gap(px(4.))
            .line_height(px(16.5))
            .child(muted(format!("插件「{}」 · {name}", open.target.name)))
            .when_some(team, |line, chip| line.child(muted("·")).child(chip))
            .into_any_element();
    };
    h_flex()
        .flex_wrap()
        .min_w_0()
        .gap(px(4.))
        .line_height(px(16.5))
        .child(muted(format!("插件「{}」 ·", open.target.name)))
        .child(
            h_flex()
                .id("report-project")
                .track_scroll(&page.project_anchor)
                .test_support()
                .role(Role::Button)
                .track_focus(focus)
                .tab_index(0)
                .aria_label(format!("切换项目，当前 {name}"))
                .cursor_pointer()
                .rounded(px(5.))
                .px(px(4.))
                .py(px(1.))
                .gap(px(2.))
                .text_size(px(12.))
                .text_color(color(theme::TEXT_2))
                .border_1()
                .border_color(alpha(theme::ACCENT, 0.))
                .hover(|s| s.bg(color(theme::HOVER)))
                .focus_visible(|s| s.border_color(color(theme::ACCENT)))
                .child(name)
                .child(
                    Icon::new(Lucide::ChevronDown)
                        .size(px(11.))
                        .text_color(color(theme::FAINT)),
                )
                .on_click(cx.listener(|ws, _, w, cx| ws.report_project_menu(w, cx)))
                .on_key_down(cx.listener(|ws, e: &gpui_kit::KeyDownEvent, w, cx| {
                    if matches!(e.keystroke.key.as_str(), "enter" | "space" | "down") {
                        cx.stop_propagation();
                        ws.report_project_menu(w, cx);
                    }
                })),
        )
        .when_some(team, |line, chip| line.child(muted("·")).child(chip))
        .when_some(current, |line, p| {
            line.child(muted("·"))
                .child(project_card::rich(&p.source, 12.5, theme::FAINT, cx))
        })
        .into_any_element()
}

pub(super) fn header(
    ws: &Dashboard,
    open: &OpenPage,
    page: &Page,
    width: f32,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let name = open
        .project
        .as_ref()
        .map(|p| ws.project_title(p))
        .unwrap_or_default();
    let data = &page.overview;
    let seen = !data.service.label.is_empty();
    let mut meta = vec![if seen {
        format!("{} 运行中", data.service.label)
    } else if page.loading && page.report.is_none() {
        "正在连接测试服务…".into()
    } else {
        "测试工作区".into()
    }];
    if let Some(detail) = &data.service.detail {
        meta.push(detail.clone())
    }
    if seen && (!data.split || data.has_devices) {
        let online = data.devices.iter().filter(|d| d.state == "idle").count();
        meta.push(format!("{online} 台设备空闲"));
        let off = data.devices.iter().filter(|d| d.state == "offline").count();
        if off > 0 {
            meta.push(format!("{off} 台离线"));
        }
    }
    // A long list of branches can use the full width without moving the actions.
    let status = v_flex()
        .flex_1()
        .min_w_0()
        .child(
            div()
                .mt(px(5.))
                .text_size(px(22.))
                .line_height(px(31.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(open.target.source.title.clone()),
        )
        .child(
            h_flex()
                .id("tl-service-status")
                .test_support()
                .mt(px(6.))
                .gap(px(6.))
                .child(div().size(px(7.)).rounded_full().bg(color(if seen {
                    theme::GREEN
                } else {
                    theme::FAINT
                })))
                .child(
                    div()
                        .text_size(px(13.5))
                        .line_height(px(20.925))
                        .text_color(color(theme::MUTED))
                        .child(meta.join(" · ")),
                ),
        );
    let actions = h_flex()
        .ml_auto()
        .flex_wrap()
        .justify_end()
        .gap(px(8.))
        .child(button(
            "tl-agent",
            "让 Agent 写用例",
            Lucide::Bot,
            false,
            true,
            Select::Agent,
            cx,
        ))
        .when(open.target.source.start.is_some(), |el| {
            el.child(
                h_flex()
                    .id("tl-run-anchor")
                    .track_scroll(&page.run_anchor)
                    .child(button(
                        "tl-run-menu",
                        if page.starting {
                            "启动中…"
                        } else {
                            "批量运行…"
                        },
                        Lucide::Play,
                        true,
                        true,
                        Select::RunMenu,
                        cx,
                    )),
            )
        });
    v_flex()
        .w_full()
        .child(project_header(open, page, name, cx))
        .child(if width <= 640. {
            v_flex()
                .w_full()
                .gap(px(12.))
                .child(status.flex_none().w_full())
                .child(actions)
                .into_any_element()
        } else {
            h_flex()
                .w_full()
                .items_end()
                .gap(px(16.))
                .child(status)
                .child(actions.flex_none())
                .into_any_element()
        })
        .into_any_element()
}
fn tabs(page: &Page, provider: &str, window: &Window, cx: &mut Context<Dashboard>) -> AnyElement {
    let data = &page.overview;
    let counts = [
        data.runs.len(),
        data.rules.len(),
        data.devices.len() + usize::from(page.pending_simulator.is_some()),
        data.experience.rows.len(),
        data.catalog.as_ref().map_or(0, Vec::len),
    ];
    let bad = data
        .rules
        .iter()
        .filter(|r| r.platforms.values().any(|c| !c.passed))
        .count();
    let mut group = h_flex()
        .id("tl-tablist")
        .flex_wrap()
        .role(Role::TabList)
        .aria_label("测试工作区")
        .p(px(3.))
        .gap(px(2.))
        .rounded(px(10.))
        .border_1()
        .border_color(color(theme::LINE_SOFT))
        .bg(color(theme::FIELD));
    for (i, title) in [(4, "用例"), (0, "运行记录"), (1, "规则"), (2, "设备"), (3, "项目经验")] {
        let selected = page.tab == i;
        group = group.child(
            h_flex()
                .id(format!("tl-tab-{i}"))
                .test_support()
                .role(Role::Tab)
                .aria_label(title)
                .track_focus(&page.tab_focus[i])
                .aria_selected(selected)
                .tab_index(if selected { 0 } else { -1 })
                .cursor_pointer()
                .h(px(28.))
                .px(px(11.))
                .gap(px(6.))
                .rounded(px(7.))
                .border_1()
                .border_color(theme::alpha(theme::LINE, 0.))
                .when(selected, |b| {
                    b.bg(color(theme::RAISED))
                        .border_color(color(theme::LINE_SOFT))
                        .shadow_sm()
                })
                .focus_visible(|b| b.border_color(color(theme::ACCENT_TEXT)))
                .child(
                    div()
                        .text_size(px(13.))
                        .text_color(color(if selected { theme::TEXT } else { theme::MUTED }))
                        .child(title),
                )
                .when(!page.waiting_for(i), |tab| {
                    tab.child(muted(counts[i].to_string()).text_size(px(11.5))
                        .when(selected, |n| n.text_color(color(theme::MUTED))))
                })
                .when(i == 1 && bad > 0, |b| {
                    b.child(muted(format!("{bad} 失败")).text_color(color(theme::RED)))
                })
                .on_click(
                    cx.listener(move |w, _, win, cx| w.test_report_select(Select::Tab(i), win, cx)),
                )
                .on_key_down(cx.listener(move |w, e: &gpui_kit::KeyDownEvent, win, cx| {
                    let next = match e.keystroke.key.as_str() {
                        "right" => (i + 1) % 5,
                        "left" => (i + 4) % 5,
                        "home" => 4,
                        "end" => 3,
                        "enter" | "space" => i,
                        _ => return,
                    };
                    cx.stop_propagation();
                    w.test_report_select(Select::Tab(next), win, cx);
                })),
        );
    }
    h_flex()
        .flex_wrap()
        .gap(px(10.))
        .child(group)
        .child(div().flex_1())
        .when_some(page.catalog_query.as_ref().filter(|_| page.tab == 4), |bar, query| {
            use gpui_kit::{Focusable as _, component::input::Input};
            let focused = query.read(cx).focus_handle(cx).is_focused(window);
            bar.child(
                div().id("tl-launch-search").test_support().w(px(250.)).max_w_full().ml_auto()
                    .child(Styled::h(Input::new(query).appearance(false), px(32.)).w_full()
                        .px(px(10.)).py(px(5.)).text_size(px(13.)).rounded(px(8.))
                        .bg(color(theme::RAISED)).border_1()
                        .border_color(color(if focused { theme::ACCENT } else { theme::LINE }))
                        .aria_label("搜索用例")),
            )
        })
        .when(page.tab != 4, |bar| bar.child(muted(match page.tab {
            0 => "仅显示正式运行".to_owned(),
            1 => "期望值只写在规则文件里".to_owned(),
            3 => "同项目的新对话会按需使用，操作权限不变".to_owned(),
            _ => format!("{provider} 自动发现本机设备"),
        })))
        .into_any_element()
}
fn loading(provider: &str, subject: &str, width: f32, cx: &App) -> AnyElement {
    use gpui_kit::component::{Sizable as _, spinner::Spinner};
    let bar = |i: usize, w: f32, h: f32| {
        let block = div()
            .relative()
            .overflow_hidden()
            .w(relative(w))
            .h(px(h))
            .rounded(px(h / 2.))
            .bg(color(theme::RAISED));
        if cx.reduce_motion() {
            return block.into_any_element();
        }
        let stripe = h_flex()
            .absolute()
            .w(relative(1.2))
            .h_full()
            .child(div().flex_1().h_full().bg(linear_gradient(
                90.,
                linear_color_stop(color(theme::RAISED), 0.),
                linear_color_stop(color(theme::RAISED_2), 1.),
            )))
            .child(div().flex_1().h_full().bg(linear_gradient(
                90.,
                linear_color_stop(color(theme::RAISED_2), 0.),
                linear_color_stop(color(theme::RAISED), 1.),
            )));
        block
            .child(stripe.with_animation(
                ("tl-skeleton", i),
                Animation::new(Duration::from_millis(1400)).repeat(),
                |el, t| el.left(relative(2.2 * t - 1.2)),
            ))
            .into_any_element()
    };
    frame()
        .bg(color(theme::LANE))
        .child(
            h_flex()
                .px(px(16.))
                .py(px(12.))
                .gap(px(8.))
                .child(Spinner::new().small())
                .child(detail(format!("正在从 {provider} 读取{subject}…"))),
        )
        .children((0..5).map(|i| {
            h_flex()
                .px(px(16.))
                .py(px(15.))
                .gap(px(14.))
                .border_t_1()
                .border_color(color(theme::LINE_SOFT))
                .child(div().size(px(22.)).child(bar(i * 5, 1., 22.)))
                .child(
                    v_flex()
                        .flex_1()
                        .gap(px(7.))
                        .child(bar(i * 5 + 1, 0.62, 10.))
                        .child(bar(i * 5 + 2, 0.4, 10.)),
                )
                .when(width > 520., |r| {
                    r.child(div().w(px(160.)).child(bar(i * 5 + 3, 1., 10.)))
                })
                .child(div().w(px(86.)).child(bar(i * 5 + 4, 1., 10.)))
        }))
        .into_any_element()
}
enum EmptyView {
    Cases,
    History,
    Invalid,
}

fn empty(icon: Lucide, view: EmptyView, cx: &mut Context<Dashboard>) -> AnyElement {
    let (id, title, hint) = match view {
        EmptyView::Cases => ("tl-empty-cases", "还没有可运行的用例", "告诉 Agent 想测什么，确认步骤和预期结果后再写入用例。"),
        EmptyView::History => ("tl-empty-history", "还没有正式运行记录", "在「用例」里点击运行，结果会显示在这里。编写时的试跑不计入记录。"),
        EmptyView::Invalid => ("tl-empty-invalid", "暂时无法读取用例", "请检查测试工程和 testlab.flows.json"),
    };
    v_flex().id("tl-empty").test_support().w_full().items_center().gap(px(10.)).pt(px(56.)).pb(px(60.)).px(px(24.)).border_1().border_dashed().border_color(color(theme::LINE)).rounded(px(14.))
        .child(h_flex().items_center().justify_center().size(px(64.)).rounded(px(20.)).border_1().border_color(theme::alpha(theme::ACCENT,0.25)).relative().child(gpui_kit::svg().path(theme::PLUGIN_EMPTY_GLOW).absolute().inset_0().size_full().text_color(color(theme::ACCENT))).child(Icon::new(icon).size(px(26.)).text_color(color(theme::ACCENT_TEXT))))
        .child(div().id(id).test_support().mt(px(6.)).text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child(title))
        .child(div().max_w(px(440.)).text_center().text_size(px(13.)).line_height(px(20.8)).text_color(color(theme::MUTED)).child(hint))
        .when(matches!(view, EmptyView::Cases), |body| body
        .child(h_flex().mt(px(8.)).gap(px(8.)).child(button("tl-empty-agent","让 Agent 写用例",Lucide::Bot,true,false,Select::Agent,cx)).child(button("tl-empty-devices","看设备",Lucide::Monitor,false,false,Select::Tab(2),cx)))
        .child(h_flex().mt(px(16.)).gap(px(18.)).flex_wrap().justify_center().children(["梳理场景","确认方案","编写用例"].into_iter().enumerate().map(|(i,s)|h_flex().gap(px(6.)).child(h_flex().size(px(18.)).justify_center().rounded_full().bg(color(theme::RAISED)).text_size(px(11.)).text_color(color(theme::MUTED)).child((i+1).to_string())).child(detail(s)))))
        )
        .into_any_element()
}
pub(super) fn elapsed(ms: i64) -> String {
    if ms < 1000 {
        format!("{ms}ms")
    } else if ms < 60000 {
        format!("{:.1}s", ms as f64 / 1000.)
    } else {
        format!("{}m {:02}s", ms / 60000, ms / 1000 % 60)
    }
}
pub(super) fn when(run: &Run) -> String {
    let at = run.started_at.with_timezone(&chrono::Local);
    let today = chrono::Local::now().date_naive();
    if today == at.date_naive() {
        format!("今天 {}", at.format("%H:%M"))
    } else if today.pred_opt() == Some(at.date_naive()) {
        format!("昨天 {}", at.format("%H:%M"))
    } else {
        at.format("%m-%d %H:%M").to_string()
    }
}
fn pulse(data: &Overview, width: f32, cx: &mut Context<Dashboard>) -> AnyElement {
    let recent: Vec<_> = data
        .runs
        .iter()
        .filter(|r| {
            matches!(r.state.as_str(), "passed" | "failed" | "error")
                && !matches!(r.outcome.as_deref(), Some("blocked" | "not_run"))
        })
        .take(14)
        .collect();
    let passed = recent.iter().filter(|r| r.state == "passed").count();
    let mean = recent
        .iter()
        .filter_map(|r| {
            r.ended_at
                .map(|end| (end - r.started_at).num_milliseconds())
        })
        .sum::<i64>()
        .checked_div(recent.len() as i64);
    let unstable: std::collections::BTreeSet<_> = recent.iter().flat_map(|r| &r.flaky).collect();
    let stat = |title: &str, val: String, note: String| {
        v_flex()
            .min_w_0()
            .bg(color(theme::LANE))
            .px(px(16.))
            .py(px(14.))
            .when(width > 900., |v| v.w(px(168.)).flex_none())
            .when(width <= 900., |v| v.flex_1())
            .child(muted(title.to_string()))
            .child(
                div()
                    .mt(px(4.))
                    .mb(px(2.))
                    .text_size(px(22.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(val),
            )
            .child(detail(note).truncate())
    };
    let mut stats = h_flex()
        .items_stretch()
        .gap(px(1.))
        .child(stat(
            "通过率 · 近 14 次",
            if recent.is_empty() {
                "—".into()
            } else {
                format!("{:.0}%", 100. * passed as f64 / recent.len() as f64)
            },
            format!("{} 次通过 · {} 次完成", passed, recent.len()),
        ))
        .child(stat(
            "平均用时",
            mean.map_or_else(|| "—".into(), elapsed),
            recent
                .first()
                .map_or("等待运行", |r| r.title.as_str())
                .into(),
        ));
    if width > 520. {
        let cell = stat(
            "不稳定用例",
            unstable.len().to_string(),
            unstable
                .first()
                .map_or("无不稳定用例", |s| s.as_str())
                .into(),
        );
        stats = if let Some(run) = recent.iter().find(|r| !r.flaky.is_empty()) {
            stats.child(trigger(
                cell.id("tl-flaky"),
                Select::Run(run.run_id.clone()),
                cx,
            ))
        } else {
            stats.child(cell)
        };
    }
    let mut bars = h_flex().items_end().gap(px(5.)).min_h(px(44.)).mt(px(8.));
    for (i, r) in recent.iter().rev().enumerate() {
        let total: usize = r.platforms.iter().map(|p| p.total).sum();
        let ok: usize = r.platforms.iter().map(|p| p.passed).sum();
        let ratio = if total == 0 {
            0.
        } else {
            ok as f32 / total as f32
        };
        let h = (44. * ratio).max(10.);
        let bar = v_flex()
            .w_full()
            .h(px(h))
            .rounded(px(3.))
            .overflow_hidden()
            .when(i + 1 == recent.len(), |el| {
                el.border_1().border_color(color(theme::ACCENT))
            })
            .child(div().w_full().h(relative(1. - ratio)).bg(color(theme::RED)))
            .child(div().flex_1().bg(alpha(theme::GREEN, 0.85)));
        let bar = if cx.reduce_motion() {
            bar.into_any_element()
        } else {
            let delay = i as f32 * 0.028;
            let duration = 0.5 + delay;
            bar.with_animation(
                format!("tl-trend-{}", r.run_id),
                Animation::new(Duration::from_secs_f32(duration)),
                move |el, t| {
                    let progress = ((t * duration - delay) / 0.5).clamp(0., 1.);
                    el.h(px(h * theme::ease(progress, [0.2, 0.8, 0.2, 1.])))
                },
            )
            .into_any_element()
        };
        bars = bars.child(
            v_flex()
                .flex_1()
                .min_w_0()
                .max_w(px(18.))
                .h(px(44.))
                .justify_end()
                .child(bar),
        );
    }
    let trend = v_flex()
        .flex_1()
        .min_w_0()
        .bg(color(theme::LANE))
        .px(px(16.))
        .py(px(14.))
        .child(
            h_flex()
                .justify_between()
                .child(muted("最近 14 次"))
                .child(muted("今天")),
        )
        .child(bars);
    let wrap = frame()
        .rounded(px(14.))
        .bg(color(theme::LINE_SOFT))
        .gap(px(1.));
    if width > 900. {
        wrap.child(stats.child(trend)).into_any_element()
    } else {
        wrap.child(stats).child(trend).into_any_element()
    }
}
fn run_rows(
    page: &Page,
    platforms: &Platforms,
    width: f32,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let data = &page.overview;
    let match_filter = |r: &Run, n| match n {
        1 => matches!(r.state.as_str(), "failed" | "error"),
        2 => matches!(
            r.state.as_str(),
            "queued" | "building" | "running" | "cancelling"
        ),
        _ => true,
    };
    let mut filters = h_flex().flex_wrap().gap(px(6.));
    for (n, title) in ["全部", "有失败", "进行中"].into_iter().enumerate() {
        let selected = page.filter == n;
        filters = filters.child(trigger(
            h_flex()
                .id(format!("tl-filter-{n}"))
                .aria_label(title)
                .aria_selected(selected)
                .gap(px(6.))
                .h(px(30.))
                .px(px(10.))
                .rounded(px(7.))
                .border_1()
                .border_color(theme::alpha(theme::ACCENT, if selected { 0.3 } else { 0. }))
                .text_size(px(13.))
                .text_color(color(if selected {
                    theme::ACCENT_TEXT
                } else {
                    theme::MUTED
                }))
                .when(selected, |b| b.bg(theme::alpha(theme::ACCENT, 0.09)))
                .child(title)
                .child(
                    data.runs
                        .iter()
                        .filter(|r| match_filter(r, n))
                        .count()
                        .to_string(),
                ),
            Select::Filter(n),
            cx,
        ));
    }
    filters = filters
        .child(div().flex_1())
        .child(button("tl-storage", "存储与清理", Lucide::Archive, false, true, Select::Storage, cx));
    let mut rows = frame().bg(color(theme::LANE));
    let mut count = 0;
    for r in data.runs.iter().filter(|r| match_filter(r, page.filter)) {
        let short = r.run_id.chars().take(8).collect::<String>();
        let mut plats = h_flex().gap(px(4.));
        let mut strip = h_flex()
            .w(px(128.))
            .overflow_hidden()
            .justify_end()
            .gap(px(2.));
        for p in r
            .platforms
            .iter()
            .filter(|_| !matches!(r.outcome.as_deref(), Some("blocked" | "not_run")))
        {
            let fail = p.failed > 0;
            plats = plats.child(
                h_flex()
                    .gap(px(5.))
                    .h(px(22.))
                    .px(px(8.))
                    .rounded(px(7.))
                    .bg(color(theme::RAISED))
                    .child(detail(platform_label(platforms, &p.name).to_string()))
                    .child(
                        detail(if fail {
                            format!("{} 失败", p.failed)
                        } else {
                            format!("{}/{}", p.passed, p.total)
                        })
                        .text_color(color(if fail {
                            theme::RED
                        } else {
                            theme::GREEN
                        })),
                    ),
            );
            strip = strip.children(p.results.iter().take(20).map(|s| {
                div()
                    .h(px(14.))
                    .w(px(5.))
                    .rounded(px(1.5))
                    .bg(color(status(s).1))
            }));
        }
        let meta = if let Some(plan) = &r.source_plan {
            let origin = r.plan_title.as_ref().map_or_else(
                || format!("自动化 · 计划 {plan}"),
                |title| format!("自动化「{title}」"),
            );
            if r.environment.is_empty() {
                origin
            } else {
                format!("{origin} · {}", r.environment)
            }
        } else if r.environment.is_empty() {
            "本地运行".into()
        } else {
            format!("测试工程 · {}", r.environment)
        };
        let row = h_flex()
            .id(format!("tl-run-{}", r.run_id))
            .aria_label(format!(
                "{} {}",
                r.title,
                status(r.outcome.as_deref().unwrap_or(&r.state)).0
            ))
            .gap(px(if width < 520. { 10. } else { 14. }))
            .px(px(16.))
            .py(px(12.))
            .when(count > 0, |el| {
                el.border_t_1().border_color(color(theme::LINE_SOFT))
            })
            .child(glyph(r.outcome.as_deref().unwrap_or(&r.state)))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(3.))
                    .child(
                        h_flex()
                            .min_w_0()
                            .gap(px(8.))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(13.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(r.title.clone()),
                            )
                            .child(muted(short).font_family(theme::mono(cx)))
                            .when(r.kept, |row| row.child(muted("已保留").text_color(color(theme::ACCENT_TEXT))))
                            .when_some(
                                r.outcome.as_deref().filter(|s| {
                                    matches!(
                                        *s,
                                        "blocked" | "case_error" | "assertion_failed" | "not_run"
                                    )
                                }),
                                |row, s| {
                                    let (label, tone, _) = status(s);
                                    row.child(
                                        muted(label)
                                            .flex_none()
                                            .text_color(color(tone))
                                            .rounded(px(5.))
                                            .px(px(6.))
                                            .py(px(2.))
                                            .bg(theme::alpha(tone, 0.1)),
                                    )
                                },
                            ),
                    )
                    .child(
                        h_flex()
                            .gap(px(6.))
                            .child(
                                Icon::new(Lucide::Clock)
                                    .size(px(12.))
                                    .text_color(color(theme::FAINT)),
                            )
                            .child(detail(meta).truncate()),
                    ),
            )
            .when(width > 760., |el| el.child(plats))
            .when(width > 900., |el| el.child(strip))
            .child(
                v_flex()
                    .w(px(if width < 520. { 72. } else { 86. }))
                    .items_end()
                    .gap(px(3.))
                    .child(detail(when(r)))
                    .child(
                        muted(r.ended_at.map_or_else(
                            || status(r.outcome.as_deref().unwrap_or(&r.state)).0.into(),
                            |end| elapsed((end - r.started_at).num_milliseconds()),
                        ))
                        .font_family(theme::mono(cx)),
                    ),
            );
        let item = trigger(row, Select::Run(r.run_id.clone()), cx);
        rows = if cx.reduce_motion() {
            rows.child(item)
        } else {
            rows.child(
                div().child(item).with_animation(
                    format!("tl-run-in-{}", r.run_id),
                    Animation::new(Duration::from_millis(200))
                        .with_easing(|t| theme::ease(t, [0., 0., 0.58, 1.])),
                    |el, t| el.opacity(t),
                ),
            )
        };
        count += 1;
    }
    if count == 0 {
        rows = rows
            .p(px(24.))
            .child(detail("没有符合条件的运行，换个筛选看看。"));
    }
    v_flex()
        .gap(px(12.))
        .child(pulse(data, width, cx))
        .child(filters.mt(px(4.)))
        .child(rows)
        .into_any_element()
}
fn rules(
    data: &Overview,
    platforms: &[crate::declaration::Platform],
    width: f32,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let compact = width <= 760.;
    let history = width > 900.;
    let col = if history {
        88.
    } else if compact {
        64.
    } else {
        76.
    };
    let cases = if history { 64. } else { 48. };
    let row = || h_flex().gap(px(12.)).px(px(16.));
    let mut head = row()
        .py(px(8.))
        .bg(color(theme::FIELD))
        .child(muted("规则").flex_1())
        .when(!compact, |h| {
            h.child(muted("用例").text_center().w(px(cases)))
        });
    for platform in platforms {
        head = head.child(muted(platform.label.clone()).text_center().w(px(col)));
    }
    let mut table = frame()
        .bg(color(theme::LANE))
        .child(head.when(history, |h| {
            h.child(muted("最近 10 次").text_right().w(px(132.)))
        }));
    for rule in &data.rules {
        let mut line = row()
            .py(px(11.))
            .border_t_1()
            .border_color(color(theme::LINE_SOFT))
            .child(
                h_flex()
                    .flex_1()
                    .min_w_0()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(
                        detail(rule.id.clone())
                            .px(px(6.))
                            .rounded(px(5.))
                            .text_size(px(11.))
                            .font_family(theme::mono(cx))
                            .bg(alpha(theme::SLATE, 0.13))
                            .text_color(color(theme::SLATE)),
                    )
                    .child(div().min_w_0().text_size(px(13.)).child(rule.title.clone()))
                    .when_some(rule.change.as_ref(), |el, change| {
                        el.child(change_badge(change))
                    }),
            )
            .when(!compact, |el| {
                el.child(
                    detail(rule.cases.to_string())
                        .font_family(theme::mono(cx))
                        .text_center()
                        .w(px(cases)),
                )
            });
        for platform in platforms.iter().map(|platform| platform.id.as_str()) {
            let result = match rule.platforms.get(platform) {
                None => muted("—").into_any_element(),
                Some(cell) => {
                    let (tone, icon, label) = if cell.passed {
                        (theme::GREEN, Lucide::Check, "通过")
                    } else {
                        (theme::RED, Lucide::X, "失败")
                    };
                    let badge = h_flex()
                        .h(px(24.))
                        .px(px(9.))
                        .gap(px(5.))
                        .rounded(px(7.))
                        .text_size(px(12.))
                        .text_color(color(tone))
                        .bg(alpha(tone, if cell.passed { 0.09 } else { 0.12 }))
                        .child(Icon::new(icon).size(px(12.)))
                        .child(label);
                    if cell.passed {
                        badge.into_any_element()
                    } else {
                        trigger(
                            badge
                                .id(format!("tl-rule-{}-{platform}", rule.id))
                                .border_1()
                                .border_color(alpha(tone, 0.3))
                                .aria_label(format!(
                                    "{} 在 {} 失败，打开报告",
                                    rule.id,
                                    platform_label(platforms, platform)
                                )),
                            Select::Run(cell.run.clone()),
                            cx,
                        )
                    }
                }
            };
            line = line.child(
                h_flex()
                    .w(px(col))
                    .flex_none()
                    .justify_center()
                    .child(result),
            );
        }
        table = table.child(line.when(history, |el| {
            el.child(h_flex().justify_end().w(px(132.)).gap(px(3.)).children(
                rule.history.iter().map(|ok| {
                    div().size(px(8.)).rounded(px(2.)).bg(alpha(
                        if *ok { theme::GREEN } else { theme::RED },
                        if *ok { 0.85 } else { 1. },
                    ))
                }),
            ))
        }));
    }
    if data.rules.is_empty() {
        table = table.child(detail("运行含规则断言的用例后，这里会显示各平台结果。").p(px(16.)));
    }
    v_flex().gap(px(12.)).child(table).child(h_flex().items_start().gap(px(8.))
        .child(Icon::new(Lucide::Shield).size(px(13.)).text_color(color(theme::FAINT)))
        .child(muted("期望值来自 rules/ 下的规则文件，用例按规则 ID 核对。点击失败项可打开对应的运行报告。"))).into_any_element()
}
#[path = "fleet.rs"]
mod fleet;
pub(super) use fleet::{DeviceShots, preview_image};
impl Page {
    pub(super) fn launch_notice(&self, key: &str, projects: &[String], platforms: &Platforms) -> String {
        let item = self.overview.catalog.as_ref().and_then(|c| c.iter().find(|i| i.catalog_key == key));
        let Some(item) = item else {
            return "已开始运行，在「运行记录」里看进度".into();
        };
        let chosen = projects.iter().map(|id| platform_label(platforms, id)).collect::<Vec<_>>().join(" + ");
        let version = self
            .team
            .as_ref()
            .filter(|t| t.bound() && item.state.as_deref() == Some("published"))
            .map(|t| format!(" · 团队 v{}", t.version))
            .unwrap_or_default();
        format!("已开始「{}」 · {chosen}{version}，在「运行记录」里看进度", item.title)
    }
}

#[path = "launch.rs"]
mod launch;
pub(super) use launch::open as launch_dialog;

/// Where a case comes from. Unpublished parts are in the accent color.
fn source_line(page: &Page, item: &CatalogItem) -> gpui_kit::Div {
    let line = h_flex()
        .flex_wrap()
        .text_size(px(12.))
        .line_height(px(17.))
        .text_color(color(theme::MUTED));
    let mine = |text: &'static str| div().text_color(color(theme::ACCENT)).child(text);
    let Some(team) = page.team.as_ref().filter(|t| t.bound() && item.state.is_some()) else {
        return line.child(if item.published { "已发布" } else { "本地草稿" });
    };
    let state = item.state.as_deref().unwrap_or_default();
    if state == "draft" {
        return line.child(mine("你的草稿 · 未发布"));
    }
    let cases = page.overview.team_cases.clone().unwrap_or_default();
    let creator = cases
        .creators
        .get(&item.id)
        .or_else(|| item.file.as_ref().and_then(|f| cases.creators.get(&format!("file:{f}"))));
    let mut line = line.child(match creator {
        Some(who) if Some(who) == team.actor.as_ref() => "团队 · 你创建".to_owned(),
        Some(who) => format!("团队 · {who}创建"),
        None => "团队".to_owned(),
    });
    if state == "edited" {
        line = line.child("\u{a0}·\u{a0}").child(mine("你改过，未发布"));
    } else if cases.newer.contains(&item.id)
        && let Some(version) = team.newer_version()
    {
        line = line.child(format!(" · v{version} 有更新"));
    }
    line
}

fn catalog_view(page: &Page, target: &Target, cx: &mut Context<Dashboard>) -> AnyElement {
    let items = page.overview.catalog.as_deref().unwrap_or_default();
    let sync = super::team::sync_bar(page, cx);
    if page.overview.catalog_issue.is_some() || items.is_empty() {
        let view = if items.is_empty() && page.overview.catalog_issue.is_none() {
            EmptyView::Cases
        } else {
            EmptyView::Invalid
        };
        return v_flex().w_full().gap(px(12.)).children(sync)
            .child(empty(target.icon, view, cx)).into_any_element();
    }
    let query = page.catalog_query.as_ref()
        .map(|field| field.read(cx).value().trim().to_lowercase())
        .unwrap_or_default();
    let mut list = v_flex().w_full().border_1().border_color(color(theme::LINE))
        .rounded(px(12.)).overflow_hidden();
    let mut found = false;
    for (i, item) in items.iter().enumerate() {
        if !query.is_empty() && !item.title.to_lowercase().contains(&query) {
            continue;
        }
        list = list.child(
            h_flex()
                .id(format!("tl-launch-row-{i}"))
                .test_support()
                .px(px(16.))
                .py(px(4.))
                .min_h(px(66.))
                .gap(px(14.))
                .when(found, |row| row.border_t_1().border_color(color(theme::LINE_SOFT)))
                .child(trigger(
                    v_flex().id(("tl-definition", i)).min_w_0().flex_1().gap(px(4.))
                        .mx(px(-10.)).px(px(10.)).py(px(12.)).rounded(px(8.))
                        .aria_label(item.title.clone())
                        .child(div().text_size(px(14.)).font_weight(FontWeight(550.))
                            .line_height(px(20.)).child(item.title.clone()))
                        .child(source_line(page, item).child(format!(" · {}", item.projects.iter()
                            .map(|id| platform_label(&target.source.platforms, id)).collect::<Vec<_>>().join("、")))),
                    Select::Definition(item.catalog_key.clone()), cx))
                .child(button(format!("tl-launch-now-{i}"), "运行", Lucide::Play, false, true,
                    Select::Launch(item.catalog_key.clone()), cx)),
        );
        found = true;
    }
    let list = list.when(!found, |list| list.child(div().id("tl-no-match").test_support()
        .p(px(16.)).text_color(color(theme::MUTED)).child("没有匹配的用例")));
    v_flex().w_full().gap(px(12.)).children(sync).child(list).into_any_element()
}

pub(super) fn body(
    page: &Page,
    target: &Target,
    _project_name: String,
    width: f32,
    window: &Window,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    v_flex()
        .gap(px(16.))
        .child(tabs(page, &target.name, window, cx))
        .child(match page.tab {
            _ if page.waiting_for(page.tab) => loading(
                &target.name, ["运行记录", "规则", "设备", "项目经验", "用例"][page.tab], width, cx,
            ),
            1 => rules(&page.overview, &target.source.platforms, width, cx),
            2 => fleet::grid(page, width, cx),
            3 => page.overview.experience.render(page, &target.source.platforms, window, cx),
            4 => catalog_view(page, target, cx),
            _ if page.overview.runs.is_empty() => v_flex()
                .child(h_flex().justify_end().child(button("tl-storage", "存储与清理", Lucide::Archive, false, true, Select::Storage, cx)))
                .child(empty(target.icon, EmptyView::History, cx)).into_any_element(),
            _ => run_rows(page, &target.source.platforms, width, cx),
        })
        .into_any_element()
}
impl Dashboard {
    pub(crate) fn load_report_projects(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = &self.plugin_surface.open else {
            return;
        };
        let target = &open.target;
        let Some(tool) = target.source.projects.clone() else {
            return;
        };
        let target = target.clone();
        let key = open.slot.clone();
        cx.spawn_in(w, async move |ws, cx| {
            let rows = cx
                .background_spawn(async move {
                    let data = target.read_tool(&tool, &json!({}))?;
                    serde_json::from_value::<Vec<ProjectRow>>(data["projects"].clone())
                        .map_err(|e| e.to_string())
                })
                .await;
            let _ = ws.update_in(cx, |ws, _, cx| {
                let allowed = ws.project_dirs();
                let Some(open) = ws
                    .plugin_surface
                    .open
                    .as_mut()
                    .filter(|o| Arc::ptr_eq(&key, &o.slot))
                else {
                    return;
                };
                if let (Ok(mut rows), Some(page)) = (rows, &mut open.reports) {
                    rows.retain(|r| allowed.contains(&r.root));
                    page.projects = rows;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn report_project_menu(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.plugin_surface.open.as_ref() else {
            return;
        };
        let target = &open.target;
        let Some(page) = &open.reports else { return };
        let mut lines = vec![Line::Caption("默认跟随当前对话的项目".into())];
        for row in &page.projects {
            let root = row.root.clone();
            let current = target.clone();
            let keep_experience = page.tab == 3;
            let icon = if root == target.project {
                Lucide::Check
            } else {
                Lucide::Folder
            };
            let runs = if row.runs == 0 {
                "还没有运行".to_owned()
            } else {
                format!("{} 次运行", row.runs)
            };
            lines.push(Line::Item(
                MenuItem::new(self.project_title(&root), icon, move |ws, w, cx| {
                    if !ws.project_dirs().contains(&root) {
                        return;
                    }
                    current.navigate(
                        Navigation::Page {
                            project: root.clone(),
                            route: if keep_experience {
                                json!({"focusProject":true,"tab":"experience"})
                            } else {
                                json!({"focusProject":true})
                            },
                        },
                        w,
                        cx,
                    );
                })
                .note(Some(format!("{} · {runs}", row.brief))),
            ));
        }
        lines.push(Line::Rule);
        lines.push(Line::Item(
            MenuItem::new("管理项目…", Lucide::Folder, |ws, w, cx| {
                ws.team_dialog(super::team::Kind::Projects, w, cx)
            })
            .note(Some(format!("在其他项目的对话里用 {}，会自动加入", target.name))),
        ));
        self.host.menu.open(
            lines,
            "切换项目",
            None,
            MenuPlace::Dropdown(page.project_anchor.bounds()),
            window,
            cx,
        );
    }

    pub(super) fn test_run_menu(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.plugin_surface.open.as_ref() else {
            return;
        };
        let target = &page.target;
        let Some(state) = page.reports.as_ref().filter(|s| !s.starting) else {
            return;
        };
        let target = target.clone();
        let platforms = &target.source.platforms;
        let items = state.overview.catalog.as_deref().unwrap_or_default();
        let mut whole = format!(
            "{} 个 · {}",
            items.len(),
            platforms.iter().map(|p| p.label.as_str()).collect::<Vec<_>>().join("、")
        );
        if let Some(team) = state.team.as_ref().filter(|t| t.bound() && t.unpublished > 0) {
            whole.push_str(&format!(" · 含你没发布的 {} 个", team.unpublished));
        }
        let everything = (
            "运行全部用例".to_owned(),
            Lucide::Play,
            platforms.iter().map(|platform| platform.id.clone()).collect::<Vec<_>>(),
            whole,
        );
        let services = platforms
            .iter()
            .filter(|platform| platform.kind == crate::declaration::PlatformKind::Service)
            .map(|platform| {
                let count = items.iter().filter(|i| i.projects.contains(&platform.id)).count();
                (
                    format!("只运行{}用例", platform.label),
                    Lucide::Server,
                    vec![platform.id.clone()],
                    format!("{count} 个 · 不用手机和模拟器"),
                )
            });
        let mut lines = vec![Line::Caption("在本机直接跑测试代码，不调用模型".into())];
        for (name, icon, projects, note) in std::iter::once(everything).chain(services) {
            let target = target.clone();
            let notice = format!("已开始「{name}」，在「运行记录」里看进度");
            lines.push(Line::Item(
                MenuItem::new(name, icon, move |ws, w, cx| {
                    let args = json!({"projects":projects,"environment":"local"});
                    ws.start_desktop_tests(&target, target.source.start.clone(), args, Some(notice.clone()), w, cx)
                })
                .note(Some(note)),
            ));
        }
        if let Some(retry) = target.source.retry.clone()
            && let Some(failed) = state.overview.runs.iter().find(|r| {
                r.state == "failed"
                    && r.outcome.as_deref() != Some("blocked")
                    && r.ended_at.is_some()
            })
        {
            let id = failed.run_id.clone();
            let source = target.clone();
            let mut details = vec![id.chars().take(8).collect::<String>()];
            if let Some(count) = failed.failed_cases {
                details[0].push_str(&format!(" 失败 {count} 个"));
            }
            details.extend(
                failed
                    .platforms
                    .iter()
                    .filter(|p| p.failed > 0)
                    .map(|p| platform_label(platforms, &p.name).to_owned()),
            );
            lines.push(Line::Rule);
            lines.push(Line::Item(
                MenuItem::new("重跑上次失败的用例", Lucide::RefreshCw, move |ws, w, cx| {
                    ws.start_desktop_tests(
                        &source,
                        Some(retry.clone()),
                        json!({"runId":id}),
                        Some("已开始「重跑上次失败的用例」，在「运行记录」里看进度".into()),
                        w,
                        cx,
                    )
                })
                .note(Some(details.join(" · "))),
            ));
        }
        self.host.menu.open(
            lines,
            "批量运行",
            None,
            MenuPlace::DropdownEnd(state.run_anchor.bounds()),
            window,
            cx,
        );
    }
    pub(super) fn start_desktop_tests(
        &mut self,
        target: &Target,
        tool: Option<String>,
        mut args: Value,
        notice: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.recheck_plugin_page(cx);
        let Some(open) = self.plugin_surface.open.as_mut() else {
            return;
        };
        if open.target != *target {
            return;
        }
        let Some(page) = open.reports.as_mut() else {
            return;
        };
        if page.starting {
            return;
        }
        page.starting = true;
        let slot = open.slot.clone();
        let target = target.clone();
        let pending = network::PendingRun {
            tool: tool.clone(),
            args: args.clone(),
            notice: notice.clone(),
        };
        args["requestId"] = json!(uuid::Uuid::new_v4().to_string());
        cx.notify();
        cx.spawn_in(window, async move |ws, cx| {
            let result = cx
                .background_spawn(async move {
                    let response =
                        target.call(tool.as_deref().ok_or("插件未声明运行操作")?, args)?;
                    let check = network::result_value(&response)
                        .ok()
                        .and_then(|v| v.get("networkCheck").cloned());
                    Ok::<_, String>((run_card::receipt(&response.to_string(), "runId"), check))
                })
                .await;
            let _ = ws.update_in(cx, |ws, w, cx| {
                let Some(state) = ws
                    .plugin_surface
                    .open
                    .as_mut()
                    .filter(|p| Arc::ptr_eq(&p.slot, &slot))
                    .and_then(|p| p.reports.as_mut())
                else {
                    return;
                };
                state.starting = false;
                match result {
                    Ok((_, Some(check))) => network::preflight(ws, check, pending, w, cx),
                    // Started from the case list: stay here and say where to follow it.
                    Ok(_) if notice.is_some() => {
                        w.push_notification(notice.unwrap_or_default(), cx);
                        ws.load_test_reports(None, w, cx);
                    }
                    Ok((run, None)) => {
                        state.shots = Default::default();
                        state.tab = 0;
                        state.filter = 0;
                        ws.load_test_reports(run, w, cx);
                    }
                    Err(e) => {
                        w.push_notification(run_start_error(&e), cx);
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }
}

/// Run tools use short machine codes. Show what the person can do next.
fn run_start_error(error: &str) -> String {
    match error.trim() {
        "SETUP_REQUIRED" => "这个项目还没准备好运行环境。让 Agent 先检查并准备测试工程，再回来运行。".into(),
        other => other.to_owned(),
    }
}

type ConfirmationAction = Rc<dyn Fn(&mut Window, &mut App)>;

fn confirmation(
    title: String,
    icon: IconName,
    label: &'static str,
    warning: SharedString,
    apply: ConfirmationAction,
    window: &mut Window,
    cx: &mut Context<Dashboard>,
) {
    use gpui_kit::component::{button::Button, dialog::DialogEntrance};
    let focus = cx.focus_handle();
    let panel = focus.clone();
    let cancel = cx.focus_handle().tab_index(0);
    let confirm = cx.focus_handle().tab_index(0);
    window.open_dialog(cx, move |dialog, window, _| {
        let click = apply.clone();
        let submit = apply.clone();
        let (ok, back) = (confirm.clone(), cancel.clone());
        dialog
            .centered()
            .width(px(580.).min(window.viewport_size().width - px(24.)))
            .entrance(DialogEntrance::Fade)
            .close_button(false)
            .rounded(px(16.))
            .p_0()
            .bg(color(theme::DIALOG))
            .on_ok(move |_, w, cx| {
                if ok.is_focused(w) {
                    submit(w, cx);
                } else if back.is_focused(w) {
                    w.close_dialog(cx);
                }
                false
            })
            .child(
                v_flex()
                    .id("tl-reset-dialog")
                    .test_support()
                    .track_focus(&panel)
                    .on_key_down(dismiss_panel)
                    .gap(px(10.))
                    .child(
                        h_flex()
                            .gap(px(8.))
                            .px(px(18.))
                            .pt(px(18.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(Icon::new(icon).size(px(16.)))
                            .child(title.clone()),
                    )
                    .child(detail(warning.clone()).mx(px(18.)).line_height(px(20.)))
                    .child(
                        h_flex()
                            .justify_end()
                            .px(px(18.))
                            .py(px(14.))
                            .gap(px(8.))
                            .border_t_1()
                            .border_color(color(theme::LINE_SOFT))
                            .child(
                                Button::new("tl-reset-cancel")
                                    .outline()
                                    .track_focus(&cancel)
                                    .label("取消")
                                    .on_click(|_, w, cx| w.close_dialog(cx)),
                            )
                            .child(
                                Button::new("tl-reset-confirm")
                                    .outline()
                                    .bg(theme::alpha(theme::RED, 0.14))
                                    .border_color(theme::alpha(theme::RED, 0.4))
                                    .text_color(color(theme::RED))
                                    .track_focus(&confirm)
                                    .label(label)
                                    .on_click(move |_, w, cx| click(w, cx)),
                            ),
                    ),
            )
    });
    window.focus(&focus, cx);
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct Experience {
    team: bool,
    token: String,
    rows: Vec<ExperienceRow>,
}
#[derive(Clone, Deserialize)]
struct ExperienceRow {
    id: String,
    category: String,
    projects: Vec<String>,
    problem: String,
    solution: String,
    reason: Option<String>,
    #[serde(default)]
    manual: bool,
}
pub(super) const MEMO_STATES: [(&str, &str, &str); 3] = [
    ("ready", "已验证", "Agent 直接照着做"),
    ("recheck", "待复核", "Agent 先在现场核实再用"),
    ("finding", "排查记录", "Agent 只当线索参考"),
];
impl ExperienceRow {
    fn group(&self) -> &'static str {
        match self.category.as_str() {
            "dialog" | "locator" | "navigation" => "页面操作",
            "environment" | "device" => "设备与环境",
            "recovery" | "data" => "数据处理",
            _ => "其他",
        }
    }
    fn condition(&self) -> String {
        self.problem.clone()
    }
    fn finding(&self) -> bool {
        self.reason.as_deref() == Some("finding")
    }
    fn state(&self) -> &'static str {
        match self.reason.as_deref() {
            None => "ready",
            Some("finding") => "finding",
            Some(_) => "recheck",
        }
    }
    fn rank(&self) -> usize {
        MEMO_STATES.iter().position(|(s, ..)| *s == self.state()).unwrap_or(0)
    }
    fn label(&self) -> &'static str {
        MEMO_STATES[self.rank()].1
    }
    fn note(&self) -> &'static str {
        if self.manual {
            return "你手动设置的状态";
        }
        match self.reason.as_deref() {
            None => "Agent 写用例和排查时会直接参考",
            Some("finding") => "还没复验，Agent 只当线索参考",
            Some("code_changed") => "相关工程代码改过了，Agent 使用前会先在现场复核",
            Some("evidence_expired") => "验证记录已较早，Agent 使用前会先在现场复核",
            Some("helper_changed" | "helper_unverified") => "相关公共方法改过了，Agent 使用前会先在现场复核",
            Some("diagnosis_unverified") => "相关诊断还没验证，Agent 使用前会先在现场复核",
            Some(_) => "之后的运行或诊断与这条做法对不上，Agent 使用前会先在现场复核",
        }
    }
    fn platform(&self, platforms: &Platforms) -> String {
        self.projects
            .iter()
            .map(|p| platform_label(platforms, p))
            .collect::<Vec<_>>()
            .join("、")
    }
    fn matches(&self, platforms: &Platforms, query: &str) -> bool {
        query.is_empty()
            || [self.platform(platforms), self.group().to_owned(), self.problem.clone(), self.solution.clone()]
                .join(" ")
                .to_lowercase()
                .contains(query)
    }
    fn render(
        &self,
        open: bool,
        first: bool,
        anchor: ScrollHandle,
        platforms: &Platforms,
        cx: &mut Context<Dashboard>,
    ) -> AnyElement {
        let finding = self.finding();
        let line = |el: gpui_kit::Div| if open { el } else { el.truncate() };
        let main = v_flex()
            .flex_1()
            .min_w_0()
            .child(line(
                div()
                    .text_size(px(13.5))
                    .line_height(px(20.))
                    .text_color(color(theme::TEXT)),
            ).child(self.problem.clone()))
            .child(line(
                div()
                    .mt(px(2.))
                    .text_size(px(12.5))
                    .line_height(px(19.))
                    .text_color(color(theme::MUTED)),
            ).child(if finding { format!("复核方法：{}", self.solution) } else { self.solution.clone() }))
            .when(open, |m| {
                m.child(
                    div()
                        .mt(px(6.))
                        .text_size(px(12.))
                        .text_color(color(theme::FAINT))
                        .child(format!("{} · {}", self.group(), self.note())),
                )
            });
        let summary = h_flex()
            .id(format!("tl-memo-row-{}", self.id))
            .aria_label(self.problem.clone())
            .aria_expanded(open)
            .w_full()
            .items_start()
            .gap(px(12.))
            .pl(px(16.))
            .pr(px(150.))
            .py(px(12.))
            .child(
                div().w(px(62.)).flex_none().child(
                    h_flex()
                        .id(format!("tl-memo-platform-{}", self.id))
                        .test_support()
                        .mt(px(1.))
                        .h(px(19.))
                        .px(px(7.))
                        .rounded(px(5.))
                        .bg(color(theme::RAISED))
                        .text_size(px(11.))
                        .text_color(color(theme::MUTED))
                        .child(self.platform(platforms)),
                ),
            )
            .child(main);
        let state_id = format!("tl-memo-state-{}", self.id);
        let menu_open = dolina_gpui::menu::is_outlined(&state_id.clone().into(), cx);
        let label = self.label();
        let state = h_flex()
            .id(state_id)
            .track_scroll(&anchor)
            .aria_label(format!("状态：{label}，点击修改"))
            .h(px(24.))
            .pl(px(9.))
            .pr(px(6.))
            .gap(px(3.))
            .rounded(px(6.))
            .text_size(px(12.))
            .whitespace_nowrap()
            .text_color(color(match self.state() {
                "ready" => theme::GREEN,
                "recheck" => theme::ACCENT_TEXT,
                _ => theme::MUTED,
            }))
            .when(menu_open, |el| el.bg(color(theme::RAISED)).text_color(color(theme::TEXT)))
            .child(label)
            .child(div().opacity(0.7).child(Icon::new(Lucide::ChevronDown).size(px(11.))));
        div()
            .relative()
            .group("memo-row")
            .when(!first, |d| d.border_t_1().border_color(color(theme::LINE_SOFT)))
            .child(trigger(summary, Select::MemoOpen(self.id.clone()), cx))
            .child(div().absolute().right(px(44.)).top(px(10.)).child(trigger(
                state,
                Select::MemoState(self.id.clone()),
                cx,
            )))
            .child(
                div().absolute().right(px(10.)).top(px(9.)).child(trigger(
                    h_flex()
                        .id(format!("tl-memo-delete-{}", self.id))
                        .aria_label("删除这条")
                        .size(px(26.))
                        .justify_center()
                        .rounded(px(7.))
                        .text_color(color(theme::MUTED))
                        .opacity(0.)
                        .group_hover("memo-row", |s| s.opacity(1.))
                        .focus_visible(|s| s.opacity(1.))
                        .tooltip(|w, cx| gpui_kit::component::tooltip::Tooltip::new("删除这条").build(w, cx))
                        .child(Icon::new(Lucide::Trash).size(px(14.))),
                    Select::ClearExperience(Some(self.id.clone())),
                    cx,
                )),
            )
            .into_any_element()
    }
}
impl Experience {
    fn scope(&self, name: String) -> String {
        format!(
            "{name} · {}",
            if self.team {
                "团队工作副本"
            } else {
                "本地模式"
            }
        )
    }
    fn render(
        &self,
        page: &Page,
        platforms: &Platforms,
        window: &Window,
        cx: &mut Context<Dashboard>,
    ) -> AnyElement {
        if self.rows.is_empty() {
            return frame()
                .text_size(px(13.))
                .child(
                    v_flex()
                        .py(px(36.))
                        .px(px(18.))
                        .gap(px(6.))
                        .items_center()
                        .text_center()
                        .child(div().font_weight(FontWeight::SEMIBOLD).child("还没有验证过的做法"))
                        .child(div().text_color(color(theme::MUTED)).child(
                            "解决问题并复验通过后，Agent 会在这里记下做法，只保存在本机。同项目的新对话会按需使用。",
                        )),
                )
                .into_any_element();
        }
        let query = page
            .memo_query
            .as_ref()
            .map(|q| q.read(cx).value().trim().to_lowercase())
            .unwrap_or_default();
        let count = |state: &str| self.rows.iter().filter(|r| r.state() == state).count();
        let (ready, stale, findings) = (count("ready"), count("recheck"), count("finding"));
        let bold = |n: usize| div().text_color(color(theme::TEXT)).child(format!("{n} 条"));
        let mut sum = h_flex()
            .flex_1()
            .min_w_0()
            .flex_wrap()
            .text_size(px(12.5))
            .text_color(color(theme::MUTED))
            .child(bold(ready))
            .child("已验证");
        if stale > 0 {
            sum = sum.child("，").child(bold(stale)).child("待复核");
        }
        if findings > 0 {
            sum = sum.child("，").child(bold(findings)).child("排查记录");
        }
        let sum = sum.child("。只保存在本机。");
        let top = h_flex()
            .gap(px(10.))
            .child(sum)
            .when_some(page.memo_query.as_ref(), |bar, q| {
                use gpui_kit::{Focusable as _, component::input::Input};
                let focused = q.read(cx).focus_handle(cx).is_focused(window);
                bar.child(
                    div().id("tl-memo-search").test_support().w(px(200.)).flex_none().child(
                        Styled::h(Input::new(q).appearance(false), px(30.))
                            .w_full()
                            .px(px(10.))
                            .text_size(px(12.5))
                            .rounded(px(8.))
                            .bg(color(theme::FIELD))
                            .border_1()
                            .border_color(color(if focused { theme::ACCENT } else { theme::LINE }))
                            .aria_label("搜索项目经验"),
                    ),
                )
            })
            .child(trigger(
                h_flex()
                    .id("tl-experience-clear")
                    .aria_label("清空经验")
                    .size(px(30.))
                    .flex_none()
                    .justify_center()
                    .rounded(px(7.))
                    .text_color(color(theme::MUTED))
                    .tooltip(|w, cx| gpui_kit::component::tooltip::Tooltip::new("清空经验").build(w, cx))
                    .child(Icon::new(Lucide::Trash).size(px(14.))),
                Select::ClearExperience(None),
                cx,
            ));
        let mut shown: Vec<_> = self.rows.iter().filter(|r| r.matches(platforms, &query)).collect();
        shown.sort_by_key(|r| r.rank());
        let mut body = v_flex().w_full().gap(px(0.)).child(top.mb(px(14.)));
        if !shown.is_empty() {
            let rows: Vec<_> = shown
                .into_iter()
                .enumerate()
                .map(|(i, r)| {
                    let anchor = page.memo_anchors.borrow_mut().entry(r.id.clone()).or_default().clone();
                    r.render(page.memo_open.contains(&r.id), i == 0, anchor, platforms, cx)
                })
                .collect();
            body = body.child(frame().text_size(px(13.)).children(rows).mb(px(18.)));
        } else {
            body = body.child(
                frame().child(
                    v_flex()
                        .id("tl-memo-empty")
                        .test_support()
                        .py(px(36.))
                        .gap(px(6.))
                        .items_center()
                        .child(div().font_weight(FontWeight::SEMIBOLD).child("没有符合条件的经验"))
                        .child(div().text_color(color(theme::MUTED)).child("换个搜索词看看。")),
                ),
            );
        }
        body.into_any_element()
    }
}
impl Dashboard {
    pub(super) fn memo_state_menu(&mut self, id: String, w: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self
            .plugin_surface
            .open
            .as_ref()
            .and_then(|o| o.reports.as_ref())
            .filter(|p| p.tab == 3)
        else {
            return;
        };
        let Some(row) = page.overview.experience.rows.iter().find(|r| r.id == id) else {
            return;
        };
        let Some(anchor) = page.memo_anchors.borrow().get(&id).map(|a| a.bounds()) else {
            return;
        };
        let now = row.state();
        let lines = MEMO_STATES
            .iter()
            .map(|&(state, label, desc)| {
                let id = id.clone();
                Line::Item(
                    MenuItem::new(
                        label,
                        if state == now {
                            Lucide::Check
                        } else {
                            match state {
                                "ready" => Lucide::CircleCheck,
                                "recheck" => Lucide::Eye,
                                _ => Lucide::Search,
                            }
                        },
                        move |ws, w, cx| ws.set_experience_state(id.clone(), state, w, cx),
                    )
                    .note(Some(desc)),
                )
            })
            .collect();
        self.host.menu.open(
            lines,
            "经验状态",
            Some(format!("tl-memo-state-{id}").into()),
            MenuPlace::DropdownEnd(anchor),
            w,
            cx,
        );
    }
    fn set_experience_state(
        &mut self,
        id: String,
        state: &'static str,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(open) = self.plugin_surface.open.as_ref() else {
            return;
        };
        let Some(page) = open.reports.as_ref().filter(|p| p.tab == 3) else {
            return;
        };
        let exp = &page.overview.experience;
        let Some(row) = exp.rows.iter().find(|r| r.id == id) else {
            return;
        };
        if exp.token.is_empty() || row.state() == state {
            return;
        }
        let label = MEMO_STATES.iter().find(|(s, ..)| *s == state).map(|s| s.1).unwrap_or(state);
        let target = open.target.clone();
        let slot = open.slot.clone();
        let args = json!({"token": exp.token, "id": id, "state": state});
        cx.spawn_in(w, async move |ws, cx| {
            let result = cx
                .background_spawn(async move { target.call("experience_state", args) })
                .await;
            let _ = ws.update_in(cx, |ws, w, cx| {
                if !ws
                    .plugin_surface
                    .open
                    .as_ref()
                    .is_some_and(|p| Arc::ptr_eq(&slot, &p.slot))
                {
                    return;
                }
                w.push_notification(
                    result.map(|_| format!("已改为「{label}」")).unwrap_or_else(|e| e),
                    cx,
                );
                ws.load_test_reports(None, w, cx);
            });
        })
        .detach();
    }
    pub(super) fn confirm_experience(
        &self,
        id: Option<String>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(open) = self.plugin_surface.open.as_ref() else {
            return;
        };
        let Some(page) = open.reports.as_ref().filter(|p| p.tab == 3) else {
            return;
        };
        let exp = &page.overview.experience;
        if exp.token.is_empty() || exp.rows.is_empty() {
            return;
        }
        let target = open.target.clone();
        let token = exp.token.clone();
        let mut args = json!({"token":token});
        let (title, label, warning, done) = if let Some(id) = id {
            let Some(row) = exp.rows.iter().find(|row| row.id == id) else {
                return;
            };
            args["id"] = json!(id);
            (
                "删除这条项目经验？".to_owned(),
                "删除",
                format!(
                    "{} · {}\n\n删除后，新对话不再使用这条经验。用例和报告会保留。",
                    row.condition(),
                    row.solution
                ),
                "已删除这条经验",
            )
        } else {
            (format!("清空 {} 的项目经验？",exp.scope(self.project_title(&target.project))),"清空经验",
             "清除当前项目和工作副本在本机记住的构建经验、处理方法和近期失败提示。用例、运行报告、设备和账号会保留。无法撤销。".to_owned(),"已清空项目经验")
        };
        let slot = open.slot.clone();
        let owner = cx.entity().downgrade();
        let apply = Rc::new(move |w: &mut Window, cx: &mut App| {
            w.close_dialog(cx);
            let _ = owner.update(cx, |ws, cx| {
                let Some(current) = ws
                    .plugin_surface
                    .open
                    .as_ref()
                    .filter(|p| Arc::ptr_eq(&slot, &p.slot) && p.target == target)
                else {
                    return;
                };
                if !current
                    .reports
                    .as_ref()
                    .is_some_and(|p| p.tab == 3 && p.overview.experience.token == token)
                {
                    return;
                }
                let target = target.clone();
                let args = args.clone();
                let slot = slot.clone();
                cx.spawn_in(w, async move |ws, cx| {
                    let result = cx
                        .background_spawn(async move {
                            target.call(
                                target
                                    .source
                                    .clear_experience
                                    .as_deref()
                                    .ok_or("插件未声明清空经验")?,
                                args,
                            )
                        })
                        .await;
                    let _ = ws.update_in(cx, |ws, w, cx| {
                        if !ws
                            .plugin_surface
                            .open
                            .as_ref()
                            .is_some_and(|p| Arc::ptr_eq(&slot, &p.slot))
                        {
                            return;
                        }
                        w.push_notification(
                            result.map(|_| done.to_owned()).unwrap_or_else(|e| e),
                            cx,
                        );
                        ws.load_test_reports(None, w, cx);
                    });
                })
                .detach();
            });
        });
        confirmation(title, Lucide::Trash, label, warning.into(), apply, w, cx);
    }
}

impl Page {
    // A split overview may have no inventory, or an older one than the device
    // tab. Only the first overview for this checkout seeds the device cards.
    pub(super) fn install_overview(&mut self, mut next: Arc<Overview>) {
        if next.split && self.overview.split {
            if next.fleet_scope.is_some() && next.fleet_scope == self.overview.fleet_scope {
                if self.overview.has_devices {
                    let current = Arc::make_mut(&mut self.overview);
                    let next = Arc::make_mut(&mut next);
                    next.devices = std::mem::take(&mut current.devices);
                    next.candidates = std::mem::take(&mut current.candidates);
                    next.issues = std::mem::take(&mut current.issues);
                    next.reset = std::mem::take(&mut current.reset);
                    next.has_devices = true;
                }
            } else if next.fleet_scope != self.overview.fleet_scope {
                self.shots = Default::default();
                if self.tab == 2 {
                    self.shots.request_on_entry();
                }
            }
        }
        self.overview = next;
    }

    fn waiting_for(&self, tab: usize) -> bool {
        (!self.loaded && self.loading) || (self.overview.split && match tab {
            2 => !self.overview.has_devices && self.fleet_loading,
            3 => !self.overview.has_experience && self.experience_loading,
            _ => false,
        })
    }
}

impl Overview {
    pub(super) fn catalog_fingerprint(&self) -> Vec<(String, Option<String>)> {
        self.catalog
            .iter()
            .flatten()
            .map(|i| (i.catalog_key.clone(), i.state.clone()))
            .collect()
    }
    pub(super) fn merge(&mut self, section: Section, mut data: Self) {
        match section {
            Section::Devices => {
                // Keep rows in place as independent platform scans arrive.
                // New hardware is appended instead of shifting existing cards.
                let positions: std::collections::HashMap<_, _> = self
                    .devices
                    .iter()
                    .enumerate()
                    .map(|(i, d)| ((d.platform.clone(), d.id.clone()), i))
                    .collect();
                if data.partial {
                    // Other platforms may be absent or include stale cached
                    // rows. Only replace the ones this scan has completed.
                    // Older services cannot tell us this, so wait for final.
                    if data.platforms.is_empty() {
                        return;
                    }
                    let completed = |platform: &String| data.platforms.contains(platform);
                    data.devices.retain(|d| completed(&d.platform));
                    data.candidates.retain(|d| completed(&d.platform));
                    data.issues.retain(|i| completed(&i.platform));
                    data.devices.extend(self.devices.drain(..).filter(|d| !completed(&d.platform)));
                    data.candidates.extend(self.candidates.drain(..).filter(|d| !completed(&d.platform)));
                    data.issues.extend(self.issues.drain(..).filter(|i| !completed(&i.platform)));
                }
                self.devices = data.devices;
                self.devices.sort_by_key(|d| {
                    positions
                        .get(&(d.platform.clone(), d.id.clone()))
                        .copied()
                        .unwrap_or(usize::MAX)
                });
                self.candidates = data.candidates;
                self.issues = data.issues;
                self.reset = data.reset;
                self.has_devices = true;
            }
            Section::Experience => {
                self.experience = data.experience;
                self.has_experience = true;
            }
            Section::Cases => self.team_cases = data.team_cases,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_updates_are_scoped_to_the_completed_platform_and_checkout() {
        let mut page = Page::default();
        let phone = json!({"id":"phone", "name":"Phone", "platform":"android", "state":"idle"});
        let sim = json!({"id":"sim", "name":"Sim", "platform":"ios", "state":"idle"});
        let old = json!({"id":"old", "name":"Old", "platform":"ios", "state":"offline"});
        let overview = |value| Arc::new(serde_json::from_value(value).unwrap());
        page.install_overview(overview(json!({
            "fleetScope":"one", "split":true, "hasDevices":true, "devices":[sim,phone],
            "candidates":[sim], "issues":[{"platform":"ios", "message":"slow"}]
        })));
        for data in [
            json!({"split":true,"fleetScope":"one"}),
            json!({"split":true,"fleetScope":"one","hasDevices":true,"devices":[old]}),
        ] {
            page.install_overview(overview(data));
            assert!(page.overview.has_devices);
            assert_eq!(page.overview.devices.len(), 2);
        }
        let data = Arc::make_mut(&mut page.overview);
        for partial in [
            json!({"partial":true, "devices":[phone]}),
            json!({"partial":true, "platforms":["android"], "devices":[phone,old],
                   "candidates":[old], "issues":[{"platform":"ios", "message":"stale"}]}),
            json!({"partial":true, "platforms":["android"], "devices":[phone]}),
        ] {
            data.merge(Section::Devices, serde_json::from_value(partial).unwrap());
            assert_eq!(data.devices.len(), 2);
            assert_eq!(data.devices[0].id, "sim");
            assert_eq!(data.devices[1].id, "phone");
            assert_eq!(data.candidates.len(), 1);
            assert_eq!(data.candidates[0].id, "sim");
            assert_eq!(data.issues[0].message, "slow");
        }
        data.merge(Section::Devices, serde_json::from_value(json!({
            "partial":true, "platforms":["ios"], "devices":[]
        })).unwrap());
        assert_eq!(data.devices.len(), 1);
        assert_eq!(data.devices[0].id, "phone");
        assert!(data.candidates.is_empty());
        assert!(data.issues.is_empty());
        page.install_overview(overview(json!({"fleetScope":"two","split":true})));
        assert!(page.overview.devices.is_empty());
        assert!(!page.overview.has_devices);
    }

    #[test]
    fn setup_required_explains_the_next_step() {
        assert_eq!(
            run_start_error("SETUP_REQUIRED"),
            "这个项目还没准备好运行环境。让 Agent 先检查并准备测试工程，再回来运行。"
        );
        assert_eq!(run_start_error("其他错误"), "其他错误");
    }
}
