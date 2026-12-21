use super::*;
use dolina_gpui::plugin_progress::{Progress, Segment, SegmentedProgress};
use dolina_gpui::surface::{CallState, CardDisplay, ToolCall};
use gpui_kit::base::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use std::collections::BTreeMap;

/// Only fold progress into a successful receipt for this exact run. The host
/// restricts previous calls to the same project, service and conversation turn.
pub(super) fn card_policy<'a>(
    provider: &Provider,
    call: ToolCall<'a>,
    previous: &mut dyn Iterator<Item = ToolCall<'a>>,
) -> CardDisplay {
    let decl = declaration::mapping(&provider.declaration);
    let declared = |field: &str, method: &str| decl[field].as_str() == Some(method);
    let starts = |method: &str| declared("start", method) || declared("retry", method);
    if call.state == CallState::Done {
        if declared("inspect", call.method) || declared("explore", call.method) {
            return CardDisplay::Append;
        }
        if starts(call.method) {
            return CardDisplay::Replace;
        }
    }
    if !declared("status", call.method) || call.state == CallState::Failed {
        return CardDisplay::Default;
    }
    let Some(run) = call.args["runId"].as_str() else {
        return CardDisplay::Default;
    };
    if call.state == CallState::Done && !valid_status(call.output, run) {
        return CardDisplay::Default;
    }
    for prior in previous {
        if prior.state == CallState::Done
            && starts(prior.method)
            && receipt(prior.output, "runId").as_deref() == Some(run)
        {
            return CardDisplay::Covered;
        }
    }
    CardDisplay::Default
}

/// Read only the status header. The returned events can be large. A transport
/// error or a malformed tool response must stay visible in the conversation.
fn valid_status(output: &str, run: &str) -> bool {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Status {
        run_id: Option<String>,
        state: Option<String>,
        #[serde(default)]
        is_error: bool,
    }
    #[derive(Deserialize)]
    struct Text {
        text: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Reply {
        structured_content: Option<Status>,
        content: Option<Vec<Text>>,
    }
    let valid = |status: Status| {
        !status.is_error
            && status.run_id.as_deref().is_none_or(|id| id == run)
            && status.state.is_some_and(|s| !s.trim().is_empty())
    };
    let Ok(status) = serde_json::from_str::<Status>(output) else {
        return false;
    };
    if status.is_error || status.state.is_some() {
        return valid(status);
    }
    let Ok(reply) = serde_json::from_str::<Reply>(output) else {
        return false;
    };
    if let Some(data) = reply.structured_content {
        return valid(data);
    }
    reply
        .content
        .into_iter()
        .flatten()
        .filter_map(|part| part.text)
        .any(|text| serde_json::from_str::<Status>(&text).is_ok_and(valid))
}

pub(super) fn payload(output: &str) -> Option<Value> {
    let payload: Value = serde_json::from_str(output.trim()).ok()?;
    if payload["isError"] == true {
        return None;
    }
    if let Some(data) = payload
        .get("structuredContent")
        .filter(|data| data.is_object())
    {
        return Some(data.clone());
    }
    let inner = payload["content"]
        .as_array()
        .and_then(|items| items.iter().find(|i| i["type"] == "text"))
        .and_then(|item| serde_json::from_str::<Value>(item["text"].as_str()?).ok());
    Some(inner.unwrap_or(payload))
}
pub(crate) fn receipt(output: &str, key: &str) -> Option<String> {
    let payload = payload(output)?;
    let id = payload[key].as_str()?;
    uuid::Uuid::parse_str(id).ok().map(|id| id.to_string())
}
/// Keys include the installation and the source project so a plugin upgrade
/// or another project's matching receipt never reuses a stale entity.
pub(super) fn card_key(target: &Target, kind: &str, id: &str) -> String {
    format!(
        "tl-{kind}:{}:{}:{}:{}:{id}",
        target.plugin,
        target.source.server,
        target.snapshot.display(),
        target.project.display()
    )
}

pub(crate) fn conversation_card(
    target: Target,
    key: String,
    method: &str,
    output: &str,
    w: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    let declared = &target.source;
    if declared.inspect.as_deref() == Some(method) {
        return project_card::render_card(key, target, output, w, cx);
    }
    if declared.explore.as_deref() == Some(method) {
        return Some(explore_card::render_card(
            target,
            receipt(output, "sessionId")?,
            w,
            cx,
        ));
    }
    if ![declared.start.as_deref(), declared.retry.as_deref()].contains(&Some(method)) {
        return None;
    }
    let id = receipt(output, "runId")?;
    let key = card_key(&target, method, &id);
    Some(
        w.use_keyed_state(key, cx, |w, cx| {
            let mut card = RunCard {
                target,
                online: false,
                id,
                receipt_state: payload(output).and_then(|p| p["state"].as_str().map(str::to_owned)),
                report: None,
                pending: false,
                confirm_cancel: false,
                compact: false,
                error: None,
                request: 0,
            };
            card.refresh(w, cx);
            card
        })
        .into_any_element(),
    )
}
struct RunCard {
    target: Target,
    online: bool,
    id: String,
    receipt_state: Option<String>,
    report: Option<Report>,
    pending: bool,
    confirm_cancel: bool,
    compact: bool,
    error: Option<String>,
    request: u64,
}
impl RunCard {
    fn refresh(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.request += 1;
        let generation = self.request;
        let target = self.target.clone();
        let id = self.id.clone();
        cx.spawn_in(w, async move |card, cx| {
            let result = cx
                .background_spawn(async move {
                    if !target.active() {
                        return Err("插件已停用或服务不可用".into());
                    }
                    let Loaded::Report(report) = target.live(&id)? else {
                        return Err("服务返回了错误的报告类型".into());
                    };
                    Ok::<_, String>(*report)
                })
                .await;
            let active = card
                .update_in(cx, |s, w, cx| {
                    if s.request != generation {
                        return false;
                    }
                    match result {
                        Ok(report) => {
                            // A shared progress feed may still return the pre-cancel frame.
                            // Acknowledged cancellation can only advance to a terminal result.
                            if s.confirm_cancel
                                && matches!(
                                    report.run.state.as_str(),
                                    "queued" | "building" | "running"
                                )
                            {
                                return true;
                            }
                            if s.confirm_cancel && report.run.ended_at.is_some() {
                                s.confirm_cancel = false;
                                if report.run.state == "cancelled" {
                                    w.push_notification("已取消", cx);
                                }
                            }
                            s.online = true;
                            s.report = Some(report);
                            s.error = None;
                        }
                        Err(err) => {
                            s.error = Some(err);
                            s.online = false;
                        }
                    }
                    cx.notify();
                    s.error.is_none()
                        && s.report.as_ref().is_some_and(|r| {
                            matches!(
                                r.run.state.as_str(),
                                "running" | "cancelling" | "queued" | "building"
                            )
                        })
                })
                .unwrap_or(false);
            if active {
                cx.background_executor().timer(Duration::from_secs(2)).await;
                let _ = card.update_in(cx, |s, w, cx| {
                    if s.request == generation {
                        s.refresh(w, cx)
                    }
                });
            }
        })
        .detach();
    }
    fn open_run(&self, id: String, w: &mut Window, cx: &mut App) {
        self.target.open(Some(id), w, cx);
    }
    fn change(&mut self, retry: bool, w: &mut Window, cx: &mut Context<Self>) {
        if self.pending || self.confirm_cancel || !self.online {
            return;
        }
        let t = self.target.clone();
        let id = self.id.clone();
        self.pending = true;
        self.request += 1;
        cx.spawn_in(w, async move |card, cx| {
            let result = cx
                .background_spawn(async move {
                    let tool = (if retry {
                        &t.source.retry
                    } else {
                        &t.source.cancel
                    })
                    .as_deref()
                    .ok_or("插件没有提供该操作")?;
                    let args = if retry {
                        json!({"runId":id,"requestId":uuid::Uuid::new_v4().to_string()})
                    } else {
                        json!({"runId":id})
                    };
                    let response = t.call(tool, args)?;
                    if retry {
                        let new = receipt(&response.to_string(), "runId")
                            .ok_or("服务没有返回新运行的编号")?;
                        Ok(Some(new))
                    } else {
                        Ok::<_, String>(None)
                    }
                })
                .await;
            let _ = card.update_in(cx, |s, w, cx| {
                s.pending = false;
                match result {
                    Ok(new) => {
                        if let Some(id) = new {
                            s.open_run(id, w, cx);
                        } else if let Some(report) = &mut s.report {
                            s.confirm_cancel = true;
                            report.run.state = "cancelling".into();
                        }
                        s.refresh(w, cx);
                    }
                    Err(e) => {
                        s.error = Some(e);
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}
pub(super) fn small_button(id: &'static str) -> Button {
    Button::new(id)
        .h(px(26.))
        .px(px(10.))
        .rounded(px(7.))
        .text_size(px(12.))
}

fn badge(rule: &str, cx: &App) -> gpui_kit::Div {
    detail(rule.to_string())
        .h(px(19.))
        .line_height(px(19.))
        .px(px(6.))
        .max_w(relative(0.32))
        .truncate()
        .rounded(px(5.))
        .text_size(px(11.))
        .font_family(theme::mono(cx))
        .font_weight(FontWeight::MEDIUM)
        .bg(theme::alpha(0x8fa3bf_u32, 0.13))
        .text_color(color(theme::SLATE))
}

fn queue_ring(size: f32) -> gpui_kit::Div {
    div()
        .flex_none()
        .size(px(size))
        .rounded_full()
        .border_1()
        .border_dashed()
        .border_color(color(theme::FAINT))
}

/// The small card status glyph differs from the 22px icon in a dashboard row.
fn header_glyph(state: &str) -> AnyElement {
    let (_, tone, icon) = status(state);
    if state == "queued" {
        return queue_ring(16.).into_any_element();
    }
    if matches!(state, "building" | "running" | "cancelling") {
        let cancelling = state == "cancelling";
        return gpui_kit::canvas(
            |_, _, _| {},
            move |bounds, _, w, cx| {
                if !w.content_mask().bounds.intersects(&bounds) {
                    return;
                }
                let mut angle = -std::f32::consts::FRAC_PI_2;
                if !cx.reduce_motion() {
                    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
                    w.request_animation_frame();
                    angle += (START.get_or_init(Instant::now).elapsed().as_secs_f32() / 0.9)
                        .fract()
                        * std::f32::consts::TAU;
                }
                let ink = color(if cancelling {
                    theme::MUTED
                } else {
                    theme::ACCENT
                });
                for (offset, steps, color) in
                    [(-5, 10, ink), (5, 30, theme::alpha(theme::ACCENT, 0.22))]
                {
                    let mut path = gpui_kit::PathBuilder::stroke(px(2.));
                    for i in 0..=steps {
                        let a = angle + std::f32::consts::TAU * (offset + i) as f32 / 40.;
                        let p = point(
                            bounds.center().x + px(a.cos() * 5.),
                            bounds.center().y + px(a.sin() * 5.),
                        );
                        if i == 0 {
                            path.move_to(p);
                        } else {
                            path.line_to(p);
                        }
                    }
                    if let Ok(path) = path.build() {
                        w.paint_path(path, color);
                    }
                }
            },
        )
        .size(px(16.))
        .flex_none()
        .into_any_element();
    }
    let (background, ink) = match state {
        "failed" => (theme::alpha(0xea6b63_u32, 0.16), tone),
        "passed" => (theme::alpha(0x57c78b_u32, 0.14), tone),
        "error" => (theme::alpha(0xf08a4b_u32, 0.15), theme::ORANGE),
        _ => (color(theme::RAISED_2), tone),
    };
    h_flex()
        .flex_none()
        .size(px(16.))
        .rounded_full()
        .justify_center()
        .bg(background)
        .child(Icon::new(icon).size(px(9.)).text_color(color(ink)))
        .into_any_element()
}

impl RunCard {
    fn failure(&self, report: &Report, case: &Case, cx: &mut Context<Self>) -> AnyElement {
        let attempt = case.attempts.last();
        let step = attempt.and_then(Attempt::initial_step);
        let check = attempt.and_then(|a| a.checks.iter().find(|v| v["expected"] != v["actual"]));
        let mut location = dashboard::platform_label(&report.platforms, &case.project).to_string();
        if let (Some(a), Some(i)) = (attempt, step) {
            location.push_str(&format!(" · 第 {} 步", a.displayed_step_number(i)));
        }
        let mono = theme::mono(cx);
        let mut content = v_flex().min_w_0().flex_1().gap(px(4.)).child(
            h_flex()
                .gap(px(10.))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .truncate()
                        .text_size(px(12.5))
                        .child(case.title.clone()),
                )
                .child(
                    detail(location)
                        .flex_none()
                        .text_size(px(11.5))
                        .text_color(color(theme::FAINT)),
                ),
        );
        if let Some(v) = check {
            let label = v["label"].as_str().unwrap_or("断言");
            content = content.child(
                h_flex()
                    .flex_wrap()
                    .gap(px(5.))
                    .font_family(mono.clone())
                    .child(
                        detail(format!("{label}  期望 {} · 实际", value(&v["expected"])))
                            .text_size(px(11.5)),
                    )
                    .child(
                        detail(value(&v["actual"]))
                            .text_size(px(11.5))
                            .text_color(color(theme::RED))
                            .font_weight(FontWeight::MEDIUM),
                    ),
            );
        } else if let Some(a) = attempt
            && let Some(title) = step
                .and_then(|i| a.steps.get(i))
                .map(Step::label)
                .or(a.error.as_deref())
        {
            content = content.child(
                detail(plain_error(title))
                    .truncate()
                    .text_size(px(11.5))
                    .font_family(mono.clone()),
            );
        }
        let row = h_flex()
            .id("tl-card-failure")
            .role(Role::Button)
            .tab_index(0)
            .items_start()
            .gap(px(10.))
            .py(px(9.))
            .px(px(11.))
            .rounded(px(9.))
            .border_1()
            .border_color(theme::alpha(theme::RED, 0.22))
            .bg(theme::alpha(theme::RED, 0.06))
            .cursor_pointer()
            .hover(|el| el.bg(theme::alpha(theme::RED, 0.1)))
            .focus_visible(|el| el.border_color(color(theme::ACCENT_TEXT)))
            .when_some(check.and_then(|v| v["rule"].as_str()), |el, rule| {
                el.child(badge(rule, cx))
            })
            .child(content)
            .on_click(cx.listener(|s, _, w, cx| s.open_run(s.id.clone(), w, cx)))
            .on_key_down(cx.listener(|s, e: &gpui_kit::KeyDownEvent, w, cx| {
                if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                    cx.stop_propagation();
                    s.open_run(s.id.clone(), w, cx);
                }
            }));
        if cx.reduce_motion() {
            return row.into_any_element();
        }
        row.with_animation(
            format!("tl-failure-{}", self.id),
            Animation::new(Duration::from_millis(250)),
            |el, t| {
                let f = theme::ease(t, [0.2, 0.8, 0.2, 1.]);
                el.relative().top(px(5. * (1. - f))).opacity(f)
            },
        )
        .into_any_element()
    }
}
impl Render for RunCard {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let compact = self.compact;
        let r = self.report.as_ref();
        let state = r.map_or("", |r| r.run.state.as_str());
        let state = if (self.pending || self.confirm_cancel)
            && matches!(state, "running" | "building" | "queued")
        {
            "cancelling"
        } else {
            state
        };
        let busy = matches!(state, "running" | "building" | "queued");
        let mut head = h_flex()
            .min_w_0()
            .gap(px(8.))
            .px(px(14.))
            .min_h(px(38.))
            .border_b_1()
            .border_color(color(theme::LINE_SOFT))
            .child(
                Icon::new(self.target.icon)
                    .size(px(13.))
                    .text_color(color(theme::ACCENT_TEXT)),
            )
            .child(
                detail(self.target.name.clone())
                    .flex_none()
                    .text_color(color(theme::FAINT)),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .text_size(px(13.))
                    .font_weight(FontWeight::MEDIUM)
                    .child(format!(
                        "运行 {} · {}",
                        &self.id[..8],
                        r.map(|r| r.run.title.as_str())
                            .filter(|t| !t.is_empty())
                            .unwrap_or("运行报告")
                    )),
            );
        let mut body = v_flex()
            .px(px(14.))
            .pt(px(12.))
            .pb(px(6.))
            .gap(px(8.))
            .min_w_0();
        if let Some(r) = r {
            let total = r.planned.max(r.summary.total);
            let done = r
                .cases
                .iter()
                .filter(|case| {
                    matches!(case.result.as_deref(), Some("passed" | "failed" | "flaky"))
                })
                .count();
            let elapsed = dashboard::elapsed(
                (r.run.ended_at.unwrap_or_else(chrono::Utc::now) - r.run.started_at)
                    .num_milliseconds(),
            );
            let display = r
                .run
                .outcome
                .as_deref()
                .filter(|s| {
                    matches!(
                        *s,
                        "blocked" | "not_run" | "assertion_failed" | "case_error"
                    )
                })
                .unwrap_or(state);
            let label = match display {
                "failed" if r.summary.failed > 0 => format!("{} 项失败", r.summary.failed),
                "failed" => "出错".into(),
                "running" if total > 0 => format!("运行中 · {done}/{total}"),
                "passed" => "全部通过".into(),
                _ => status(display).0.into(),
            };
            let tone = if matches!(state, "failed" | "passed" | "error") {
                status(display).1
            } else {
                theme::MUTED
            };
            head = head.child(
                h_flex()
                    .flex_none()
                    .gap(px(6.))
                    .child(header_glyph(display))
                    .child(detail(label).text_color(color(tone)))
                    .child(
                        detail(elapsed.clone())
                            .text_color(color(theme::FAINT))
                            .text_size(px(11.5))
                            .font_family(theme::mono(cx)),
                    ),
            );
            let mut groups = BTreeMap::<&str, Vec<&Case>>::new();
            for name in &r.run.projects {
                groups.entry(name).or_default();
            }
            for case in &r.cases {
                groups.entry(&case.project).or_default().push(case);
            }
            match state {
                "queued" => {
                    let label = r
                        .queue_position
                        .map(|n| format!("排队第 {n} 位"))
                        .unwrap_or_else(|| "排队中".into());
                    body =
                        body.child(
                            h_flex()
                                .items_start()
                                .gap(px(12.))
                                .child(queue_ring(22.).mt(px(1.)))
                                .child(
                                    v_flex()
                                        .min_w_0()
                                        .flex_1()
                                        .child(
                                            detail(label)
                                                .text_size(px(13.))
                                                .text_color(color(theme::TEXT))
                                                .font_weight(FontWeight::MEDIUM),
                                        )
                                        .child(
                                            detail(r.phase_title.clone().unwrap_or_else(|| {
                                                "等待可用设备或运行名额".into()
                                            }))
                                            .text_size(px(12.5))
                                            .line_height(px(19.375)),
                                        ),
                                ),
                        );
                }
                "building" => {
                    body = body.child(build_rows(r, compact, cx));
                }
                _ => {}
            }
            let names = &r.run.projects;
            let mut groups: Vec<_> = groups.into_iter().collect();
            groups.sort_by_key(|(name, _)| {
                names.iter().position(|n| n == name).unwrap_or(usize::MAX)
            });
            for (row, (name, cases)) in groups
                .into_iter()
                .filter(|_| !matches!(state, "queued" | "building" | "error"))
                .enumerate()
            {
                let planned = r
                    .planned_by_project
                    .get(name)
                    .copied()
                    .unwrap_or_default()
                    .max(cases.len());

                let passed = cases
                    .iter()
                    .filter(|c| matches!(c.result.as_deref(), Some("passed" | "flaky")))
                    .count();
                let failed = cases
                    .iter()
                    .filter(|case| case.result.as_deref() == Some("failed"))
                    .count();
                let lane = h_flex().min_w_0().flex_1();
                let lane = if planned == 0 {
                    lane.child(detail("未开始").text_color(color(theme::FAINT)))
                } else {
                    let segments = (0..planned.min(32))
                        .map(|index| {
                            let phase = cases.get(index).and_then(|case| case.result.as_deref());
                            let pulsing =
                                phase.is_none() && index < cases.len() && state == "running";
                            let tone = match phase {
                                Some("passed" | "flaky") => theme::GREEN,
                                Some("failed") => theme::RED,
                                _ if pulsing => theme::ACCENT,
                                _ if state == "running" && phase.is_none() => theme::RAISED_2,
                                _ => theme::TRACK,
                            };
                            Segment {
                                color: color(tone),
                                pulsing,
                            }
                        })
                        .collect();
                    lane.child(SegmentedProgress {
                        id: format!("tl-card-lane-{}-{name}", self.id),
                        segments,
                    })
                };
                let count = if failed > 0 {
                    format!("{failed} 失败")
                } else {
                    passed.to_string()
                };
                let device = cases
                    .iter()
                    .find_map(|case| case.device_label.as_ref())
                    .filter(|_| !compact);
                body = body.child(
                    h_flex()
                        .min_w_0()
                        .when(row == 0, |line| line.mt(px(2.)))
                        .gap(px(if compact { 10. } else { 14. }))
                        .child(
                            h_flex()
                                .gap(px(6.))
                                .w(px(if compact { 90. } else { 170. }))
                                .min_w_0()
                                .child(
                                    detail(dashboard::platform_label(&r.platforms, name))
                                        .max_w_full()
                                        .truncate()
                                        .text_size(px(12.5))
                                        .text_color(color(theme::TEXT_2)),
                                )
                                .when_some(device, |label, device| {
                                    label.child(
                                        detail(device.clone())
                                            .flex_1()
                                            .truncate()
                                            .text_size(px(11.5))
                                            .text_color(color(theme::FAINT)),
                                    )
                                }),
                        )
                        .child(lane)
                        .child(
                            h_flex()
                                .flex_none()
                                .justify_end()
                                .font_family(theme::mono(cx))
                                .w(px(if compact { 56. } else { 64. }))
                                .child(detail(count).font_weight(FontWeight::MEDIUM).text_color(
                                    color(if failed > 0 {
                                        theme::RED
                                    } else {
                                        theme::TEXT_2
                                    }),
                                ))
                                .child(detail(format!("/{planned}"))),
                        ),
                );
            }
            if state == "failed"
                && let Some(case) = r
                    .cases
                    .iter()
                    .find(|c| c.result.as_deref() == Some("failed"))
            {
                body = body.child(self.failure(r, case, cx));
            } else if state == "running"
                && let Some(case) = r.cases.iter().find(|c| c.result.is_none())
            {
                let mut title = format!(
                    "{} · {}",
                    dashboard::platform_label(&r.platforms, &case.project),
                    case.title
                );
                if let Some(step) = case.attempts.last().and_then(|a| a.steps.last()) {
                    title.push_str(&format!(" · {}", step.label()));
                }
                let rule = case
                    .attempts
                    .last()
                    .and_then(|a| a.steps.last())
                    .and_then(|step| {
                        step.evidence.iter().find_map(|item| {
                            (item.kind == "check")
                                .then(|| item.data["rule"].as_str())
                                .flatten()
                        })
                    });
                body = body.child(
                    h_flex()
                        .mt(px(2.))
                        .min_w_0()
                        .gap(px(8.))
                        .child(dolina_gpui::running_feedback::running_mark(12.))
                        .when_some(rule, |row, rule| row.child(badge(rule, cx)))
                        .child(div().flex_1().min_w_0().text_size(px(12.5)).child(
                            dolina_gpui::running_feedback::running_label("tl-card-current", title),
                        )),
                );
            }
            let summary = match display {
                "blocked" if r.cases.is_empty() => Some("环境阻塞，未执行用例。".into()),
                "not_run" => Some("未执行".into()),
                "passed" => Some(format!("{total} 项全部通过 · 用时 {elapsed}")),
                "error" if r.cases.is_empty() => {
                    Some(if let Some((platform, _)) = build_phase(r) {
                        format!(
                            "{} 构建失败，没有运行任何用例。",
                            dashboard::platform_label(&r.platforms, platform)
                        )
                    } else {
                        "运行出错，没有运行任何用例。".to_string()
                    })
                }
                "cancelled" if total > 0 => Some(format!("完成 {done}/{total} 后取消")),
                "interrupted" => Some(format!("运行已中断，保留已完成的 {done} 项结果。")),
                "cancelling" => Some("正在停止测试，等待运行器退出后释放设备…".into()),
                _ => None,
            };
            body = body.when_some(summary, |el, text| {
                el.child(
                    h_flex()
                        .gap(px(8.))
                        .when(state == "interrupted", |el| {
                            el.child(
                                Icon::new(Lucide::TriangleAlert)
                                    .size(px(13.))
                                    .text_color(color(theme::MUTED)),
                            )
                        })
                        .when(state == "cancelling" && !cx.reduce_motion(), |el| {
                            use gpui_kit::component::{Sizable as _, spinner::Spinner};
                            el.child(Spinner::new().with_size(px(12.)))
                        })
                        .when(state != "error", |row| row.mt(px(2.)))
                        .child(
                            detail(text)
                                .text_size(px(12.5))
                                .when(state == "error", |line| {
                                    line.text_size(px(13.)).text_color(color(theme::TEXT_2))
                                }),
                        ),
                )
            });
            if let Some(e) = r.errors.first() {
                body = body.child(
                    detail(
                        plain_error(e)
                            .lines()
                            .take(3)
                            .collect::<Vec<_>>()
                            .join("\n"),
                    )
                    .py(px(8.))
                    .px(px(12.))
                    .rounded(px(8.))
                    .border_1()
                    .border_color(color(theme::LINE_SOFT))
                    .bg(color(theme::FIELD))
                    .line_height(px(18.4))
                    .font_family(theme::mono(cx))
                    .text_size(px(11.5))
                    .text_color(color(theme::TEXT_2)),
                );
            }
        } else if self.error.is_none() {
            body = body.child(detail("正在读取运行状态…"));
        }
        if let Some(e) = &self.error {
            if !self.online {
                head = head.child(detail("服务不可用 · 显示已保存的结果"));
                if r.is_none() {
                    let saved = self
                        .receipt_state
                        .as_deref()
                        .map(|state| status(state).0)
                        .unwrap_or("已受理");
                    body = body.child(detail(format!(
                        "工具回执：运行 {} · 提交时状态为{saved}",
                        &self.id[..8]
                    )));
                }
            }
            body = body.child(detail(e.clone()));
        }
        let mut foot = h_flex()
            .flex_wrap()
            .gap(px(8.))
            .px(px(14.))
            .pt(px(10.))
            .pb(px(12.));
        if self.online {
            let target = &self.target;
            let open = small_button("tl-card-open")
                .icon(Icon::new(Lucide::ExternalLink).size(px(13.)))
                .label("打开报告");
            if !matches!(state, "queued" | "building" | "cancelling") {
                foot = foot.child(
                    if state == "failed" {
                        open.primary()
                    } else {
                        open.outline()
                    }
                    .on_click(cx.listener(|s, _, w, cx| s.open_run(s.id.clone(), w, cx))),
                );
            }
            if state == "cancelling" {
                foot = foot.child(
                    small_button("tl-card-cancelling")
                        .outline()
                        .disabled(true)
                        .label("正在取消…"),
                );
            }
            let retry = matches!(state, "failed" | "interrupted" | "cancelled" | "error");
            if busy && target.source.cancel.is_some() || retry && target.source.retry.is_some() {
                foot = foot.child(
                    small_button("tl-card-change")
                        .outline()
                        .when(retry, |b| {
                            b.icon(Icon::new(Lucide::RefreshCw).size(px(13.)))
                        })
                        .disabled(self.pending)
                        .label(if state == "queued" {
                            "取消排队"
                        } else if state == "building" {
                            "取消"
                        } else if busy {
                            "取消运行"
                        } else if state == "failed" && r.is_some_and(|r| r.summary.failed > 0) {
                            "重跑失败"
                        } else {
                            "重新运行"
                        })
                        .on_click(cx.listener(move |s, _, w, cx| s.change(retry, w, cx))),
                );
            }
        } else if self.error.is_some() {
            foot = foot
                .child(
                    small_button("tl-card-settings")
                        .outline()
                        .icon(Icon::new(Lucide::Settings).size(px(13.)))
                        .label("插件设置")
                        .on_click(cx.listener(|s, _, w, cx| s.target.settings(w, cx))),
                )
                .child(
                    small_button("tl-card-read")
                        .outline()
                        .label("重新读取")
                        .on_click(cx.listener(|s, _, w, cx| s.refresh(w, cx))),
                );
        }
        let owner = cx.entity().downgrade();
        let card = frame()
            .when(!self.online && self.error.is_some(), |el| {
                el.border_dashed().bg(gpui_kit::transparent_black())
            })
            .on_children_prepainted(move |children, w, _| {
                if let Some(head) = children.first() {
                    let next = head.size.width <= px(620.);
                    if next != compact {
                        let owner = owner.clone();
                        w.on_next_frame(move |_, cx| {
                            let _ = owner.update(cx, |card, cx| {
                                if card.compact != next {
                                    card.compact = next;
                                    cx.notify();
                                }
                            });
                        });
                    }
                }
            })
            .child(head)
            .child(body)
            .child(
                foot.child(div().flex_1()).child(
                    detail(if !self.online && self.error.is_some() {
                        "服务恢复后可以重新读取"
                    } else {
                        "回归运行不调用模型"
                    })
                    .text_size(px(11.5))
                    .text_color(color(theme::FAINT)),
                ),
            );
        enter(card.into_any_element(), "tl-run-enter")
    }
}

pub(super) fn enter(card: AnyElement, id: &'static str) -> AnyElement {
    div()
        .w_full()
        .min_w_0()
        .child(card)
        .with_animation(id, Animation::new(Duration::from_millis(180)), |el, t| {
            el.opacity(theme::ease(t, [0., 0., 0.58, 1.]))
        })
        .into_any_element()
}

/// The source runner prefixes its phase with the selected target. Unstructured
/// phases (checkout, Playwright setup) stay associated with the whole build.
fn build_phase(report: &Report) -> Option<(&str, &str)> {
    let (name, description) = report.phase_title.as_deref()?.split_once(" · ")?;
    report
        .run
        .projects
        .iter()
        .find(|id| {
            id.eq_ignore_ascii_case(name)
                || dashboard::platform_label(&report.platforms, id).eq_ignore_ascii_case(name)
        })
        .map(|id| (id.as_str(), description))
}

fn build_rows(report: &Report, compact: bool, cx: &App) -> gpui_kit::Div {
    let active = build_phase(report);
    let width = px(if compact { 90. } else { 170. });
    let gap = px(if compact { 10. } else { 14. });
    let mut rows = v_flex().gap(px(10.)).min_w_0();
    let progress = |label: String, description: &str| {
        let mut row = h_flex()
            .min_w_0()
            .gap(gap)
            .child(
                detail(label)
                    .text_size(px(12.5))
                    .text_color(color(theme::TEXT_2))
                    .w(width)
                    .truncate(),
            )
            .child(div().flex_1().min_w_0().child(Progress {
                id: format!("build-{}", report.run.run_id),
                target: None,
                label: Some("构建进度".into()),
            }));
        if description.is_empty() {
            return row;
        }
        row = row.w_full();
        v_flex().min_w_0().gap(px(6.)).child(row).child(
            detail(plain_error(description))
                .ml(width + gap)
                .text_size(px(11.5))
                .font_family(theme::mono(cx))
                .text_color(color(theme::FAINT))
                .truncate(),
        )
    };
    if active.is_none() {
        rows = rows.child(progress(
            "构建测试项目".into(),
            report.phase_title.as_deref().unwrap_or_default(),
        ));
    }
    let source = report.run.source.as_ref();
    for name in &report.run.projects {
        let label = dashboard::platform_label(&report.platforms, name);
        if let Some((_, description)) = active.filter(|(id, _)| *id == name) {
            rows = rows.child(progress(label, description));
        } else if let Some(build) =
            source.and_then(|source| source.builds.iter().find(|b| b.platform == *name))
        {
            let heading = if build.commit.is_empty() {
                "构建已安装".to_string()
            } else {
                format!(
                    "已安装 {}",
                    build.commit.chars().take(8).collect::<String>()
                )
            };
            rows = rows.child(build_complete(label, heading, width, gap));
        } else if source.is_some() && !dashboard::platform_uses_device(&report.platforms, name) {
            rows = rows.child(build_complete(label, "不需要构建".into(), width, gap));
        }
    }
    rows
}

fn build_complete(
    label: String,
    message: String,
    width: gpui_kit::Pixels,
    gap: gpui_kit::Pixels,
) -> gpui_kit::Div {
    h_flex()
        .min_w_0()
        .gap(gap)
        .child(
            detail(label)
                .w(width)
                .truncate()
                .text_size(px(12.5))
                .text_color(color(theme::TEXT_2)),
        )
        .child(
            h_flex()
                .min_w_0()
                .flex_1()
                .gap(px(5.))
                .text_size(px(12.))
                .text_color(color(theme::GREEN))
                .child(Icon::new(Lucide::Check).size(px(12.)))
                .child(div().min_w_0().truncate().child(message)),
        )
}
