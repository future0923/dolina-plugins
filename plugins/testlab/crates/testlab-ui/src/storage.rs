//! Per-project retention. The service owns the clock, protected IDs and cleanup plan.
use super::*;
use gpui_kit::{
    Div, Entity, Focusable as _,
    base::Disableable,
    component::{
        button::{Button, ButtonVariants as _},
        dialog::DialogEntrance,
        input::{Input, InputEvent, InputState},
    },
};

// Refresh only affected, already mounted cards. Never retain a plugin backend
// or conversation contents in app state.
pub(super) struct Cleaned {
    pub project: PathBuf,
    pub ids: HashSet<String>,
}
impl gpui_kit::Global for Cleaned {}
impl Cleaned {
    pub fn includes(target: &Target, id: &str, cx: &App) -> bool {
        let batch = cx.global::<Self>();
        batch.project == target.project && batch.ids.contains(id)
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
struct Days {
    debug: u32,
    regression: u32,
    files: u32,
}
impl Default for Days {
    fn default() -> Self {
        Self {
            debug: 7,
            regression: 90,
            files: 14,
        }
    }
}
impl Days {
    fn values(self) -> [u32; 3] {
        [self.debug, self.regression, self.files]
    }
}
#[derive(Deserialize)]
struct Item {
    id: String,
    name: String,
    #[serde(rename = "type")]
    kind: String,
    files: u64,
    details: u64,
    release: u64,
    keep: bool,
    busy: bool,
    #[serde(default)]
    pending: bool,
    #[serde(default)]
    purged: bool,
    age: u32,
    expired: bool,
    purge: bool,
}
impl Item {
    fn debug(&self) -> bool {
        self.kind == "debug"
    }
    fn limit(&self, days: Days) -> u32 {
        if self.debug() {
            days.debug
        } else {
            days.regression
        }
    }
    fn estimate(&self, days: Days) -> u64 {
        if self.keep || self.busy || self.pending {
            0
        } else if self.age >= self.limit(days) {
            self.details + self.files
        } else if self.age >= days.files {
            self.files
        } else {
            0
        }
    }
    fn status(&self, days: Days) -> String {
        if self.busy {
            return "运行中".into();
        }
        let left = self.limit(days).saturating_sub(self.age);
        let state = if self.keep {
            "已标记保留".into()
        } else if self.pending {
            "等待同步".into()
        } else if self.expired {
            "已到期".into()
        } else if self.purge {
            format!("附件已到期 · 报告还有 {left} 天到期")
        } else {
            format!("还有 {left} 天到期")
        };
        let age = if self.age == 0 {
            "今天".into()
        } else {
            format!("{} 天前", self.age)
        };
        format!(
            "{} · {age} · {state}{}",
            if self.debug() {
                "调试记录"
            } else {
                "正式回归"
            },
            if self.purged {
                " · 附件已清理"
            } else {
                ""
            }
        )
    }
}
#[derive(Deserialize)]
struct Snapshot {
    days: Days,
    items: Vec<Item>,
    token: String,
}
fn size(n: u64) -> String {
    match n {
        0 => "0 MB".into(),
        1..=1023 => format!("{n} B"),
        1024..=1048575 => format!("{:.1} KB", n as f64 / 1024.),
        1048576..=1073741823 => format!("{:.1} MB", n as f64 / 1048576.),
        _ => format!("{:.1} GB", n as f64 / 1073741824.),
    }
}

#[test]
fn storage_units_follow_binary_boundaries() {
    const MB: u64 = 1024 * 1024;
    assert_eq!(size(0), "0 MB");
    assert_eq!(size(1023), "1023 B");
    assert_eq!(size(1024), "1.0 KB");
    assert_eq!(size(MB), "1.0 MB");
    assert_eq!(size(1023 * MB), "1023.0 MB");
    assert_eq!(size(1024 * MB), "1.0 GB");
    assert_eq!(size(17412 * MB + MB / 2), "17.0 GB");
}
fn write(target: &Target, args: Value) -> Result<Value, String> {
    let method = target
        .source
        .storage_manage
        .as_deref()
        .ok_or("插件不支持存储管理")?;
    let r = target.call(method, args)?;
    if r["isError"] == true {
        return Err("操作未完成，请重新读取清理范围".into());
    }
    if let Some(v) = r.get("structuredContent") {
        return Ok(v.clone());
    }
    serde_json::from_str(r["content"][0]["text"].as_str().unwrap_or_default())
        .map_err(|_| "存储状态格式无效".into())
}
fn update(owner: &WeakEntity<Dashboard>, target: &Target, w: &mut Window, cx: &mut App) {
    let _ = owner.update(cx, |dashboard, cx| {
        if let Some(page) = dashboard
            .plugin_surface
            .open
            .as_ref()
            .filter(|p| &p.target == target)
        {
            let id = page.reports.as_ref().and_then(|p| p.requested.clone());
            dashboard.fetch_reports(id, true, w, cx);
        }
    });
}
pub(super) fn pin(
    target: Target,
    id: String,
    keep: bool,
    w: &mut Window,
    cx: &mut Context<Dashboard>,
) {
    let owner = cx.weak_entity();
    cx.spawn_in(w, async move |_, cx| {
        let t = target.clone();
        let result = cx
            .background_spawn(
                async move { write(&t, json!({"action":"pin","runId":id,"keep":keep})) },
            )
            .await;
        let _ = cx.update(|w, cx| match result {
            Err(e) => w.push_notification(e, cx),
            Ok(_) => {
                update(&owner, &target, w, cx);
                w.push_notification(
                    if keep {
                        "已保留报告和现有附件"
                    } else {
                        "已取消保留"
                    },
                    cx,
                );
            }
        });
    })
    .detach();
}

#[derive(Clone, PartialEq)]
enum Screen {
    Settings,
    Records,
    Preview,
}
#[derive(Clone)]
enum Op {
    Load,
    Close,
    Back,
    Defaults,
    Manage,
    Filter(usize),
    Preview,
    Confirm,
    Save,
    Pin(String, bool),
}
struct Panel {
    owner: Option<WeakEntity<Dashboard>>,
    target: Target,
    focus: FocusHandle,
    fields: [Entity<InputState>; 3],
    data: Option<Snapshot>,
    busy: bool,
    screen: Screen,
    filter: usize,
    notice: Option<String>,
    error: Option<String>,
}
pub(super) fn open(
    target: Target,
    owner: Option<WeakEntity<Dashboard>>,
    w: &mut Window,
    cx: &mut App,
) {
    let panel = cx.new(|cx| {
        let fields = std::array::from_fn(|_| {
            let field = cx.new(|cx| InputState::new(w, cx));
            cx.subscribe_in(&field, w, |_: &mut Panel, _, _: &InputEvent, _, cx| {
                cx.notify()
            })
            .detach();
            field
        });
        let mut panel = Panel {
            owner,
            target,
            focus: cx.focus_handle(),
            fields,
            data: None,
            busy: false,
            filter: 0,
            screen: Screen::Settings,
            notice: None,
            error: None,
        };
        panel.request(None, w, cx);
        panel
    });
    let handle = panel.read(cx).focus.clone();
    let focus = handle.clone();
    w.open_dialog(cx, move |d, w, _| {
        let escape = panel.downgrade();
        d.centered()
            .width(px(604.).min(w.viewport_size().width - px(28.)))
            .close_button(false)
            .entrance(DialogEntrance::Fade)
            .rounded(px(17.))
            .p(px(0.))
            .bg(color(theme::DIALOG))
            .on_ok(|_, _, _| false)
            .on_cancel(move |_, w, cx| {
                let _ = escape.update(cx, |p, cx| {
                    if p.screen == Screen::Settings || p.cleaning() {
                        p.act(Op::Close, w, cx)
                    } else {
                        p.act(Op::Back, w, cx)
                    }
                });
                false
            })
            .child(
                div()
                    .id("tl-storage-panel")
                    .test_support()
                    .track_focus(&handle)
                    .max_h(w.viewport_size().height - px(36.))
                    .overflow_y_scroll()
                    .child(panel.clone()),
            )
    });
    focus.focus(w, cx);
}
impl Panel {
    fn cleaning(&self) -> bool {
        self.busy && self.screen == Screen::Preview
    }
    fn set(&self, days: Days, w: &mut Window, cx: &mut Context<Self>) {
        for (input, n) in self.fields.iter().zip(days.values()) {
            input.update(cx, |s, cx| s.set_value(n.to_string(), w, cx));
        }
    }
    fn days(&self, cx: &App) -> Option<Days> {
        let [debug, regression, files] = self.fields.each_ref().map(|f| {
            f.read(cx)
                .value()
                .trim()
                .parse::<u32>()
                .ok()
                .filter(|n| (1..=3650).contains(n))
        });
        Some(Days {
            debug: debug?,
            regression: regression?,
            files: files?,
        })
    }
    fn request(&mut self, args: Option<Value>, w: &mut Window, cx: &mut Context<Self>) {
        self.busy = true;
        let t = self.target.clone();
        let owner = self.owner.clone();
        let task = t.clone();
        let op = args
            .as_ref()
            .and_then(|v| v["action"].as_str())
            .unwrap_or("load")
            .to_owned();
        let cleaned = (op == "clean").then(|| Cleaned {
            project: t.project.clone(),
            ids: self
                .data
                .iter()
                .flat_map(|d| &d.items)
                .filter(|r| r.expired || r.purge)
                .map(|r| r.id.clone())
                .collect(),
        });
        cx.spawn_in(w, async move |this, cx| {
            let res = cx
                .background_spawn(async move {
                    let value = if let Some(args) = args {
                        write(&task, args)?
                    } else {
                        task.read_tool(
                            task.source
                                .storage_status
                                .as_deref()
                                .ok_or("插件不支持读取存储设置")?,
                            &json!({}),
                        )?
                    };
                    serde_json::from_value::<Snapshot>(value).map_err(|e| e.to_string())
                })
                .await;
            let changed = res.is_ok() && op != "load";
            let _ = this.update_in(cx, |p, w, cx| {
                p.busy = false;
                match res {
                    Err(e) => {
                        p.data = None;
                        p.error = Some(e);
                        p.screen = Screen::Settings;
                    }
                    Ok(data) => {
                        if op != "pin" {
                            p.set(data.days, w, cx);
                        }
                        p.notice = match op.as_str() {
                            "save" => Some("已保存。下次自动清理时将使用新设置。".into()),
                            "pin" => Some("已更新保留状态。".into()),
                            "clean" => {
                                let bytes = p
                                    .data
                                    .as_ref()
                                    .map(|s| s.items.iter().map(|i| i.release).sum())
                                    .unwrap_or(0);
                                p.screen = Screen::Settings;
                                let items = p.data.iter().flat_map(|s| &s.items);
                                let reports = items.clone().filter(|r| r.expired).count();
                                let files = items.filter(|r| r.purge).count();
                                Some(format!(
                                    "清理了 {reports} 份报告和 {files} 组附件，释放 {}。",
                                    size(bytes)
                                ))
                            }
                            _ => None,
                        };
                        p.data = Some(data);
                    }
                }
                cx.notify();
            });
            if changed {
                let _ = cx.update(|w, cx| {
                    if let Some(cleaned) = cleaned {
                        cx.set_global(cleaned);
                    }
                    if let Some(owner) = owner {
                        update(&owner, &t, w, cx);
                    }
                });
            }
        })
        .detach();
    }
    fn act(&mut self, op: Op, w: &mut Window, cx: &mut Context<Self>) {
        if matches!(op, Op::Close) {
            w.close_dialog(cx);
            return;
        }
        if self.busy {
            return;
        }
        self.error = None;
        self.notice = None;
        match op {
            Op::Load => self.request(None, w, cx),
            Op::Back => self.screen = Screen::Settings,
            Op::Manage => {
                self.screen = Screen::Records;
                self.filter = 0;
            }
            Op::Preview => self.screen = Screen::Preview,
            Op::Defaults => self.set(Days::default(), w, cx),
            Op::Filter(n) => self.filter = n,
            Op::Save => {
                if let Some(days) = self.days(cx) {
                    self.request(Some(json!({"action":"save","days":days})), w, cx)
                }
            }
            Op::Confirm => {
                if let Some(data) = &self.data {
                    self.request(Some(json!({"action":"clean","token":data.token})), w, cx)
                }
            }
            Op::Pin(id, keep) => {
                self.request(Some(json!({"action":"pin","runId":id,"keep":keep})), w, cx)
            }
            Op::Close => {}
        }
        self.focus.focus(w, cx);
        cx.notify();
    }
    fn button(
        &self,
        key: impl Into<SharedString>,
        text: &'static str,
        op: Op,
        cx: &Context<Self>,
    ) -> Button {
        Button::new(key.into())
            .outline()
            .label(text)
            .text_size(px(12.5))
            .h(px(30.))
            .rounded(px(8.))
            .disabled(self.busy && !matches!(op, Op::Close | Op::Confirm))
            .on_click(cx.listener(move |s, _, w, cx| s.act(op.clone(), w, cx)))
    }
    fn link(&self, id: &'static str, label: &'static str, op: Op, cx: &Context<Self>) -> Button {
        self.button(id, label, op, cx)
            .ghost()
            .compact()
            .text_color(color(theme::ACCENT_TEXT))
    }
    fn settings(&self, data: &Snapshot, w: &Window, cx: &Context<Self>) -> Div {
        let draft = self.days(cx);
        let dirty = draft != Some(data.days);
        let mut bytes = [0u64; 3];
        let mut counts = [0usize; 3];
        let mut estimated = 0;
        let mut protected = 0;
        for r in &data.items {
            let i = usize::from(!r.debug());
            bytes[i] += r.details;
            bytes[2] += r.files;
            counts[i] += usize::from(r.expired);
            counts[2] += usize::from(r.purge);
            protected += usize::from(r.keep);
            estimated += r.estimate(draft.unwrap_or(data.days));
        }
        let total = bytes.iter().sum::<u64>();
        let mut bar = h_flex()
            .w_full()
            .overflow_hidden()
            .rounded(px(6.))
            .gap(px(2.))
            .h(px(10.));
        let mut legend = h_flex().flex_wrap().gap(px(16.));
        let mut rules = v_flex()
            .rounded(px(11.))
            .border_1()
            .border_color(color(theme::LINE));
        for (i, (label, note, tone)) in [
            (
                "调试记录",
                "探索和试跑，单独计算，不计入正式回归。",
                0x5999ef,
            ),
            ("正式回归", "保留步骤、断言、运行结果和诊断。", 0x40b597),
            ("截图等附件", "附件先到期时，仍可查看报告正文。", 0xefb149),
        ]
        .into_iter()
        .enumerate()
        {
            let tone = gpui_kit::rgb(tone);
            bar = bar.child(
                div()
                    .bg(tone)
                    .h_full()
                    .w(relative(bytes[i] as f32 / total.max(1) as f32)),
            );
            legend = legend.child(
                h_flex()
                    .gap(px(6.))
                    .child(div().size(px(8.)).rounded_full().bg(tone))
                    .child(
                        detail(format!("{} {}", label, size(bytes[i])))
                            .text_color(color(theme::TEXT_2)),
                    ),
            );
            rules = rules.child(
                h_flex()
                    .px(px(14.))
                    .py(px(11.))
                    .gap(px(9.))
                    .when(i > 0, |row| {
                        row.border_t_1().border_color(color(theme::LINE_SOFT))
                    })
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap(px(2.))
                            .child(div().font_weight(FontWeight::MEDIUM).child(label))
                            .child(detail(note)),
                    )
                    .child(
                        h_flex()
                            .w(px(100.))
                            .gap(px(4.))
                            .pr(px(10.))
                            .rounded(px(8.))
                            .border_1()
                            .border_color(color(
                                if self.fields[i].read(cx).focus_handle(cx).is_focused(w) {
                                    theme::ACCENT
                                } else {
                                    theme::LINE
                                },
                            ))
                            .child(
                                Styled::h(Input::new(&self.fields[i]).appearance(false), px(30.))
                                    .w(px(66.))
                                    .text_right()
                                    .px(px(8.))
                                    .text_size(px(13.))
                                    .disabled(self.busy),
                            )
                            .child(detail("天")),
                    ),
            );
        }
        let summary = if draft.is_none() {
            "请输入 1 到 3650 之间的整数。".into()
        } else if dirty {
            format!("保存后，下次清理预计释放 {}。", size(estimated))
        } else if counts == [0; 3] {
            "暂无到期数据".into()
        } else {
            counts
                .into_iter()
                .zip(["份调试记录", "份正式回归报告", "组附件"])
                .filter(|(n, _)| *n > 0)
                .map(|(n, label)| format!("{n} {label}"))
                .collect::<Vec<_>>()
                .join("、")
        };
        v_flex()
            .gap(px(12.))
            .child(
                h_flex()
                    .gap(px(9.))
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_size(px(25.))
                            .child(size(total)),
                    )
                    .child(detail("本机占用").flex_1())
                    .child(format!("可清理 {}", size(estimated))),
            )
            .child(bar)
            .child(legend)
            .child(
                h_flex()
                    .mt(px(6.))
                    .justify_between()
                    .child("自动清理")
                    .child(self.link("ts-defaults", "恢复默认", Op::Defaults, cx)),
            )
            .child(rules)
            .child(detail(
                "从运行结束时起算。每天首次打开项目时清理到期数据，报告到期会同时删除其附件。",
            ))
            .child(
                h_flex()
                    .gap(px(7.))
                    .child(Icon::new(Lucide::Shield).size(px(14.)))
                    .child(
                        detail(format!(
                            "跳过运行中的任务和 {protected} 份已保留的报告及其附件"
                        ))
                        .flex_1(),
                    )
                    .child(self.link("ts-manage", "管理记录  ›", Op::Manage, cx)),
            )
            .child(
                h_flex()
                    .gap(px(9.))
                    .pt(px(16.))
                    .border_t_1()
                    .border_color(color(theme::LINE_SOFT))
                    .child(detail(summary).flex_1())
                    .child(
                        self.button("ts-preview", "一键清理", Op::Preview, cx)
                            .when(self.busy || dirty || counts == [0; 3], |b| {
                                b.disabled(true).opacity(0.46)
                            }),
                    )
                    .child(
                        self.button("ts-save", "保存设置", Op::Save, cx)
                            .bg(color(theme::ACCENT))
                            .text_color(color(theme::ACCENT_INK))
                            .when(self.busy || !dirty || draft.is_none(), |b| {
                                b.disabled(true).opacity(0.46)
                            }),
                    ),
            )
    }
    fn records(&self, data: &Snapshot, w: &Window, cx: &Context<Self>) -> Div {
        let preview = self.screen == Screen::Preview;
        let mut body = v_flex().gap(px(12.));
        let n = data.items.iter().filter(|r| r.keep).count();
        if preview {
            let bytes = data.items.iter().map(|r| r.release).sum();
            body = body
                .child(
                    div()
                        .text_size(px(16.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(format!("确认清理 {}？", size(bytes))),
                )
                .child(detail(
                    "只清理当前项目在本机的到期数据。聊天中的结论会保留，清理后无法恢复详情。",
                ));
        } else {
            let mut filters = h_flex().gap(px(4.)).flex_wrap();
            for (i, label) in ["全部", "调试", "正式回归", "已保留", "已到期"]
                .into_iter()
                .enumerate()
            {
                filters = filters.child(
                    self.button(format!("ts-filter-{i}"), label, Op::Filter(i), cx)
                        .ghost()
                        .compact()
                        .when(i == self.filter, |b| {
                            b.bg(alpha(theme::ACCENT, 0.12))
                                .text_color(color(theme::ACCENT_TEXT))
                        }),
                );
            }
            body = body
                .child(
                    h_flex()
                        .justify_between()
                        .child(self.link("ts-back", "‹  返回设置", Op::Back, cx))
                        .child(detail(format!("已保留 {n} 份"))),
                )
                .child(filters);
        }
        let mut list = v_flex()
            .id(format!("ts-list-{}-{preview}", self.filter))
            .when(!preview, |el| {
                el.h((w.viewport_size().height * 0.5).min(px(430.)))
            })
            .max_h((w.viewport_size().height * 0.5).min(px(430.)))
            .overflow_y_scroll()
            .rounded(px(11.))
            .border_1()
            .border_color(color(theme::LINE));
        let mut count = 0;
        for r in &data.items {
            if !(if preview {
                r.expired || r.purge
            } else {
                match self.filter {
                    1 => r.debug(),
                    2 => !r.debug(),
                    3 => r.keep,
                    4 => r.expired || r.purge,
                    _ => true,
                }
            }) {
                continue;
            }
            count += 1;
            let desc = if preview {
                let what = match (r.expired, r.purge) {
                    (true, true) if r.debug() => "调试记录及附件",
                    (true, true) => "正式回归及附件",
                    (true, false) if r.debug() => "调试记录",
                    (true, false) => "正式回归",
                    _ => "仅附件，保留报告",
                };
                format!("{} 天前 · {what}", r.age)
            } else {
                r.status(data.days)
            };
            let id = r.id.chars().take(8).collect::<String>();
            list = list.child(
                h_flex()
                    .px(px(14.))
                    .py(px(11.))
                    .gap(px(9.))
                    .when(count > 1, |row| {
                        row.border_t_1().border_color(color(theme::LINE_SOFT))
                    })
                    .child(
                        v_flex()
                            .min_w_0()
                            .flex_1()
                            .gap(px(2.))
                            .child(
                                div()
                                    .truncate()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(r.name.clone()),
                            )
                            .child(detail(format!("{id} · {desc}"))),
                    )
                    .child(detail(size(if preview {
                        r.release
                    } else {
                        r.files + r.details
                    })))
                    .when(!preview, |row| {
                        row.child(
                            self.button(
                                format!("ts-keep-{}", r.id),
                                if r.busy {
                                    "暂不可选"
                                } else if r.keep {
                                    "取消保留"
                                } else {
                                    "标记保留"
                                },
                                Op::Pin(r.id.clone(), !r.keep),
                                cx,
                            )
                            .disabled(r.busy || self.busy)
                            .when(r.keep, |b| b.text_color(color(theme::ACCENT_TEXT))),
                        )
                    }),
            );
        }
        if count == 0 {
            list = list.child(detail("没有符合条件的记录").p(px(30.)));
        }
        body = body.child(list);
        if preview {
            body.child(
                h_flex()
                    .gap(px(8.))
                    .child(detail(format!("{n} 份已保留，跳过运行中任务")).flex_1())
                    .child(self.button("ts-cancel", "取消", Op::Back, cx))
                    .child(
                        self.button(
                            "ts-confirm",
                            if self.cleaning() {
                                "清理中"
                            } else {
                                "确认清理"
                            },
                            Op::Confirm,
                            cx,
                        )
                        .w(px(96.))
                        .h(px(32.))
                        .px(px(6.))
                        .loading(self.cleaning())
                        .loading_icon(Icon::new(Lucide::LoaderCircle))
                        .bg(color(theme::RED))
                        .text_color(color(0xffffff)),
                    ),
            )
        } else {
            body.child(detail(
                "标记保留后，报告和现有附件不再自动清理。取消保留后按原结束时间计算。",
            ))
        }
    }
}
impl Render for Panel {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let name = self
            .target
            .project
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let title = match self.screen {
            Screen::Settings => "存储与清理",
            Screen::Preview => "清理预览",
            Screen::Records => "管理记录",
        };
        let mut body = v_flex().gap(px(12.)).px(px(24.)).py(px(20.));
        if let Some(error) = &self.error {
            body = body.child(
                h_flex()
                    .gap(px(8.))
                    .child(detail(error.clone()).flex_1().text_color(color(theme::RED)))
                    .child(self.link("ts-reload", "重新读取", Op::Load, cx)),
            );
        } else if self.busy && !self.cleaning() {
            body = body.child(detail(if self.data.is_some() {
                "正在更新存储状态…"
            } else {
                "正在读取存储状态…"
            }));
        } else if let Some(msg) = &self.notice {
            body = body.child(
                detail(msg.clone())
                    .text_color(color(theme::TEXT_2))
                    .bg(alpha(theme::GREEN, 0.1))
                    .rounded(px(9.))
                    .p(px(10.)),
            );
        }
        if let Some(data) = &self.data {
            body = body.child(if self.screen == Screen::Settings {
                self.settings(data, w, cx)
            } else {
                self.records(data, w, cx)
            });
        }
        v_flex()
            .text_size(px(13.))
            .text_color(color(theme::TEXT))
            .child(
                h_flex()
                    .px(px(22.))
                    .py(px(13.))
                    .gap(px(9.))
                    .border_b_1()
                    .border_color(color(theme::LINE_SOFT))
                    .child(Icon::new(Lucide::Archive).size(px(16.)))
                    .child(
                        div()
                            .text_size(px(16.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(title),
                    )
                    .child(detail(name).truncate().flex_1())
                    .child(
                        self.button("ts-close", "", Op::Close, cx)
                            .ghost()
                            .icon(Icon::new(Lucide::X).size(px(15.)))
                            .tooltip("关闭"),
                    ),
            )
            .child(body)
    }
}
