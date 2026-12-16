use super::*;
use gpui_kit::{linear_color_stop, linear_gradient};
use std::collections::BTreeMap;

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct Overview {
    pub runs: Vec<Run>,
    rules: Vec<Rule>,
    pub(super) devices: Vec<Device>,
    candidates: Vec<Device>,
    issues: Vec<Issue>,
    #[serde(deserialize_with = "service_info")]
    service: ServiceInfo,
    reset: ResetText,
}
/// What the plugin says about resetting its devices.
#[derive(Deserialize)]
#[serde(default)]
pub(super) struct ResetText {
    /// Tooltip of the disabled reset button.
    unavailable: SharedString,
    /// Body of the reset confirmation.
    warning: SharedString,
}
impl Default for ResetText {
    fn default() -> Self {
        Self {
            unavailable: "当前设备不支持重置".into(),
            warning: "抹掉这台设备里的 App、数据和登录状态，无法撤销。".into(),
        }
    }
}
/// The plugin's own service, such as its name and the runtime it drives.
#[derive(Default, Deserialize)]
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
#[derive(Deserialize)]
pub(super) struct Platform {
    pub(super) name: String,
    pub(super) results: Vec<String>,
    pub(super) total: usize,
    pub(super) passed: usize,
    pub(super) failed: usize,
}
#[derive(Deserialize)]
struct Rule {
    pub(super) id: String,
    title: String,
    cases: usize,
    change: Option<RuleChange>,
    platforms: BTreeMap<String, CellResult>,
    history: Vec<bool>,
}
#[derive(Deserialize)]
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
#[derive(Deserialize)]
struct CellResult {
    run: String,
    passed: bool,
}
#[derive(Clone, Deserialize)]
pub(super) struct Device {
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
    #[serde(default, deserialize_with = "preview_image")]
    preview: Option<Arc<gpui_kit::Image>>,
    name: String,
    pub(super) id: String,
    pub(super) platform: String,
    pub(super) state: String,
}
#[derive(Deserialize)]
struct Issue {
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
    action(id, Some(icon), text, primary)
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
    let Some(focus) = page
        .project_focus
        .as_ref()
        .filter(|_| !page.projects.is_empty())
    else {
        return muted(format!("插件「{}」 · {name}", open.target.name))
            .line_height(px(16.5))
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
    } else if page.loading {
        "正在连接测试服务…".into()
    } else {
        "测试工作区".into()
    }];
    if let Some(detail) = &data.service.detail {
        meta.push(detail.clone())
    }
    if seen {
        let online = data.devices.iter().filter(|d| d.state == "idle").count();
        meta.push(format!("{online} 台设备空闲"));
        let off = data.devices.iter().filter(|d| d.state == "offline").count();
        if off > 0 {
            meta.push(format!("{off} 台离线"));
        }
    }
    h_flex()
        .items_start()
        .flex_wrap()
        .gap(px(16.))
        .child(
            v_flex()
                .flex_grow(1.)
                .when(width <= 640., |el| el.w_full())
                .min_w_0()
                .child(project_header(open, page, name, cx))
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
                ),
        )
        .child(
            h_flex()
                .ml_auto()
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
                                    "运行…"
                                },
                                Lucide::Play,
                                true,
                                true,
                                Select::RunMenu,
                                cx,
                            )),
                    )
                }),
        )
        .into_any_element()
}
fn tabs(page: &Page, provider: &str, cx: &mut Context<Dashboard>) -> AnyElement {
    let data = &page.overview;
    let counts = [data.runs.len(), data.rules.len(), data.devices.len()];
    let bad = data
        .rules
        .iter()
        .filter(|r| r.platforms.values().any(|c| !c.passed))
        .count();
    let mut group = h_flex()
        .id("tl-tablist")
        .role(Role::TabList)
        .aria_label("测试工作区")
        .p(px(3.))
        .gap(px(2.))
        .rounded(px(10.))
        .border_1()
        .border_color(color(theme::LINE_SOFT))
        .bg(color(theme::FIELD));
    for (i, title) in ["运行", "规则", "设备"].into_iter().enumerate() {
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
                .child(muted(counts[i].to_string()))
                .when(i == 1 && bad > 0, |b| {
                    b.child(muted(format!("{bad} 失败")).text_color(color(theme::RED)))
                })
                .on_click(
                    cx.listener(move |w, _, win, cx| w.test_report_select(Select::Tab(i), win, cx)),
                )
                .on_key_down(cx.listener(move |w, e: &gpui_kit::KeyDownEvent, win, cx| {
                    let next = match e.keystroke.key.as_str() {
                        "right" => (i + 1) % 3,
                        "left" => (i + 2) % 3,
                        "home" => 0,
                        "end" => 2,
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
        .child(muted(match page.tab {
            0 => "回归运行按代码执行，不调用模型".to_owned(),
            1 => "期望值只写在规则文件里".to_owned(),
            _ => format!("{provider} 创建的模拟器和登记的真机"),
        }))
        .into_any_element()
}
fn loading(provider: &str, width: f32, cx: &App) -> AnyElement {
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
                .child(detail(format!("正在从 {provider} 读取运行记录…"))),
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
fn empty(icon: Lucide, cx: &mut Context<Dashboard>) -> AnyElement {
    v_flex().id("tl-empty").test_support().w_full().items_center().gap(px(10.)).pt(px(56.)).pb(px(60.)).px(px(24.)).border_1().border_dashed().border_color(color(theme::LINE)).rounded(px(14.))
        .child(h_flex().items_center().justify_center().size(px(64.)).rounded(px(20.)).border_1().border_color(theme::alpha(theme::ACCENT,0.25)).relative().child(gpui_kit::svg().path(theme::PLUGIN_EMPTY_GLOW).absolute().inset_0().size_full().text_color(color(theme::ACCENT))).child(Icon::new(icon).size(px(26.)).text_color(color(theme::ACCENT_TEXT))))
        .child(div().mt(px(6.)).text_size(px(15.)).font_weight(FontWeight::SEMIBOLD).child("还没有运行记录"))
        .child(div().max_w(px(440.)).text_center().text_size(px(13.)).line_height(px(20.8)).text_color(color(theme::MUTED)).child("让 Agent 先搭好测试工程，探索 App 并写出第一条用例。用例写好后，回归运行不再调用模型。"))
        .child(h_flex().mt(px(8.)).gap(px(8.)).child(button("tl-empty-agent","让 Agent 写用例",Lucide::Bot,true,false,Select::Agent,cx)).child(button("tl-empty-devices","看设备",Lucide::Monitor,false,false,Select::Tab(2),cx)))
        .child(h_flex().mt(px(16.)).gap(px(18.)).flex_wrap().justify_center().children(["Agent 探索 App","写成用例代码","运行并看报告"].into_iter().enumerate().map(|(i,s)|h_flex().gap(px(6.)).child(h_flex().size(px(18.)).justify_center().rounded_full().bg(color(theme::RAISED)).text_size(px(11.)).text_color(color(theme::MUTED)).child((i+1).to_string())).child(detail(s))))).into_any_element()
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
        .filter(|r| matches!(r.state.as_str(), "passed" | "failed" | "error"))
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
        .child(muted("最近 100 次运行 · 附件保留 14 天"));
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
        for p in &r.platforms {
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
            .aria_label(format!("{} {}", r.title, status(&r.state).0))
            .gap(px(if width < 520. { 10. } else { 14. }))
            .px(px(16.))
            .py(px(12.))
            .when(count > 0, |el| {
                el.border_t_1().border_color(color(theme::LINE_SOFT))
            })
            .child(glyph(&r.state))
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
                            .child(muted(short).font_family(theme::mono(cx))),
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
                            || status(&r.state).0.into(),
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
pub(super) use fleet::preview_image;
pub(super) fn body(
    page: &Page,
    target: &Target,
    width: f32,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    v_flex()
        .gap(px(16.))
        .child(tabs(page, &target.name, cx))
        .child(match page.tab {
            _ if !page.loaded && page.loading => loading(&target.name, width, cx),
            1 => rules(&page.overview, &target.source.platforms, width, cx),
            2 => fleet::grid(page, width, cx),
            _ if page.overview.runs.is_empty() => empty(target.icon, cx),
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
                            route: json!({"focusProject":true}),
                        },
                        w,
                        cx,
                    );
                })
                .note(Some(format!("{} · {runs}", row.brief))),
            ));
        }
        lines.push(Line::Rule);
        lines.push(Line::Caption(
            format!("在其他项目里用 {}，会自动加入", target.name).into(),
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
        let everything = (
            "全部回归".to_owned(),
            Lucide::Play,
            platforms
                .iter()
                .map(|platform| platform.id.clone())
                .collect::<Vec<_>>(),
            platforms
                .iter()
                .map(|platform| platform.label.as_str())
                .collect::<Vec<_>>()
                .join("、"),
        );
        let services = platforms
            .iter()
            .filter(|platform| platform.kind == crate::declaration::PlatformKind::Service)
            .map(|platform| {
                (
                    format!("只跑{}", platform.label),
                    Lucide::Server,
                    vec![platform.id.clone()],
                    "不占设备".to_owned(),
                )
            });
        let mut lines = vec![Line::Caption("直接运行，不调用模型".into())];
        for (name, icon, projects, note) in std::iter::once(everything).chain(services) {
            let target = target.clone();
            lines.push(Line::Item(
                MenuItem::new(name, icon, move |ws, w, cx| {
                    let args = json!({"projects":projects,"environment":"local"});
                    ws.start_desktop_tests(&target, target.source.start.clone(), args, w, cx)
                })
                .note(Some(note)),
            ));
        }
        if let Some(retry) = target.source.retry.clone()
            && let Some(failed) = state
                .overview
                .runs
                .iter()
                .find(|r| r.state == "failed" && r.ended_at.is_some())
        {
            let id = failed.run_id.clone();
            let source = target.clone();
            let mut details = Vec::new();
            if let Some(count) = failed.failed_cases {
                details.push(format!("{count} 项"));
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
                MenuItem::new(
                    format!("重跑 {} 的失败", id.chars().take(8).collect::<String>()),
                    Lucide::RefreshCw,
                    move |ws, w, cx| {
                        ws.start_desktop_tests(
                            &source,
                            Some(retry.clone()),
                            json!({"runId":id}),
                            w,
                            cx,
                        )
                    },
                )
                .note((!details.is_empty()).then(|| details.join(" · "))),
            ));
        }
        self.host.menu.open(
            lines,
            "运行测试",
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
        args["requestId"] = json!(uuid::Uuid::new_v4().to_string());
        cx.notify();
        cx.spawn_in(window, async move |ws, cx| {
            let result = cx
                .background_spawn(async move {
                    let response =
                        target.call(tool.as_deref().ok_or("插件未声明运行操作")?, args)?;
                    Ok::<_, String>(run_card::receipt(&response.to_string(), "runId"))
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
                    Ok(run) => {
                        state.tab = 0;
                        state.filter = 0;
                        ws.load_test_reports(run, w, cx);
                    }
                    Err(e) => {
                        w.push_notification(e, cx);
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }
}
