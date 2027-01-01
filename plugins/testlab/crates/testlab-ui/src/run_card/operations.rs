//! A receipt owns only metadata. Opening a gallery loads the selected image on demand.
use super::*;
use dolina_gpui::surface::GalleryImage;
use gpui_kit::component::scroll::{Scrollbar, ScrollbarMode};

#[derive(Default)]
pub(super) struct Disclosure {
    collapsed: bool,
    full: bool,
    filter: Option<String>,
    open: HashSet<String>,
    scroll: ScrollHandle,
    focus: Option<(String, FocusHandle)>,
}

#[derive(Default)]
pub(super) struct Operations {
    lanes: Vec<Lane>,
    frames: Rc<Vec<GalleryImage>>,
}
struct Lane {
    project: String,
    os: String,
    device: String,
    rows: Vec<Entry>,
    frames: std::ops::Range<usize>,
}
struct Entry {
    key: String,
    title: String,
    number: usize,
    state: StepState,
    time: Option<u64>,
    detail: String,
    frames: std::ops::Range<usize>,
}
fn device(case: &Case) -> String {
    let kind = match case.device_kind.as_deref() {
        Some("device") => Some("真机"),
        Some("simulator" | "emulator") => Some("模拟器"),
        _ => None,
    };
    [case.device_label.as_deref(), kind]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ")
}

pub(super) fn row_key(case: &Case, step: &Step, number: usize) -> String {
    let id = if case.id.is_empty() {
        &case.title
    } else {
        &case.id
    };
    format!("{}:{id}:{}:{number}", case.project, step.step_id)
}

impl Operations {
    pub(super) fn collect(target: &Target, report: &Report) -> Self {
        let mut log = Self::default();
        if report.run.archived {
            return log;
        }
        let mut frames = vec![];
        let mut seen = HashSet::new();
        let mut projects = report.run.projects.clone();
        for c in &report.cases {
            if !projects.contains(&c.project) {
                projects.push(c.project.clone());
            }
        }
        for project in projects {
            let os = dashboard::platform_label(&report.platforms, &project);
            let mut rows = vec![];
            let start = frames.len();
            let mut devices = vec![];
            for case in report.cases.iter().filter(|c| c.project == project) {
                let model = device(case);
                if !model.is_empty() && !devices.contains(&model) {
                    devices.push(model.clone());
                }
                let mut add = |frames: &mut Vec<GalleryImage>,
                               a: &artifacts::Artifact,
                               number: Option<usize>,
                               title: &str| {
                    if !a.is_image() || a.purged || !seen.insert(a.id.clone()) {
                        return;
                    }
                    let step = number.map(|n| format!("第 {n} 步 · ")).unwrap_or_default();
                    let mut image = replay::picture(target, &report.run.run_id, a, model.clone());
                    image.name = format!("{os} · {step}{title}");
                    image.detail = model.clone();
                    frames.push(image);
                };
                let live = case.result.is_none()
                    && report.run.state == "running"
                    && !report.project_states.contains_key(&project);
                let attempt = case.attempts.last();
                let feed = !case.trace.is_empty() || !case.frames.is_empty();
                let steps = if feed {
                    &case.trace[..]
                } else {
                    attempt.map_or(&[][..], |a| a.steps.as_slice())
                };
                let mut number = if feed {
                    case.step_count.saturating_sub(steps.len())
                } else {
                    0
                };
                let mut owned = HashMap::<&str, Vec<&artifacts::Artifact>>::new();
                for a in &case.frames {
                    if let Some(id) = a.step_id.as_deref().filter(|id| !id.is_empty()) {
                        owned.entry(id).or_default().push(a);
                    }
                }
                for step in steps {
                    let direct = owned.remove(step.step_id.as_str()).unwrap_or_default();
                    if !feed && !step.in_tree() {
                        for a in &step.artifacts {
                            add(&mut frames, a, None, step.label());
                        }
                        continue;
                    }
                    number += 1;
                    let first = frames.len();
                    for a in direct.into_iter().chain(&step.artifacts) {
                        add(&mut frames, a, Some(number), step.label());
                    }
                    let state = case
                        .step_states
                        .get(number - 1)
                        .copied()
                        .unwrap_or_else(|| step.state(live))
                        .settled(live);
                    let detail = step.error.as_deref().map(plain_error).unwrap_or_else(|| {
                        format!(
                            "{} · {} · {}",
                            case.title,
                            step.label(),
                            status(state.phase()).0
                        )
                    });
                    rows.push(Entry {
                        key: row_key(case, step, number),
                        title: step.label().into(),
                        number,
                        state,
                        time: step.duration_ms,
                        detail,
                        frames: first..frames.len(),
                    });
                }
                // A case attachment has no owning step. It is still available in
                // the platform gallery, without creating an extra operation.
                for a in &case.frames {
                    add(
                        &mut frames,
                        a,
                        a.step_number,
                        a.title.as_deref().unwrap_or(&case.title),
                    );
                }
                if !feed {
                    if let Some(a) = attempt {
                        for m in &a.artifacts {
                            add(&mut frames, m, None, &case.title);
                        }
                    }
                    // Older retries retain their own images, never borrowed by
                    // the newest attempt's operations or progress lights.
                    for (index, a) in case.attempts.iter().rev().skip(1).rev().enumerate() {
                        let mut number = 0;
                        for s in &a.steps {
                            if s.in_tree() {
                                number += 1;
                            }
                            for m in &s.artifacts {
                                add(
                                    &mut frames,
                                    m,
                                    s.in_tree().then_some(number),
                                    &format!("{} · 第 {} 次尝试", s.label(), index + 1),
                                );
                            }
                        }
                        for m in &a.artifacts {
                            add(
                                &mut frames,
                                m,
                                None,
                                &format!("{} · 第 {} 次尝试", case.title, index + 1),
                            );
                        }
                    }
                }
            }
            log.lanes.push(Lane {
                project,
                os,
                device: devices.join(" / "),
                rows,
                frames: start..frames.len(),
            });
        }
        log.frames = Rc::new(frames);
        log
    }
    fn count(&self) -> usize {
        self.lanes.iter().map(|l| l.rows.len()).sum()
    }
    fn lane(&self, project: &str) -> Option<&Lane> {
        self.lanes.iter().find(|l| l.project == project)
    }
}

fn button(
    id: impl Into<ElementId>,
    label: String,
    action: impl Fn(&mut RunCard, &mut Window, &mut Context<RunCard>) + Clone + 'static,
    cx: &Context<RunCard>,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let click = action.clone();
    h_flex()
        .id(id)
        .role(Role::Button)
        .tab_index(0)
        .aria_label(label)
        .cursor_pointer()
        .rounded(px(6.))
        .min_h(px(28.))
        .text_size(px(12.))
        .text_color(color(theme::MUTED))
        .gap(px(6.))
        .px(px(6.))
        .focus_visible(|b| b.border_1().border_color(color(theme::ACCENT_TEXT)))
        .hover(|b| b.bg(color(theme::HOVER)).text_color(color(theme::TEXT)))
        .on_click(cx.listener(move |s, _, w, cx| click(s, w, cx)))
        .on_key_down(cx.listener(move |s, e: &gpui_kit::KeyDownEvent, w, cx| {
            if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                cx.stop_propagation();
                action(s, w, cx);
            }
        }))
}

fn shots(
    id: impl Into<ElementId>,
    label: String,
    frames: Rc<Vec<GalleryImage>>,
    range: std::ops::Range<usize>,
    cx: &Context<RunCard>,
) -> AnyElement {
    if range.is_empty() {
        return div().into_any_element();
    }
    let index = range.start;
    let count = range.len();
    let origin = ScrollHandle::new();
    let bounds = origin.clone();
    let suffix = if label == "本次运行" {
        "截图"
    } else {
        ""
    };
    button(
        id,
        format!("{label}，{count} 张截图"),
        move |s, w, cx| {
            replay::show(s.target.clone(), frames.clone(), index, bounds.clone())(w, cx);
        },
        cx,
    )
    .test_support()
    .track_scroll(&origin)
    .gap(px(4.))
    .px(px(3.))
    .text_color(color(theme::TEXT_2))
    .child(Icon::new(Lucide::Image).size(px(14.)))
    .child(format!("{count} 张{suffix}"))
    .into_any_element()
}

impl RunCard {
    pub(super) fn update_operations(&mut self, report: &Report) {
        let next = Operations::collect(&self.target, report);
        let state = &self.disclosure;
        // A faster lane may append operations above the one being read.
        // Its newly appended rows are collapsed and exactly one row high.
        if state.filter.is_none() && state.scroll.offset().y < px(0.) {
            let mut top = state.scroll.top_item();
            let mut added = 0;
            for (old, new) in self.operations.lanes.iter().zip(&next.lanes) {
                if top <= old.rows.len() || old.project != new.project {
                    break;
                }
                top -= old.rows.len() + 1;
                if new.rows.len() >= old.rows.len()
                    && old.rows.iter().zip(&new.rows).all(|(a, b)| a.key == b.key)
                {
                    added += new.rows.len() - old.rows.len();
                }
            }
            if added > 0 {
                let mut offset = state.scroll.offset();
                offset.y -= px(32. * added as f32);
                state.scroll.set_offset(offset);
            }
        }
        self.operations = next;
    }

    pub(super) fn log_header(&self, busy: bool, cx: &Context<Self>) -> Option<gpui_kit::Div> {
        let log = &self.operations;
        let count = log.count();
        if count == 0 && log.frames.is_empty() {
            return None;
        }
        let label = format!("已操作 {count} 次");
        let toggle = button(
            "tl-actions",
            label.clone(),
            |s, _, cx| {
                s.disclosure.collapsed = !s.disclosure.collapsed;
                cx.notify()
            },
            cx,
        )
        .test_support()
        .text_color(color(theme::TEXT_2))
        .text_size(px(13.))
        .gap(px(7.))
        .child(Icon::new(Lucide::Wrench).size(px(14.)))
        .child(label)
        .when(busy, |b| {
            b.child(dolina_gpui::running_feedback::running_mark(13.))
        })
        .child(
            Icon::new(if self.disclosure.collapsed {
                Lucide::ChevronRight
            } else {
                Lucide::ChevronDown
            })
            .size(px(12.)),
        );
        Some(
            h_flex()
                .justify_between()
                .flex_wrap()
                .py(px(5.))
                .border_b_1()
                .border_color(color(theme::LINE_SOFT))
                .child(toggle)
                .child(shots(
                    "tl-shots",
                    "本次运行".into(),
                    log.frames.clone(),
                    0..log.frames.len(),
                    cx,
                )),
        )
    }
    pub(super) fn model(&self, name: &str) -> String {
        self.operations
            .lane(name)
            .map(|l| l.device.clone())
            .unwrap_or_default()
    }
    pub(super) fn lane_shots(&self, name: &str, cx: &Context<Self>) -> Option<AnyElement> {
        let lane = self.operations.lane(name)?;
        if lane.frames.is_empty() {
            return None;
        }
        let images = Rc::new(self.operations.frames[lane.frames.clone()].to_vec());
        Some(shots(
            format!("tl-lane-shots-{name}"),
            lane.os.clone(),
            images.clone(),
            0..images.len(),
            cx,
        ))
    }
    fn operation(&self, lane: &Lane, row: &Entry, cx: &Context<Self>) -> impl IntoElement + use<> {
        let key = row.key.clone();
        let expanded = self.disclosure.open.contains(&key);
        let title = format!("{} · 第 {} 步 · {}", lane.os, row.number, row.title);
        let tip = title.clone();
        let toggle = button(
            format!("tl-action-{key}"),
            title.clone(),
            move |s, _, cx| {
                if !s.disclosure.open.remove(&key) {
                    s.disclosure.open.insert(key.clone());
                }
                cx.notify()
            },
            cx,
        )
        .test_support()
        .min_w_0()
        .flex_1()
        .min_h(px(30.))
        .gap(px(if self.narrow { 5. } else { 9. }))
        .when(self.narrow, |el| el.px(px(2.)))
        .when_some(
            self.disclosure
                .focus
                .as_ref()
                .filter(|(k, _)| k == &row.key),
            |b, (_, f)| b.track_focus(f),
        )
        .tooltip(move |w, cx| gpui_kit::component::tooltip::Tooltip::new(tip.clone()).build(w, cx))
        .child(header_glyph(row.state.phase()))
        .child(
            detail(format!("第 {} 步", row.number))
                .flex_none()
                .when(!self.narrow, |b| b.min_w(px(48.))),
        )
        .child(
            detail(row.title.clone())
                .truncate()
                .text_size(px(13.))
                .text_color(color(if row.state == StepState::Failed {
                    theme::RED
                } else {
                    theme::TEXT_2
                })),
        )
        .child(
            Icon::new(if expanded {
                Lucide::ChevronDown
            } else {
                Lucide::ChevronRight
            })
            .size(px(11.))
            .text_color(color(theme::FAINT)),
        );
        let time = match row.state {
            StepState::Running => "执行中".into(),
            StepState::Pending
                if self
                    .report
                    .as_ref()
                    .is_some_and(|r| r.run.state == "cancelled") =>
            {
                "已取消".into()
            }
            _ => row
                .time
                .map(|ms| format!("{:.1}s", ms as f64 / 1000.))
                .unwrap_or_default(),
        };
        let row_view = h_flex()
            .w_full()
            .min_w_0()
            .h(px(32.))
            .gap(px(if self.narrow { 3. } else { 4. }))
            .pr(px(3.))
            .child(toggle)
            .child(
                h_flex()
                    .flex_none()
                    .w(px(if self.narrow { 55. } else { 65. }))
                    .justify_end()
                    .child(shots(
                        format!("tl-action-shot-{}", row.key),
                        title,
                        self.operations.frames.clone(),
                        row.frames.clone(),
                        cx,
                    )),
            )
            .child(
                detail(time)
                    .font_family(theme::mono(cx))
                    .flex_none()
                    .min_w(px(39.))
                    .text_right()
                    .when(row.state == StepState::Running, |b| {
                        b.text_color(color(theme::ACCENT_TEXT))
                    }),
            );
        v_flex()
            .min_w_0()
            .w_full()
            .flex_none()
            .child(row_view)
            .when(expanded, |b| {
                b.child(detail(row.detail.clone()).ml(px(31.)).mb(px(6.)))
            })
    }
    pub(super) fn preview(&self, name: &str, cx: &Context<Self>) -> Option<gpui_kit::Div> {
        let lane = self.operations.lane(name)?;
        if self.disclosure.collapsed || self.disclosure.full || lane.rows.is_empty() {
            return None;
        }
        let tail = lane.rows.len().saturating_sub(2);
        Some(
            v_flex().pb(px(7.)).children(
                lane.rows
                    .iter()
                    .enumerate()
                    .filter(|(i, row)| {
                        *i >= tail || matches!(row.state, StepState::Failed | StepState::Running)
                    })
                    .map(|(_, row)| self.operation(lane, row, cx)),
            ),
        )
    }
    pub(super) fn log_body(&self, w: &Window, cx: &Context<Self>) -> Option<gpui_kit::Div> {
        let log = &self.operations;
        let count = log.count();
        let state = &self.disclosure;
        if state.collapsed || count == 0 {
            return None;
        }
        let mut body = v_flex().min_w_0().pb(px(4.));
        if state.full {
            let mut filters = h_flex().flex_wrap().gap(px(3.)).pt(px(9.)).pb(px(6.));
            for (index, lane) in std::iter::once(None)
                .chain(log.lanes.iter().map(Some))
                .enumerate()
            {
                let project = lane.map(|l| l.project.clone());
                let active = state.filter == project;
                let text = lane
                    .map(|l| format!("{} {}", l.os, l.rows.len()))
                    .unwrap_or_else(|| format!("全部 {count}"));
                filters = filters.child(
                    button(
                        ("tl-filter", index),
                        text.clone(),
                        move |s, _, cx| {
                            s.disclosure.filter = project.clone();
                            s.disclosure.scroll.set_offset(Default::default());
                            cx.notify();
                        },
                        cx,
                    )
                    .test_support()
                    .child(text)
                    .when(active, |b| {
                        b.bg(color(theme::RAISED_2)).text_color(color(theme::TEXT))
                    }),
                );
            }
            let keys = state.scroll.clone();
            let mut list = v_flex()
                .id("tl-actions-list")
                .test_support()
                .tab_index(0)
                .aria_label("本次运行的全部操作")
                .max_h(px(276.).min(w.viewport_size().height * 0.4))
                .pl(px(4.))
                .pr(px(8.))
                .overflow_y_scroll()
                .track_scroll(&state.scroll)
                .on_key_down(move |e: &gpui_kit::KeyDownEvent, w, cx| {
                    let max = keys.max_offset().y;
                    let y = keys.offset().y;
                    let page = (keys.bounds().size.height - px(32.)).max(px(32.));
                    let next = match e.keystroke.key.as_str() {
                        "up" => y + px(32.),
                        "down" => y - px(32.),
                        "pageup" => y + page,
                        "pagedown" => y - page,
                        "home" => px(0.),
                        "end" => -max,
                        _ => return,
                    };
                    if max > px(0.) {
                        keys.set_offset(point(px(0.), next.clamp(-max, px(0.))));
                        cx.stop_propagation();
                        w.refresh();
                    }
                });
            let top = state.scroll.top_item();
            let mut sticky = None;
            let mut start = 0;
            for lane in log
                .lanes
                .iter()
                .filter(|l| state.filter.as_ref().is_none_or(|p| p == &l.project))
            {
                let heading = || {
                    h_flex()
                        .h(px(34.))
                        .flex_none()
                        .gap(px(10.))
                        .px(px(3.))
                        .bg(color(theme::LANE))
                        .child(
                            detail(lane.os.clone())
                                .text_size(px(13.))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(color(theme::TEXT)),
                        )
                        .child(detail(lane.device.clone()).flex_1().truncate())
                        .child(detail(format!("{} 步", lane.rows.len())))
                };
                if (start..=start + lane.rows.len()).contains(&top)
                    && state.scroll.offset().y < px(0.)
                {
                    sticky = Some(heading().absolute().top_0().left(px(4.)).right(px(8.)));
                }
                start += lane.rows.len() + 1;
                list = list
                    .child(heading())
                    .children(lane.rows.iter().map(|r| self.operation(lane, r, cx)));
            }
            // MessageScroller claims wheel input before ordinary on_scroll
            // callbacks run. Join its gesture routing only while we overflow.
            let viewport =
                gpui_kit::base::ScrollBounce::new("tl-actions-scroll", &state.scroll, list)
                    .enabled(false);
            body = body.child(filters).child(
                div().relative().child(viewport).children(sticky).child(
                    Scrollbar::vertical(&state.scroll)
                        .mode(ScrollbarMode::Always)
                        .styles(|styles| {
                            styles
                                .track(|s| s.width(px(8.)).bg(gpui_kit::transparent_black()))
                                .thumb(|s| {
                                    s.width(px(6.))
                                        .inset(px(1.))
                                        .radius(px(6.))
                                        .bg(color(theme::FAINT))
                                })
                        }),
                ),
            );
        }
        let label = if state.full {
            "收起完整记录".into()
        } else {
            format!("查看全部 {count} 次操作")
        };
        Some(
            body.child(
                h_flex().justify_center().py(px(2.)).child(
                    button(
                        "tl-actions-more",
                        label.clone(),
                        |s, _, cx| {
                            s.disclosure.full = !s.disclosure.full;
                            cx.notify()
                        },
                        cx,
                    )
                    .test_support()
                    .child(label)
                    .child(
                        Icon::new(if state.full {
                            Lucide::ArrowUp
                        } else {
                            Lucide::ChevronDown
                        })
                        .size(px(12.)),
                    ),
                ),
            ),
        )
    }
}

impl RunCard {
    pub(super) fn lights(
        &self,
        project: &str,
        steps: &LaneSteps,
        cx: &Context<Self>,
    ) -> Option<gpui_kit::Div> {
        if !steps.total_known || steps.cells.is_empty() {
            return None;
        }
        let lane = self.operations.lane(project)?;
        let mut strip = h_flex()
            .w_full()
            .gap(px(if self.narrow { 2. } else { 4. }))
            .h(px(20.));
        let indices: HashMap<_, _> = lane
            .rows
            .iter()
            .enumerate()
            .map(|(i, r)| (&r.key, (i, r)))
            .collect();
        for (i, &state) in steps.cells.iter().enumerate() {
            let cursor = steps.check_activity == Some(CheckActivity::Cursor(i));
            let (name, key) = &steps.links[i];
            let link = key.as_ref().and_then(|key| indices.get(key).copied());
            let mut tip = if steps.checks {
                format!("{} · 核对项 {}", lane.os, i + 1)
            } else {
                format!("{} · 第 {} 步", lane.os, i + 1)
            };
            if !name.is_empty() {
                tip.push_str(&format!(" · {name}"))
            }
            tip.push_str(" · ");
            tip.push_str(if cursor {
                "用例执行中，此项待核对"
            } else if state == StepState::Pending {
                "未开始"
            } else {
                status(state.phase()).0
            });
            let mut cell = h_flex()
                .id(format!("tl-light-{project}-{i}"))
                .test_support()
                .flex_1()
                .min_w_0()
                .h(px(20.))
                .aria_label(tip.clone())
                .tooltip(move |w, cx| {
                    gpui_kit::component::tooltip::Tooltip::new(tip.clone()).build(w, cx)
                });
            if let Some((index, r)) = link {
                let key = r.key.clone();
                let project = project.to_owned();
                let locate = move |s: &mut RunCard, w: &mut Window, cx: &mut Context<RunCard>| {
                    let d = &mut s.disclosure;
                    d.collapsed = false;
                    d.full = true;
                    d.filter = Some(project.clone());
                    d.open.insert(key.clone());
                    let focus = cx.focus_handle();
                    w.focus(&focus, cx);
                    d.focus = Some((key.clone(), focus));
                    d.scroll.scroll_to_item(index + 1);
                    let scroll = d.scroll.clone();
                    w.on_next_frame(move |w, _| {
                        if let Some(b) = scroll.bounds_for_item(index + 1) {
                            let y = scroll.bounds().center().y - b.center().y;
                            scroll
                                .set_offset(point(px(0.), y.clamp(-scroll.max_offset().y, px(0.))));
                            w.refresh();
                        }
                    });
                    cx.notify();
                };
                let click = locate.clone();
                cell = cell
                    .role(Role::Button)
                    .tab_index(0)
                    .cursor_pointer()
                    .focus_visible(|b| b.border_1().border_color(color(theme::ACCENT_TEXT)))
                    .on_click(cx.listener(move |s, _, w, cx| click(s, w, cx)))
                    .on_key_down(cx.listener(move |s, e: &gpui_kit::KeyDownEvent, w, cx| {
                        if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                            cx.stop_propagation();
                            locate(s, w, cx)
                        }
                    }));
            }
            let ink = if cursor { StepState::Running } else { state };
            let bar = div()
                .w_full()
                .h(px(7.))
                .rounded(px(2.))
                .bg(step_ink(ink))
                .when(!theme::is_dark() && ink == StepState::Pending, |b| {
                    b.border_1().border_color(alpha(0u32, 0.065))
                });
            strip = strip.child(
                cell.child(if ink == StepState::Running && !cx.reduce_motion() {
                    bar.with_animation(
                        format!("tl-blink-{project}-{i}"),
                        Animation::new(Duration::from_secs(1)).repeat(),
                        |el, t| {
                            let cycle = 1. - (2. * t - 1.).abs();
                            el.opacity(1. - 0.6 * theme::ease(cycle, [0.42, 0., 0.58, 1.]))
                        },
                    )
                    .into_any_element()
                } else {
                    bar.into_any_element()
                }),
            );
        }
        // During recovery or out-of-order checks, show activity without
        // recoloring a result or assigning the work to an arbitrary check.
        if steps.check_activity == Some(CheckActivity::Sweep) {
            strip = strip.relative().child(
                gpui_kit::canvas(
                    |_, _, _| {},
                    |bounds, _, w, cx| {
                        if !w.content_mask().bounds.intersects(&bounds) {
                            return;
                        }
                        let progress = if cx.reduce_motion() {
                            0.5
                        } else {
                            static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
                            w.request_animation_frame();
                            let t = START.get_or_init(Instant::now).elapsed().as_secs_f32();
                            0.5 - 0.5 * (t * std::f32::consts::PI / 1.6).cos()
                        };
                        let width = (bounds.size.width * 0.2).min(px(80.));
                        let x = bounds.left() + (bounds.size.width - width) * progress;
                        let mark = gpui_kit::Bounds::new(
                            point(x, bounds.top()),
                            gpui_kit::size(width, bounds.size.height),
                        );
                        w.paint_quad(
                            gpui_kit::fill(mark, color(theme::ACCENT)).corner_radii(px(1.5)),
                        );
                    },
                )
                .absolute()
                .left_0()
                .top(px(11.))
                .w_full()
                .h(px(3.)),
            );
        }
        Some(strip)
    }
}
