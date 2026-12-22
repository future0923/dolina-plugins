//! Compact conversation receipts. Image bytes stay in Test Lab until a frame is selected.
use super::*;
use dolina_gpui::surface::{GalleryAction, GalleryImage};
use gpui_kit::component::button::{Button, ButtonVariants as _};

pub(super) fn picture(
    target: &Target,
    run: &str,
    meta: &artifacts::Artifact,
    label: String,
) -> GalleryImage {
    let service = target.clone();
    let id = meta.id.clone();
    let run = run.to_string();
    let name = meta.name.clone();
    let directory = target.project.clone();
    GalleryImage {
        name: name.clone(),
        detail: format!("{} · {}", target.name, label),
        load: Arc::new(move || {
            let method = service
                .source
                .artifact
                .as_deref()
                .ok_or("没有截图读取工具")?;
            artifacts::read_image(service.read_tool(method, &json!({"runId":run,"id":id}))?)
        }),
        actions: vec![GalleryAction {
            label: "保存原图".into(),
            invoke: Rc::new(move |image, w, cx| {
                artifacts::save_original(image, &name, &directory, w, cx)
            }),
        }],
    }
}

pub(super) struct Row {
    pub title: String,
    pub detail: String,
    pub ms: u64,
    pub state: StepState,
    pub images: Vec<GalleryImage>,
}
#[derive(Default)]
pub(super) struct Disclosure {
    pub expanded: bool,
    pub selected: Option<usize>,
}
fn show(
    target: Target,
    frames: Rc<Vec<GalleryImage>>,
    index: usize,
    bounds: ScrollHandle,
) -> impl Fn(&mut Window, &mut App) + Clone {
    move |w, cx| {
        target.navigate(
            Navigation::Gallery {
                images: frames.as_ref().clone(),
                index,
                origin: bounds.bounds(),
            },
            w,
            cx,
        )
    }
}
pub(super) fn trace<T: 'static>(
    target: &Target,
    rows: Vec<Row>,
    phase: &str,
    ms: u64,
    access: fn(&mut T) -> &mut Disclosure,
    state: &Disclosure,
    cx: &mut Context<T>,
) -> AnyElement {
    if rows.is_empty() {
        return div().into_any_element();
    }
    let frames = Rc::new(
        rows.iter()
            .flat_map(|row| row.images.iter().cloned())
            .collect::<Vec<_>>(),
    );
    let live = matches!(phase, "running" | "building" | "queued");
    let origin = ScrollHandle::new();
    let label = format!(
        "{} · {} {} 次",
        target.name,
        if live { "已操作" } else { "操作" },
        rows.len()
    );
    let toggle = move |s: &mut T, cx: &mut Context<T>| {
        let d = access(s);
        d.expanded = !d.expanded;
        cx.notify()
    };
    let header = h_flex()
        .id("tl-actions")
        .role(Role::Button)
        .tab_index(0)
        .test_support()
        .aria_label(label.clone())
        .cursor_pointer()
        .focus_visible(|b| b.border_1().border_color(color(theme::ACCENT_TEXT)))
        .rounded(px(6.))
        .hover(|el| el.bg(color(theme::HOVER)))
        .h(px(28.))
        .px(px(4.))
        .gap(px(8.))
        .child(Icon::new(Lucide::Wrench).size(px(14.)))
        .child(
            detail(label)
                .text_size(px(14.))
                .text_color(color(theme::TEXT_2)),
        )
        .when(live, |el| {
            el.child(dolina_gpui::running_feedback::running_mark(12.))
        })
        .when(!live, |el| {
            let (_, tone, icon) = status(phase);
            el.child(Icon::new(icon).size(px(14.)).text_color(color(tone)))
        })
        .child(detail(dashboard::elapsed(ms as i64)))
        .child(
            Icon::new(if state.expanded {
                Lucide::ChevronDown
            } else {
                Lucide::ChevronRight
            })
            .size(px(13.))
            .text_color(color(theme::MUTED)),
        )
        .on_click(cx.listener(move |s, _, _, cx| toggle(s, cx)))
        .on_key_down(cx.listener(move |s, e: &gpui_kit::KeyDownEvent, _, cx| {
            if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                cx.stop_propagation();
                toggle(s, cx)
            }
        }));
    let mut line = h_flex()
        .w_full()
        .min_w_0()
        .flex_wrap()
        .gap(px(8.))
        .child(header);
    if !frames.is_empty() {
        let open = show(target.clone(), frames.clone(), 0, origin.clone());
        line = line.child(
            div().id("tl-shots-origin").track_scroll(&origin).child(
                Button::new("tl-shots")
                    .ghost()
                    .h(px(28.))
                    .px(px(4.))
                    .icon(Icon::new(Lucide::Image).size(px(14.)))
                    .label(format!("{} 张截图", frames.len()))
                    .on_click(move |_, w, cx| open(w, cx)),
            ),
        );
    }
    let mut body = v_flex().w_full().min_w_0().child(line);
    if state.expanded {
        let mut list = v_flex()
            .id("tl-actions-list")
            .max_h(px(296.))
            .overflow_y_scroll()
            .pl(px(12.))
            .border_l_1()
            .border_color(color(theme::LINE_SOFT));
        let mut index = 0;
        for (i, row) in rows.into_iter().enumerate() {
            let open = state.selected == Some(i);
            let bounds = ScrollHandle::new();
            let mut entry = h_flex()
                .min_w_0()
                .gap(px(8.))
                .min_h(px(30.))
                .child(
                    Icon::new(status(row.state.phase()).2)
                        .size(px(13.))
                        .text_color(color(status(row.state.phase()).1)),
                )
                .child(
                    h_flex()
                        .id(("tl-action", i))
                        .role(Role::Button)
                        .tab_index(0)
                        .test_support()
                        .aria_label(row.title.clone())
                        .focus_visible(|b| b.border_1().border_color(color(theme::ACCENT_TEXT)))
                        .on_key_down(cx.listener(move |s, e: &gpui_kit::KeyDownEvent, _, cx| {
                            if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                                cx.stop_propagation();
                                access(s).selected = (!open).then_some(i);
                                cx.notify();
                            }
                        }))
                        .flex_1()
                        .min_w_0()
                        .cursor_pointer()
                        .gap(px(5.))
                        .child(
                            detail(row.title.clone())
                                .truncate()
                                .text_color(color(theme::TEXT)),
                        )
                        .child(
                            Icon::new(if open {
                                Lucide::ChevronDown
                            } else {
                                Lucide::ChevronRight
                            })
                            .size(px(12.)),
                        )
                        .on_click(cx.listener(move |s, _, _, cx| {
                            access(s).selected = (!open).then_some(i);
                            cx.notify()
                        })),
                )
                .child(detail(dashboard::elapsed(row.ms as i64)));
            if !row.images.is_empty() {
                let view = show(target.clone(), frames.clone(), index, bounds.clone());
                let keyboard = view.clone();
                entry = entry.child(
                    div()
                        .id(("tl-action-shot", i))
                        .test_support()
                        .role(Role::Button)
                        .tab_index(0)
                        .aria_label(format!("查看截图 · {}", row.title))
                        .focus_visible(|b| b.border_1().border_color(color(theme::ACCENT_TEXT)))
                        .track_scroll(&bounds)
                        .cursor_pointer()
                        .child(Icon::new(Lucide::Image).size(px(15.)))
                        .on_click(move |_, w, cx| view(w, cx))
                        .on_key_down(move |e: &gpui_kit::KeyDownEvent, w, cx| {
                            if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                                cx.stop_propagation();
                                keyboard(w, cx)
                            }
                        }),
                );
                index += row.images.len();
            }
            list = list.child(entry);
            if open {
                list = list.child(
                    detail(row.detail)
                        .p(px(9.))
                        .rounded(px(6.))
                        .bg(color(theme::FIELD))
                        .font_family(theme::mono(cx)),
                )
            }
        }
        body = body.child(list);
    }
    body.into_any_element()
}

pub(super) fn rows(target: &Target, r: &Report) -> Vec<Row> {
    let mut rows = vec![];
    for case in &r.cases {
        let os = dashboard::platform_label(&r.platforms, &case.project);
        for (i, step) in case.trace.iter().enumerate() {
            let number = case.step_count.saturating_sub(case.trace.len()) + i + 1;
            let title = format!("{os} · 第 {number} 步 · {}", step.label());
            let images = case
                .frames
                .iter()
                .filter(|f| f.step_id.as_deref() == Some(step.step_id.as_str()))
                .map(|f| picture(target, &r.run.run_id, f, title.clone()))
                .collect();
            rows.push(Row {
                images,
                title,
                detail: case.title.clone(),
                ms: step.duration_ms.unwrap_or(0),
                state: case
                    .step_states
                    .get(number - 1)
                    .copied()
                    .unwrap_or_else(|| step.state(true))
                    .settled(case.result.is_none() && r.run.state == "running"),
            });
        }
        for frame in case.frames.iter().filter(|f| {
            !case
                .trace
                .iter()
                .any(|s| f.step_id.as_deref() == Some(s.step_id.as_str()))
        }) {
            let title = format!("{os} · {}", frame.title.as_deref().unwrap_or(&case.title));
            rows.push(Row {
                images: vec![picture(target, &r.run.run_id, frame, title.clone())],
                title,
                detail: case.title.clone(),
                ms: 0,
                state: StepState::Passed,
            });
        }
        if !case.frames.is_empty() || !case.trace.is_empty() {
            continue;
        }
        for a in &case.attempts {
            for (index, step) in a
                .steps
                .iter()
                .enumerate()
                .filter(|(_, s)| s.in_tree() || s.artifacts.iter().any(|x| x.is_image()))
            {
                let title = format!(
                    "{os} · 第 {} 步 · {}",
                    a.displayed_step_number(index),
                    step.label()
                );
                let images = step
                    .artifacts
                    .iter()
                    .filter(|m| m.is_image() && !m.purged)
                    .map(|m| picture(target, &r.run.run_id, m, title.clone()))
                    .collect();
                rows.push(Row {
                    title,
                    images,
                    state: step.state(case.result.is_none() && r.run.state == "running"),
                    ms: step.duration_ms.unwrap_or(0),
                    detail: format!(
                        "{} · {}\n{}",
                        case.title,
                        step.semantic
                            .as_deref()
                            .or(step.category.as_deref())
                            .unwrap_or("test.step"),
                        step.error
                            .as_deref()
                            .map(plain_error)
                            .unwrap_or_else(|| if step.skipped {
                                "跳过"
                            } else if step.duration_ms.is_none() {
                                "进行中"
                            } else {
                                "通过"
                            }
                            .into())
                    ),
                });
            }
            for m in a.artifacts.iter().filter(|m| m.is_image() && !m.purged) {
                let title = format!("{os} · {}", case.title);
                rows.push(Row {
                    images: vec![picture(target, &r.run.run_id, m, title.clone())],
                    title,
                    detail: m.name.clone(),
                    ms: 0,
                    state: if a.error.is_some() {
                        StepState::Failed
                    } else {
                        StepState::Passed
                    },
                });
            }
        }
    }
    rows
}

#[derive(Deserialize)]
struct Failure {
    step: usize,
    title: String,
}

#[derive(Deserialize)]
struct Lane {
    project: String,
    state: String,
    steps: usize,
    failure: Option<Failure>,
}

#[derive(Deserialize)]
struct Entry {
    #[serde(flatten)]
    run: Run,
    #[serde(default)]
    lanes: Vec<Lane>,
}

#[derive(Deserialize)]
struct Index {
    history: Vec<Entry>,
    retention: Option<u32>,
}

impl Entry {
    fn visible(&self, filter: Option<&str>) -> bool {
        !self.run.archived && filter.is_none_or(|p| self.run.projects.iter().any(|v| v == p))
    }

    fn summary(&self, filter: Option<&str>) -> (&str, String) {
        let lane = filter.and_then(|p| self.lanes.iter().find(|l| l.project == p));
        if filter.is_some() && lane.is_none() && !self.lanes.is_empty() {
            return ("not_run", status("not_run").0.into());
        }
        let state = lane.map_or(self.run.state.as_str(), |l| l.state.as_str());
        if let Some(f) = lane.and_then(|l| l.failure.as_ref()) {
            return (state, format!("第 {} 步 · {}", f.step, f.title));
        }
        let count = lane
            .map(|l| l.steps)
            .unwrap_or_else(|| self.lanes.iter().map(|l| l.steps).sum());
        if state == "passed" && count > 0 {
            return (state, format!("{count} 步通过"));
        }
        (state, status(state).0.to_owned())
    }
}

struct History {
    target: Target,
    title: String,
    entries: Vec<Entry>,
    filter: Option<String>,
    days: Option<u32>,
    focus: FocusHandle,
    loading: bool,
    offline: bool,
    run: String,
}

impl History {
    fn sync(&mut self, cx: &mut Context<Self>) {
        if self.loading || self.run.is_empty() {
            return;
        }
        self.loading = true;
        self.offline = false;
        let target = self.target.clone();
        let run = self.run.clone();
        cx.spawn(async move |panel, cx| {
            let result = cx
                .background_spawn(async move {
                    let value = target.read_tool(
                        &target.source.report,
                        &json!({"runId":run,"historyOnly":true}),
                    )?;
                    serde_json::from_value::<Index>(value).map_err(|e| e.to_string())
                })
                .await;
            let _ = panel.update(cx, |s, cx| {
                s.loading = false;
                match result {
                    Ok(index) => {
                        s.days = index.retention.or(s.days);
                        if !index.history.is_empty() {
                            s.entries = index.history;
                        }
                    }
                    Err(_) => s.offline = true,
                }
                cx.notify()
            });
        })
        .detach();
        cx.notify()
    }

    fn open(&self, i: usize, w: &mut Window, cx: &mut App) {
        let Some(entry) = self
            .entries
            .get(i)
            .filter(|e| e.visible(self.filter.as_deref()))
        else {
            return;
        };
        w.close_sheet(cx);
        self.target.navigate(
            Navigation::Page {
                project: self.target.project.clone(),
                route: json!({"run":entry.run.run_id,"platform":self.filter}),
            },
            w,
            cx,
        );
    }
}

pub(super) fn history(target: Target, r: &Report, ids: &[String], w: &mut Window, cx: &mut App) {
    let mut entries = vec![];
    for run in r.history.iter().chain(std::iter::once(&r.run)) {
        if entries.iter().any(|e: &Entry| e.run.run_id == run.run_id) {
            continue;
        }
        entries.push(Entry {
            run: run.clone(),
            lanes: vec![],
        });
    }
    // A live grouped receipt may precede its first report. Keep links, without
    // assigning the active run's outcome or platforms to an earlier run.
    for id in ids {
        if !entries.iter().any(|e| e.run.run_id == *id) {
            let mut pending = r.run.clone();
            pending.run_id = id.clone();
            pending.state.clear();
            pending.projects.clear();
            pending.ended_at = None;
            pending.kept = false;
            pending.archived = false;
            entries.push(Entry {
                run: pending,
                lanes: vec![],
            });
        }
    }
    let panel = cx.new(|cx| {
        let mut panel = History {
            target,
            title: r.run.title.clone(),
            entries,
            filter: None,
            days: r.retention,
            focus: cx.focus_handle(),
            loading: false,
            offline: false,
            run: r.run.run_id.clone(),
        };
        panel.sync(cx);
        panel
    });
    let focus = panel.read(cx).focus.clone();
    w.open_sheet(cx, move |sheet, w, _| {
        sheet
            .title("调试记录")
            .size(px(440.).min(w.viewport_size().width))
            .child(panel.clone())
    });
    w.focus(&focus, cx);
}
impl Render for History {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let mut tabs = h_flex().flex_wrap().gap(px(4.));
        let mut options = vec![None];
        for entry in &self.entries {
            for name in &entry.run.projects {
                if !options.contains(&Some(name.clone())) {
                    options.push(Some(name.clone()))
                }
            }
        }
        for (i, option) in options.into_iter().enumerate() {
            let label = option
                .as_ref()
                .map(|n| dashboard::platform_label(&self.target.source.platforms, n))
                .unwrap_or_else(|| "全部".into());
            let count = self
                .entries
                .iter()
                .filter(|e| e.visible(option.as_deref()))
                .count();
            tabs = tabs.child(
                Button::new(("tl-history-tab", i))
                    .h(px(28.))
                    .label(format!("{label} {count}"))
                    .when(self.filter == option, |b| b.primary())
                    .when(self.filter != option, |b| b.ghost())
                    .on_click(cx.listener(move |s, _, _, cx| {
                        s.filter = option.clone();
                        cx.notify()
                    })),
            );
        }
        let mut list = v_flex()
            .id("tl-history-rows")
            .max_h((w.viewport_size().height - px(240.)).max(px(96.)))
            .overflow_y_scroll();
        let gone = self.entries.iter().filter(|e| e.run.archived).count();
        let mut visible = 0;
        for (i, entry) in self.entries.iter().enumerate() {
            if !entry.visible(self.filter.as_deref()) {
                continue;
            }
            visible += 1;
            let run = &entry.run;
            let os = run
                .projects
                .iter()
                .filter(|p| self.filter.as_ref().is_none_or(|f| f == *p))
                .map(|n| dashboard::platform_label(&self.target.source.platforms, n))
                .collect::<Vec<_>>()
                .join(" / ");
            let (state, mut summary) = entry.summary(self.filter.as_deref());
            if self.filter.is_none()
                && state == "failed"
                && let Some(lane) = entry.lanes.iter().find(|l| l.failure.is_some())
            {
                let (_, text) = entry.summary(Some(&lane.project));
                summary = if entry.lanes.len() > 1 {
                    format!(
                        "{} · {text}",
                        dashboard::platform_label(&self.target.source.platforms, &lane.project)
                    )
                } else {
                    text
                };
            }
            let (_, tone, icon) = status(state);
            let note = if run.kept { " · 已保留" } else { "" };
            let title = format!(
                "{}第 {} 次调试{note}",
                if os.is_empty() {
                    String::new()
                } else {
                    format!("{os} · ")
                },
                self.entries.len() - i
            );
            let elapsed = run
                .ended_at
                .map(|end| dashboard::elapsed((end - run.started_at).num_milliseconds()))
                .unwrap_or_default();
            list = list.child(
                h_flex()
                    .id(("tl-debug", i))
                    .role(Role::Button)
                    .tab_index(0)
                    .test_support()
                    .aria_label(format!("{title}，{summary}"))
                    .focus_visible(|b| b.border_1().border_color(color(theme::ACCENT_TEXT)))
                    .w_full()
                    .gap(px(10.))
                    .py(px(12.))
                    .cursor_pointer()
                    .border_b_1()
                    .border_color(color(theme::LINE_SOFT))
                    .hover(|el| el.bg(color(theme::RAISED)))
                    .child(Icon::new(icon).size(px(15.)).text_color(color(tone)))
                    .child(
                        v_flex()
                            .min_w_0()
                            .flex_1()
                            .gap(px(4.))
                            .child(detail(title).text_color(color(theme::TEXT)).truncate())
                            .child(detail(summary).truncate()),
                    )
                    .child(detail(elapsed))
                    .child(Icon::new(Lucide::ChevronRight).size(px(14.)))
                    .on_click(cx.listener(move |s, _, w, cx| s.open(i, w, cx)))
                    .on_key_down(cx.listener(move |s, e: &gpui_kit::KeyDownEvent, w, cx| {
                        if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                            cx.stop_propagation();
                            s.open(i, w, cx)
                        }
                    })),
            );
        }
        if visible == 0 && !self.loading {
            list = list.child(detail("暂无详细记录，原对话保留测试结论。"));
        }
        let mut retention = self
            .days
            .map(|d| format!("调试记录保留 {d} 天"))
            .unwrap_or_else(|| "调试记录".into());
        if gone > 0 {
            retention.push_str(&format!(" · 已清理 {gone} 份"));
        }
        v_flex()
            .id("tl-history-panel")
            .track_focus(&self.focus)
            .gap(px(14.))
            .w_full()
            .on_key_down(cx.listener(|_, e: &gpui_kit::KeyDownEvent, w, cx| {
                if e.keystroke.key == "escape" {
                    w.close_sheet(cx);
                    cx.stop_propagation()
                }
            }))
            .child(
                detail(self.title.clone())
                    .text_size(px(14.))
                    .text_color(color(theme::TEXT))
                    .truncate(),
            )
            .child(
                h_flex()
                    .justify_between()
                    .flex_wrap()
                    .child(detail(retention))
                    .child(
                        run_card::small_button("tl-history-storage")
                            .ghost()
                            .label("存储与清理")
                            .on_click(cx.listener(|s, _, w, cx| {
                                w.close_sheet(cx);
                                storage::open(s.target.clone(), None, w, cx)
                            })),
                    ),
            )
            .when(self.loading, |panel| {
                panel.child(detail("已显示本地摘要，正在同步"))
            })
            .when(self.offline, |panel| {
                panel.child(
                    h_flex()
                        .gap(px(8.))
                        .child(detail("服务不可用 · 保留上次结果"))
                        .child(
                            run_card::small_button("tl-history-read")
                                .ghost()
                                .label("重新读取")
                                .on_click(cx.listener(|s, _, _, cx| s.sync(cx))),
                        ),
                )
            })
            .child(tabs)
            .child(list)
    }
}
