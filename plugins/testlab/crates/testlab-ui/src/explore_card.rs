use super::run_card::small_button;
use super::*;
use gpui_kit::{StyledImage as _, base::Disableable as _, component::button::ButtonVariants as _};
#[derive(Deserialize)]
struct Action {
    action: String,
    label: String,
    duration: u64,
    outcome: String,
    result: Option<Observation>,
    locator: Option<Locator>,
    point: Option<[f32; 2]>,
}
#[derive(Deserialize)]
struct Locator {
    value: String,
}
#[derive(Deserialize)]
struct Observation {
    #[serde(rename = "frameId")]
    frame: Option<String>,
    count: usize,
    duration: u64,
    page: Option<String>,
}
impl Observation {
    fn summary(&self) -> String {
        format!(
            "{} · {} 个元素",
            self.page.as_deref().unwrap_or("当前页面"),
            self.count
        )
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Trace {
    session_id: String,
    device_name: String,
    app: String,
    app_name: Option<String>,
    /// Display names, device frame and storage the plugin presents as they are.
    device_label: Option<String>,
    app_label: Option<String>,
    frame: Option<String>,
    saved_in: Option<String>,
    launch: Option<Observation>,
    observation: Option<Observation>,
    screen_size: Option<[u32; 2]>,
    started: i64,
    expires: i64,
    ended: Option<i64>,
    next_run: Option<String>,
    #[serde(default)]
    findings: Vec<String>,
    #[serde(skip)]
    draft_lines: Option<usize>,
    #[serde(skip)]
    draft_name: String,
    state: String,
    actions: Vec<Action>,
    #[serde(default)]
    archived: bool,
    action_count: Option<usize>,
    #[serde(default, deserialize_with = "dashboard::preview_image")]
    image: Option<Arc<gpui_kit::Image>>,
}
impl Trace {
    fn device_label(&self) -> &str {
        self.device_label.as_deref().unwrap_or(&self.device_name)
    }

    fn app_label(&self) -> &str {
        self.app_label
            .as_deref()
            .or(self.app_name.as_deref())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.app.rsplit('.').next().unwrap_or(&self.app))
    }
}

fn action_row(
    index: usize,
    verb: &str,
    target: &str,
    result: Option<String>,
    duration: Option<u64>,
    current: bool,
    cx: &App,
) -> gpui_kit::Div {
    let mono = theme::mono(cx);
    let number = h_flex()
        .size(px(20.))
        .justify_center()
        .rounded(px(6.))
        .bg(if current {
            alpha(theme::ACCENT, 0.14)
        } else {
            color(theme::RAISED)
        })
        .child(
            detail(index.to_string())
                .text_size(px(10.5))
                .font_family(mono.clone())
                .text_color(color(if current {
                    theme::ACCENT_TEXT
                } else {
                    theme::MUTED
                })),
        );
    let verb = verb.to_owned();
    let target = target.to_owned();
    let title_font = mono.clone();
    let paint_title = move |lit| {
        h_flex()
            .items_start()
            .gap(px(6.))
            .child(
                detail(verb.clone())
                    .flex_none()
                    .line_height(px(18.))
                    .text_size(px(12.5))
                    .text_color(color(if lit { theme::TEXT } else { theme::MUTED })),
            )
            .child(
                detail(target.clone())
                    .font_family(title_font.clone())
                    .text_size(px(11.5))
                    .line_height(px(16.))
                    .text_color(color(if lit { theme::TEXT } else { theme::TEXT_2 })),
            )
            .into_any_element()
    };
    let title = if current {
        dolina_gpui::running_feedback::running_line("tl-explore-reading", paint_title)
    } else {
        paint_title(false)
    };
    h_flex()
        .items_start()
        .gap(px(9.))
        .py(px(6.))
        .when(index > 1, |row| {
            row.border_t_1().border_color(color(theme::LINE_SOFT))
        })
        .child(number.flex_none())
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(2.))
                .child(title)
                .when_some(result, |col, text| {
                    col.child(
                        detail(text)
                            .text_size(px(11.5))
                            .line_height(px(16.))
                            .text_color(color(theme::FAINT)),
                    )
                }),
        )
        .when_some(duration, |row, ms| {
            row.child(
                detail(format!("{:.1}s", ms as f64 / 1000.))
                    .font_family(mono)
                    .text_size(px(11.))
                    .text_color(color(theme::FAINT)),
            )
        })
}
struct LeaseClock {
    expires: i64,
    left: i64,
    previous: Option<i64>,
}
impl LeaseClock {
    fn tick(&mut self, now: i64) {
        let left = ((self.expires - now + 999) / 1000).max(0);
        if self.left != left {
            self.previous = Some(self.left);
            self.left = left;
        }
    }
}
impl Render for LeaseClock {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let left = self.left;
        lease_label(
            format!("租约 {:02}:{:02}", left / 60, left % 60),
            left,
            self.previous,
            false,
        )
    }
}
fn lease_frame(from: i64, to: i64, t: f32) -> (f32, gpui_kit::Hsla) {
    let tone = |n| if n <= 60 { theme::ACCENT } else { theme::GREEN };
    let fraction = (from as f32 + (to - from) as f32 * t) / 600.;
    let color_progress = theme::ease((t / 0.3).min(1.), [0.25, 0.1, 0.25, 1.]);
    (
        fraction.clamp(0., 1.),
        color(tone(from)).blend(color(tone(to)).opacity(color_progress)),
    )
}

fn lease_ring(fraction: f32, ink: gpui_kit::Hsla) -> impl IntoElement {
    gpui_kit::canvas(
        |_, _, _| {},
        move |bounds, _, w, _| {
            for (fraction, ink) in [(1., color(theme::TRACK)), (fraction, ink)] {
                if fraction == 0. {
                    continue;
                }
                let mut path = gpui_kit::PathBuilder::stroke(px(3.));
                for i in 0..=40 {
                    let angle = (fraction * i as f32 / 40. - 0.25) * std::f32::consts::TAU;
                    let pt = point(
                        bounds.center().x + px(6. * angle.cos()),
                        bounds.center().y + px(6. * angle.sin()),
                    );
                    if i == 0 {
                        path.move_to(pt);
                    } else {
                        path.line_to(pt);
                    }
                    if fraction < 1. && (i == 0 || i == 40) {
                        let cap = gpui_kit::Bounds::new(
                            point(pt.x - px(1.5), pt.y - px(1.5)),
                            gpui_kit::size(px(3.), px(3.)),
                        );
                        w.paint_quad(gpui_kit::fill(cap, ink).corner_radii(px(1.5)));
                    }
                }
                if let Ok(path) = path.build() {
                    w.paint_path(path, ink);
                }
            }
        },
    )
    .size(px(16.))
}

fn lease_label(label: String, left: i64, previous: Option<i64>, ended: bool) -> gpui_kit::Div {
    let ring = if let Some(from) = previous.filter(|n| *n != left && !ended) {
        // Only the tiny arc changes between clock ticks. The 16px glyph travels
        // less than one tenth of a pixel per second outside renewal and expiry.
        div()
            .size(px(16.))
            .with_animation(
                format!("tl-lease-step-{left}"),
                Animation::new(Duration::from_secs(1)).with_max_fps(12.),
                move |el, t| {
                    let (fraction, ink) = lease_frame(from, left, t);
                    el.child(lease_ring(fraction, ink))
                },
            )
            .into_any_element()
    } else {
        let (fraction, ink) = lease_frame(left, left, 1.);
        lease_ring(fraction, ink).into_any_element()
    };
    h_flex()
        .gap(px(6.))
        .child(ring)
        .child(
            detail(label)
                .text_size(px(12.))
                .text_color(color(if !ended && left <= 60 {
                    theme::ACCENT_TEXT
                } else {
                    theme::MUTED
                })),
        )
}
// The preview and the loading placeholder use the same geometry. Place the
// action column below the phone through flex layout, without first painting a
// wide row and switching it on the next frame.
#[derive(Clone, Copy)]
struct Preview {
    aspect: f32,
    width: f32,
}
impl Preview {
    fn new([width, height]: [u32; 2]) -> Self {
        let aspect = width as f32 / height as f32;
        let aspect = if (0.1..=10.).contains(&aspect) {
            aspect
        } else {
            9. / 19.5
        };
        Self {
            aspect,
            width: 10.5 + (139.5 * aspect.max(1.)).min(340.),
        }
    }
    fn receipt(output: &str) -> Option<Self> {
        let payload = run_card::payload(output)?;
        match payload.get("screenSize") {
            Some(Value::Null) => None,
            value => Some(Self::new(
                value
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or([18, 39]),
            )),
        }
    }
    fn phone(self) -> gpui_kit::Div {
        div().w(px(self.width)).max_w_full().flex_none().p(px(5.25))
    }
    fn basis(self) -> gpui_kit::Pixels {
        // First width above the 620 px breakpoint, less padding and gap.
        px(621. - 28. - 16. - self.width)
    }
}

fn columns() -> gpui_kit::Div {
    div()
        .flex()
        .flex_wrap()
        .justify_center()
        .items_start()
        .gap(px(16.))
        .px(px(14.))
        .pt(px(12.))
        .pb(px(6.))
}

fn reserve(preview: Option<Preview>, window: &Window) -> gpui_kit::Div {
    // Match the three summary rows under the current chat's line height.
    let mut text = window.text_style();
    text.font_size = px(12.5).into();
    let line = text.line_height_in_pixels(window.rem_size()).max(px(13.));
    // Folded trace and gap, header, then footer with its 26 px action button.
    columns()
        .mt(px(28. + 6. + 38.))
        .mb(px(10. + 26. + 12.))
        .when_some(preview, |el, p| {
            el.child(p.phone().child(div().w_full().aspect_ratio(p.aspect)))
        })
        .child(
            div()
                .min_w_0()
                .flex_1()
                .h(line * 3. + px(2. * 6.))
                .when_some(preview, |el, p| el.flex_basis(p.basis())),
        )
}

struct Card {
    size: run_card::CardSize,
    preview: Option<Preview>,
    disclosure: replay::Disclosure,
    target: Target,
    id: String,
    trace: Option<Trace>,
    last_data: Option<Arc<serde_json::Value>>,
    actions_scroll: ScrollHandle,
    expiring: bool,
    previous_expiry: Option<i64>,
    error: Option<String>,
    generation: u64,
    busy: bool,
    focus: FocusHandle,
}
impl Card {
    fn retry(cx: &mut Context<Self>) -> impl IntoElement {
        small_button("tl-explore-read")
            .ghost()
            .label("重新读取")
            .on_click(cx.listener(|s, _, w, cx| {
                s.error = None;
                s.load(None, w, cx);
                cx.notify();
            }))
    }

    fn load(
        &mut self,
        operation: Option<&'static str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.generation += 1;
        let generation = self.generation;
        self.busy = operation.is_some();
        let last_data = self.last_data.clone();
        let (t, id) = (self.target.clone(), self.id.clone());
        cx.spawn_in(window, async move |card, cx| {
            let result = cx
                .background_spawn(async move {
                    if !t.active() {
                        return Err("探索服务不可用".into());
                    }
                    let args = json!({"sessionId":id});
                    let mut draft = None;
                    let name = |value: &Value| {
                        value["fileName"]
                            .as_str()
                            .filter(|n| {
                                !n.is_empty()
                                    && n.len() < 160
                                    && !n.contains(['/', '\\'])
                                    && !n.chars().any(char::is_control)
                            })
                            .unwrap_or("探索草稿.spec.ts")
                            .to_owned()
                    };
                    let mut filename = String::new();
                    if let Some(op) = operation {
                        if op == "export" {
                            let data = t.read_tool(
                                t.source.export.as_deref().ok_or("没有草稿导出工具")?,
                                &args,
                            )?;
                            filename = name(&data);
                            draft = Some(
                                data["code"]
                                    .as_str()
                                    .ok_or("服务未返回代码草稿")?
                                    .to_owned(),
                            );
                        } else {
                            t.call(
                                t.source.control.as_deref().ok_or("缺少租约工具")?,
                                json!({"sessionId":id,"action":op}),
                            )?;
                        }
                    }
                    let data =
                        t.read_tool(t.source.trace.as_deref().ok_or("缺少轨迹工具")?, &args)?;
                    if operation.is_none() && last_data.as_deref() == Some(&data) {
                        return Ok(None);
                    }
                    let mut trace: Trace =
                        serde_json::from_value(data.clone()).map_err(|e| e.to_string())?;
                    if trace.screen_size.is_none_or(|[w, h]| w == 0 || h == 0) {
                        trace.screen_size = trace.image.as_ref().and_then(|image| {
                            image::ImageReader::with_format(
                                std::io::Cursor::new(&image.bytes),
                                image::ImageFormat::Jpeg,
                            )
                            .into_dimensions()
                            .ok()
                            .map(|(w, h)| [w, h])
                        });
                    }
                    if trace.session_id != id {
                        return Err("探索记录编号不一致".into());
                    }
                    if trace.state != "active" && !trace.archived {
                        // Read the same export the editor opens. Older plugins can omit it.
                        let exported = draft.as_deref().map(|s| s.lines().count()).or_else(|| {
                            let method = t.source.export.as_deref()?;
                            let value = t.read_tool(method, &args).ok()?;
                            filename = name(&value);
                            Some(value.get("code")?.as_str()?.lines().count())
                        });
                        trace.draft_lines = exported;
                        trace.draft_name = filename;
                    }
                    Ok::<_, String>(Some((trace, draft, Arc::new(data))))
                })
                .await;
            let poll = card
                .update_in(cx, |s, w, cx| {
                    if generation != s.generation {
                        return false;
                    }
                    s.busy = false;
                    match result {
                        Ok(None) => {
                            if s.error.take().is_some() {
                                cx.notify();
                            }
                            let expiring = s.trace.as_ref().is_some_and(|trace| {
                                trace.expires - chrono::Utc::now().timestamp_millis() <= 60_000
                            });
                            if expiring != s.expiring {
                                s.expiring = expiring;
                                cx.notify();
                            }
                            return true;
                        }
                        Ok(Some((data, draft, raw))) => {
                            let scroll = &s.actions_scroll;
                            let added = s
                                .trace
                                .as_ref()
                                .is_none_or(|old| old.actions.len() != data.actions.len());
                            if added && f32::from(scroll.offset().y + scroll.max_offset().y) <= 2. {
                                scroll.scroll_to_bottom();
                            }
                            s.last_data = (data.state == "active").then_some(raw);
                            s.expiring =
                                data.expires - chrono::Utc::now().timestamp_millis() <= 60_000;
                            if operation == Some("end") && data.state == "ended" {
                                w.focus(&s.focus, cx);
                            }
                            if let Some(prior) = s
                                .trace
                                .as_ref()
                                .filter(|prior| prior.expires != data.expires)
                            {
                                s.previous_expiry = Some(prior.expires);
                                if operation == Some("extend")
                                    && data.state == "active"
                                    && data.expires > prior.expires
                                {
                                    let remaining =
                                        data.expires - chrono::Utc::now().timestamp_millis();
                                    let message = if remaining >= 595_000 {
                                        "租约延长到 10 分钟"
                                    } else {
                                        "设备租约已延长"
                                    };
                                    w.push_notification(message, cx);
                                }
                            }
                            s.trace = Some(data);
                            s.error = None;
                            if let Some(code) = draft {
                                open_code(
                                    CodeFile::Draft(
                                        s.trace.as_ref().unwrap().draft_name.clone(),
                                        code,
                                    ),
                                    w,
                                    cx,
                                );
                            }
                        }
                        Err(e) => s.error = Some(e),
                    }
                    cx.notify();
                    s.error.is_none() && s.trace.as_ref().is_some_and(|t| t.state == "active")
                })
                .unwrap_or(false);
            if poll {
                cx.background_executor().timer(Duration::from_secs(2)).await;
                let _ = card.update_in(cx, |s, w, cx| {
                    if generation == s.generation {
                        s.load(None, w, cx);
                    }
                });
            }
        })
        .detach();
        if self.busy {
            cx.notify();
        }
    }
}
impl Render for Card {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(t) = &self.trace else {
            let placeholder = if let Some(err) = &self.error {
                frame()
                    .p(px(12.))
                    .child(detail(err.clone()))
                    .child(Self::retry(cx))
            } else {
                let el = frame().relative().child(
                    detail("正在读取探索轨迹…")
                        .absolute()
                        .left(px(12.))
                        .top(px(12.)),
                );
                if let Some(height) = self.size.height() {
                    el.h(height)
                } else {
                    el.child(reserve(self.preview, window))
                }
            };
            return self.size.slot("tl-explore-slot", false, placeholder);
        };
        let remaining = ((t.expires - chrono::Utc::now().timestamp_millis() + 999) / 1000).max(0);
        let ended = t.state != "active";
        let expires = t.expires;
        let lease = if ended {
            lease_label(
                if t.state == "interrupted" {
                    "探索已中断".into()
                } else {
                    "已释放".into()
                },
                0,
                None,
                true,
            )
            .into_any_element()
        } else {
            let clock = window.use_keyed_state(
                format!("tl-lease-{}-{expires}", t.session_id),
                cx,
                |_, cx| {
                    cx.spawn(async move |clock, cx| {
                        loop {
                            cx.background_executor().timer(Duration::from_secs(1)).await;
                            if !clock
                                .update(cx, |clock: &mut LeaseClock, cx| {
                                    clock.tick(chrono::Utc::now().timestamp_millis());
                                    cx.notify();
                                    clock.left > 0
                                })
                                .unwrap_or(false)
                            {
                                break;
                            }
                        }
                    })
                    .detach();
                    let previous = self.previous_expiry.map(|old| {
                        ((old - chrono::Utc::now().timestamp_millis() + 999) / 1000).max(0)
                    });
                    LeaseClock {
                        expires,
                        left: remaining,
                        previous,
                    }
                },
            );
            clock.into_any_element()
        };
        let head = h_flex()
            .min_w_0()
            .gap(px(8.))
            .px(px(14.))
            .min_h(px(38.))
            .border_b_1()
            .border_color(color(theme::LINE_SOFT))
            .child(
                Icon::new(Lucide::Target)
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
                    .child(format!("探索 · {} · {}", t.device_label(), t.app_label())),
            )
            .child(div().flex_none().font_family(theme::mono(cx)).child(lease));
        let mut actions = v_flex()
            .id("tl-explore-content")
            .test_support()
            .min_w_0()
            .flex_1()
            .gap(px(8.));
        if ended {
            actions = actions.gap(px(6.));
            let summary = |icon: Lucide, tone, text: String| {
                h_flex()
                    .gap(px(8.))
                    .items_center()
                    .child(Icon::new(icon).size(px(13.)).text_color(color(tone)))
                    .child(
                        detail(text)
                            .text_size(px(12.5))
                            .text_color(color(theme::TEXT_2)),
                    )
            };
            let duration = t
                .ended
                .map(|end| format!(" · 用时 {}", dashboard::elapsed(end - t.started)))
                .unwrap_or_default();
            let clean = t.state == "ended";
            actions = actions
                .child(summary(
                    if clean {
                        Lucide::CircleCheck
                    } else {
                        Lucide::CircleAlert
                    },
                    if clean { theme::GREEN } else { theme::ORANGE },
                    format!(
                        "探索{} · {} 个动作{}",
                        if clean { "结束" } else { "中断" },
                        t.action_count.unwrap_or(t.actions.len()),
                        duration
                    ),
                ))
                .child(summary(
                    Lucide::CircleCheck,
                    theme::GREEN,
                    t.next_run
                        .as_deref()
                        .map(|id| {
                            format!(
                                "设备已释放，排队的 {} 已开始",
                                id.chars().take(8).collect::<String>()
                            )
                        })
                        .unwrap_or_else(|| "设备已释放".into()),
                ));
            if let Some(lines) = t.draft_lines {
                actions = actions.child(
                    h_flex()
                        .flex_wrap()
                        .gap(px(8.))
                        .text_size(px(12.5))
                        .text_color(color(theme::TEXT_2))
                        .child(
                            Icon::new(Lucide::Braces)
                                .size(px(13.))
                                .text_color(color(theme::FAINT)),
                        )
                        .child("代码草稿")
                        .child(
                            div()
                                .font_family(theme::mono(cx))
                                .text_size(px(11.5))
                                .child(t.draft_name.clone()),
                        )
                        .child(format!("· {lines} 行")),
                );
            }
            if let Some((first, rest)) = t.findings.split_first() {
                actions = actions.child(summary(
                    Lucide::Target,
                    theme::FAINT,
                    format!("发现 {} 处疑点：{}", rest.len() + 1, first),
                ));
                for finding in rest {
                    actions = actions.child(summary(Lucide::Target, theme::FAINT, finding.clone()));
                }
            }
        } else {
            let mut list = v_flex()
                .id("tl-explore-actions")
                .max_h(px(262.))
                .overflow_y_scroll()
                .track_scroll(&self.actions_scroll);
            list = list.child(action_row(
                1,
                "启动",
                t.app_label(),
                t.launch.as_ref().map(Observation::summary),
                t.launch.as_ref().map(|l| l.duration),
                false,
                cx,
            ));
            for (i, act) in t.actions.iter().enumerate() {
                let verb = match act.action.as_str() {
                    "tap" => "点击",
                    "type" => "输入",
                    "clear" => "清除",
                    "scroll" => "滚动",
                    "back" => "返回",
                    v => v,
                };
                let result = if act.outcome == "unknown" {
                    Some("动作结果待核对".into())
                } else {
                    act.result.as_ref().map(Observation::summary)
                };
                let row = action_row(
                    i + 2,
                    verb,
                    act.locator.as_ref().map_or(&act.label, |l| &l.value),
                    result,
                    Some(act.duration),
                    false,
                    cx,
                );
                list = if i + 1 == t.actions.len() && !cx.reduce_motion() {
                    list.child(row.with_animation(
                        format!("tl-new-action-{}-{i}", t.session_id),
                        Animation::new(Duration::from_millis(300)),
                        |el, t| {
                            let progress = theme::ease(t, [0.2, 0.8, 0.2, 1.]);
                            el.relative()
                                .top(px(8. * (1. - progress)))
                                .opacity(progress)
                        },
                    ))
                } else {
                    list.child(row)
                };
            }
            if t.observation.is_some() {
                list = list.child(
                    action_row(
                        t.actions.len() + 2,
                        "读取",
                        "页面树和截图",
                        None,
                        None,
                        true,
                        cx,
                    )
                    .with_animation(
                        format!("tl-reading-{}-{}", t.session_id, t.actions.len()),
                        Animation::new(Duration::from_millis(300)),
                        |el, t| {
                            let f = theme::ease(t, [0.2, 0.8, 0.2, 1.]);
                            el.relative().top(px(8. * (1. - f))).opacity(f)
                        },
                    ),
                );
            }
            actions = actions.child(
                gpui_kit::base::ScrollBounce::new("tl-explore-scroll", &self.actions_scroll, list)
                    .enabled(false),
            );
            if remaining <= 60 {
                let warning = h_flex()
                    .flex_wrap()
                    .gap(px(10.))
                    .px(px(12.))
                    .py(px(8.))
                    .mt(px(2.))
                    .rounded(px(9.))
                    .border_1()
                    .border_color(alpha(theme::ACCENT, 0.3))
                    .bg(alpha(theme::ACCENT, 0.08))
                    .child(
                        Icon::new(Lucide::Clock)
                            .size(px(14.))
                            .text_color(color(theme::ACCENT_TEXT)),
                    )
                    .child(
                        detail("租约不到 1 分钟。Agent 再做动作会自动续期，到期后释放设备。")
                            .flex_1()
                            .min_w(px(116.))
                            .text_size(px(12.5))
                            .line_height(px(18.75)),
                    )
                    .child(
                        small_button("tl-lease-extend")
                            .outline()
                            .disabled(self.busy)
                            .label("延长 10 分钟")
                            .on_click(cx.listener(|s, _, w, cx| s.load(Some("extend"), w, cx))),
                    );
                actions = if cx.reduce_motion() {
                    actions.child(warning)
                } else {
                    actions.child(warning.with_animation(
                        "tl-lease-warning",
                        Animation::new(Duration::from_millis(250)),
                        |el, t| {
                            let f = theme::ease(t, [0.2, 0.8, 0.2, 1.]);
                            el.relative().top(px(5. * (1. - f))).opacity(f)
                        },
                    ))
                };
            }
        }
        if let Some(error) = &self.error {
            actions = actions
                .child(detail(error.clone()).text_color(color(theme::RED)))
                .child(Self::retry(cx));
        }
        let last_tap = t
            .actions
            .last()
            .filter(|a| !ended && a.outcome == "done" && a.action == "tap")
            .and_then(|a| a.point);
        let preview = Preview::new(t.screen_size.unwrap_or([18, 39]));
        let body = columns()
            .when_some(t.image.clone(), |el, image| {
                let aspect = preview.aspect;
                let island = t.frame.as_deref() == Some("island");
                let display = div()
                    .id("tl-explore-screen")
                    .test_support()
                    .relative()
                    .w_full()
                    .aspect_ratio(aspect)
                    .rounded(px(21.))
                    .overflow_hidden()
                    .child(
                        gpui_kit::img(image.clone())
                            .absolute()
                            .inset_0()
                            .size_full()
                            .rounded(px(21.))
                            .object_fit(gpui_kit::ObjectFit::Contain),
                    )
                    .when(ended, |el| {
                        // Reuse the decoded texture for the prototype's saturate(.4)
                        // and brightness(.92). The source evidence remains untouched.
                        el.child(
                            div().absolute().inset_0().opacity(0.6).child(
                                gpui_kit::img(image)
                                    .size_full()
                                    .rounded(px(21.))
                                    .grayscale(true)
                                    .object_fit(gpui_kit::ObjectFit::Contain),
                            ),
                        )
                        .child(
                            div()
                                .absolute()
                                .inset_0()
                                .rounded(px(21.))
                                .bg(alpha(0_u32, 0.08)),
                        )
                    })
                    .when(island && aspect < 1., |el| {
                        el.child(
                            h_flex()
                                .absolute()
                                .top(px(4.3))
                                .w_full()
                                .justify_center()
                                .child(
                                    div()
                                        .w(px(42.))
                                        .h(px(11.))
                                        .rounded_full()
                                        .bg(gpui_kit::rgb(0)),
                                ),
                        )
                    })
                    .when_some(last_tap, |el, [x, y]| {
                        let dot = div()
                            .rounded_full()
                            .border_1()
                            .border_color(color(theme::ACCENT))
                            .bg(alpha(theme::ACCENT, 0.35));
                        let dot = if cx.reduce_motion() {
                            dot.size(px(12.)).into_any_element()
                        } else {
                            dot.with_animation(
                                "tl-touch",
                                Animation::new(Duration::from_millis(1600)).repeat(),
                                |el, t| {
                                    let f = theme::ease((t / 0.7).min(1.), [0., 0., 0.58, 1.]);
                                    el.size(px(8. + 17. * f)).opacity(1. - f)
                                },
                            )
                            .into_any_element()
                        };
                        el.child(
                            h_flex()
                                .absolute()
                                .left(relative(x))
                                .top(relative(y))
                                .ml(px(-14.))
                                .mt(px(-14.))
                                .size(px(28.))
                                .justify_center()
                                .child(dot),
                        )
                    });
                el.child(
                    preview
                        .phone()
                        .rounded(px(25.5))
                        .bg(gpui_kit::linear_gradient(
                            155.,
                            gpui_kit::linear_color_stop(
                                color(theme::Tone::new(0x34343a, 0x4a4a52)),
                                0.,
                            ),
                            gpui_kit::linear_color_stop(
                                color(theme::Tone::new(0x151517, 0x1d1d20)),
                                0.6,
                            ),
                        ))
                        .shadow(vec![
                            BoxShadow {
                                color: color(theme::Tone::new(0x45454c, 0xc4c4cc)),
                                offset: point(px(0.), px(0.)),
                                blur_radius: px(0.),
                                spread_radius: px(1.),
                                inset: false,
                            },
                            BoxShadow {
                                color: theme::shadow(0.45, 0.18),
                                offset: point(px(0.), px(if theme::is_dark() { 18. } else { 14. })),
                                blur_radius: px(if theme::is_dark() { 40. } else { 30. }),
                                spread_radius: px(0.),
                                inset: false,
                            },
                        ])
                        .child(display),
                )
            })
            .child(actions.when(t.image.is_some(), |a| a.flex_basis(preview.basis())));
        let op = if ended { "export" } else { "end" };
        let foot = h_flex()
            .flex_wrap()
            .gap(px(8.))
            .px(px(14.))
            .pt(px(10.))
            .pb(px(12.))
            .when(t.archived, |bar| {
                bar.child(detail("详细记录已清理，保留当时的结论。")).child(
                    small_button("tl-explore-storage")
                        .outline()
                        .label("存储与清理")
                        .on_click(cx.listener(|card, _, w, cx| {
                            storage::open(card.target.clone(), None, w, cx)
                        })),
                )
            })
            .when(!t.archived, |bar| {
                bar.child(
                    small_button("tl-explore-action")
                        .outline()
                        .disabled(self.busy)
                        .icon(
                            Icon::new(if ended { Lucide::Braces } else { Lucide::X }).size(px(13.)),
                        )
                        .label(if ended {
                            "打开代码草稿"
                        } else {
                            "结束探索"
                        })
                        .on_click(cx.listener(move |s, _, w, cx| s.load(Some(op), w, cx))),
                )
                .child(div().flex_1())
                .child(
                    detail(match (ended, t.saved_in.as_deref()) {
                        (true, Some(place)) => format!("轨迹保存在 {place} · 可以再导出"),
                        (true, None) => "轨迹已保存 · 可以再导出".to_owned(),
                        (false, _) => "设备租给本对话 · 每个动作自动续期".to_owned(),
                    })
                    .text_color(color(theme::FAINT))
                    .text_size(px(11.5)),
                )
            });
        let frame = frame()
            .track_focus(&self.focus)
            .child(head)
            .child(body)
            .child(foot)
            .into_any_element();
        let mut rows = Vec::new();
        if !t.archived {
            for i in 0..=t.actions.len() {
                let action = i.checked_sub(1).and_then(|i| t.actions.get(i));
                let (title, method, obs, ms, failed) = match action {
                    None => (
                        format!("启动 {}", t.app_label()),
                        "explore_start".to_owned(),
                        t.launch.as_ref(),
                        t.launch.as_ref().map_or(0, |a| a.duration),
                        false,
                    ),
                    Some(a) => {
                        let verb = match a.action.as_str() {
                            "tap" => "点击",
                            "type" => "输入",
                            "back" => "返回",
                            "scroll" => "滚动",
                            "clear" => "清除",
                            v => v,
                        };
                        (
                            format!("{verb} {}", a.label),
                            format!("explore_act · {}", a.action),
                            a.result.as_ref(),
                            a.duration,
                            a.outcome != "done",
                        )
                    }
                };
                let mut images = vec![];
                let service = self.target.clone();
                let session = t.session_id.clone();
                let id = obs.and_then(|o| o.frame.clone());
                let fallback = if i == t.actions.len() && id.is_none() {
                    t.image.clone()
                } else {
                    None
                };
                if id.is_some() || fallback.is_some() {
                    images.push(dolina_gpui::surface::GalleryImage {
                        name: title.clone(),
                        detail: format!(
                            "{} · {} · 第 {} 步",
                            service.name,
                            t.device_label(),
                            i + 1
                        ),
                        actions: vec![],
                        load: Arc::new(move || {
                            if let Some(image) = fallback.as_ref() {
                                return Ok(image.clone());
                            }
                            let tool = service.source.trace.as_deref().ok_or("没有轨迹读取工具")?;
                            artifacts::read_image(
                                service
                                    .read_tool(tool, &json!({"sessionId":session,"frameId":id}))?,
                            )
                        }),
                    });
                }
                let detail = format!(
                    "Test Lab · {method}\n请求　{title}\n返回　{}",
                    obs.map(Observation::summary)
                        .unwrap_or_else(|| "暂无结果".into())
                );
                rows.push(replay::Row {
                    title,
                    detail,
                    images,
                    ms,
                    state: if failed {
                        StepState::Failed
                    } else {
                        StepState::Passed
                    },
                });
            }
        }
        let ms = rows.iter().map(|r| r.ms).sum();
        let phase = if t.state == "interrupted" {
            "interrupted"
        } else if !ended {
            "running"
        } else if rows.iter().any(|row| row.state == StepState::Failed) {
            "failed"
        } else {
            "passed"
        };
        let trace = replay::trace(
            &self.target,
            rows,
            phase,
            ms,
            |s: &mut Card| &mut s.disclosure,
            &self.disclosure,
            cx,
        );
        self.size.slot(
            "tl-explore-slot",
            true,
            run_card::enter(
                v_flex()
                    .gap(px(6.))
                    .child(trace)
                    .child(frame)
                    .into_any_element(),
                "tl-explore-enter",
            ),
        )
    }
}
pub(super) fn render_card(
    target: Target,
    id: String,
    key: String,
    output: &str,
    w: &mut Window,
    cx: &mut App,
) -> AnyElement {
    run_card::recent(key.clone(), 8, w, cx, |w, cx| {
        let mut s = Card {
            size: run_card::CardSize::for_key(&key, cx),
            preview: Preview::receipt(output),
            disclosure: Default::default(),
            target,
            id,
            generation: 0,
            busy: false,
            focus: cx.focus_handle(),
            trace: None,
            last_data: None,
            actions_scroll: ScrollHandle::new(),
            expiring: false,
            previous_expiry: None,
            error: None,
        };
        cx.observe_global_in::<storage::Cleaned>(w, |card: &mut Card, w, cx| {
            if storage::Cleaned::includes(&card.target, &card.id, cx) {
                card.trace = None;
                card.last_data = None;
                card.load(None, w, cx);
                cx.notify();
            }
        })
        .detach();
        s.load(None, w, cx);
        s
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserve_receipt_preview_in_both_orientations_without_an_image() {
        let legacy = Preview::receipt(r#"{"sessionId":"id"}"#).unwrap();
        let phone = Preview::receipt(r#"{"screenSize":[390,844]}"#).unwrap();
        let wide = Preview::receipt(r#"{"structuredContent":{"screenSize":[844,390]}}"#).unwrap();
        assert_eq!(legacy.width, phone.width);
        assert!((139.5 / legacy.aspect - 139.5 / phone.aspect).abs() < 1.);
        assert_eq!(phone.width, 150.);
        for p in [wide, phone] {
            assert!((p.width + f32::from(p.basis()) + 28. + 16. - 621.).abs() < 0.001);
        }
        assert!(wide.width > phone.width);
        assert!(Preview::receipt(r#"{"screenSize":null}"#).is_none());
        for malformed in ["[0,0]", "[100,0]", "[1]", "false", "[1,4294967295]"] {
            let p = Preview::receipt(&format!(r#"{{"screenSize":{malformed}}}"#)).unwrap();
            assert_eq!(p.aspect, legacy.aspect);
        }
    }

    #[test]
    fn repaint_during_the_same_second_keeps_the_warning_transition_origin() {
        let mut clock = LeaseClock {
            expires: 61_000,
            left: 61,
            previous: None,
        };
        clock.tick(1_000);
        clock.tick(1_140);
        assert_eq!((clock.previous, clock.left), (Some(61), 60));
        clock.tick(2_015);
        assert_eq!((clock.previous, clock.left), (Some(60), 59));
    }
    #[test]
    fn lease_ring_uses_a_linear_second_and_a_shorter_warning_color_transition() {
        assert_eq!(lease_frame(61, 60, 0.), (61. / 600., color(theme::GREEN)));
        let (fraction, ink) = lease_frame(61, 60, 0.3);
        assert_eq!(ink, color(theme::ACCENT));
        assert!((fraction - 60.7 / 600.).abs() < 0.00001);
        assert_eq!(lease_frame(61, 60, 1.), (0.1, color(theme::ACCENT)));
        assert_eq!(lease_frame(45, 600, 1.), (1., color(theme::GREEN)));
        assert_eq!(lease_frame(1, 0, 1.).0, 0.);
    }
}
