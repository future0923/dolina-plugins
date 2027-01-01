use super::*;
mod operations;
use dolina_gpui::plugin_progress::Progress;
use dolina_gpui::surface::{CallState, CardDisplay, ToolCall};
use gpui_kit::base::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use std::collections::BTreeMap;

// Use only a declared debug selector, never a title or an adjacent timestamp.
fn debug_call(call: ToolCall<'_>) -> Option<(String, String)> {
    if call.state != CallState::Done {
        return None;
    }
    let data = payload(call.output)?;
    if data["purpose"] != "debug" {
        return None;
    }
    let id = uuid::Uuid::parse_str(data["runId"].as_str()?)
        .ok()?
        .to_string();
    let series = data["series"].as_str().map(str::to_owned).or_else(|| {
        let selector = call.args["select"]["grep"]
            .as_str()
            .or_else(|| call.args["catalogKey"].as_str())?;
        Some(json!([selector, call.args["environment"], call.args["file"]]).to_string())
    })?;
    Some((id, series))
}
fn terminal(call: ToolCall<'_>, id: &str) -> bool {
    if call.state != CallState::Done || call.args["runId"] != id {
        return false;
    }
    // Reports may contain thousands of events. Skip them in the deserializer,
    // including for structured MCP replies. Keep the existing text-envelope
    // fallback, whose first text block can itself contain a complete reply.
    #[derive(Deserialize)]
    struct Run {
        state: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Header {
        run_id: Option<String>,
        state: Option<String>,
        run: Option<Run>,
        is_error: Option<bool>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Reply {
        run_id: Option<String>,
        state: Option<String>,
        run: Option<Run>,
        is_error: Option<bool>,
        structured_content: Option<Header>,
        content: Option<serde::de::IgnoredAny>,
    }
    let finished = |run: Option<&str>, state: Option<&str>| {
        run.is_none_or(|other| other == id)
            && matches!(state, Some("passed" | "failed" | "error" | "cancelled" | "interrupted"))
    };
    if let Ok(reply) = serde_json::from_str::<Reply>(call.output) {
        if reply.is_error == Some(true) {
            return false;
        }
        if let Some(header) = reply.structured_content {
            return header.is_error != Some(true)
                && finished(header.run_id.as_deref(), header.state.or_else(|| header.run?.state).as_deref());
        }
        if reply.content.is_none() {
            return finished(reply.run_id.as_deref(), reply.state.or_else(|| reply.run?.state).as_deref());
        }
    }
    payload(call.output).is_some_and(|data| {
        data["isError"] != true && finished(
            data["runId"].as_str(),
            data["state"].as_str().or_else(|| data["run"]["state"].as_str()),
        )
    })
}
/// Only fold progress into a successful receipt for this exact run. The host
/// restricts previous calls to the same project, service and conversation turn.
pub(super) fn card_policy<'a>(
    provider: &Provider,
    call: ToolCall<'a>,
    previous: &mut dyn Iterator<Item = ToolCall<'a>>,
    following: &mut dyn Iterator<Item = ToolCall<'a>>,
) -> CardDisplay {
    let decl = declaration::mapping(&provider.declaration);
    let declared = |field: &str, method: &str| decl[field].as_str() == Some(method);
    let starts = |method: &str| declared("start", method) || declared("retry", method);
    if call.state == CallState::Done {
        if declared("inspect", call.method) && project_card::can_collapse(call.output) {
            return CardDisplay::Inline;
        }
        if declared("inspect", call.method) || declared("explore", call.method) {
            return CardDisplay::Append;
        }
        if call.method == "explore_act"
            && let Some(id) = receipt(call.output, "sessionId")
            && (&mut &mut *previous).any(|p| {
                p.state == CallState::Done
                    && declared("explore", p.method)
                    && receipt(p.output, "sessionId").as_ref() == Some(&id)
            })
        {
            return CardDisplay::Covered;
        }
        if starts(call.method) {
            if let Some((id, series)) = debug_call(call) {
                let finished =
                    |p: ToolCall| declared("status", p.method) || declared("report", p.method);
                let mut done = false;
                for next in following {
                    if !done && finished(next) && terminal(next, &id) {
                        done = true
                    }
                    if done
                        && starts(next.method)
                        && debug_call(next).is_some_and(|(run, key)| run != id && key == series)
                    {
                        return CardDisplay::Covered;
                    }
                }
                let mut history = vec![id.clone()];
                // previous is newest first. Only inspect reports between a
                // matching start and this receipt, never unrelated runs.
                let mut reports: HashMap<&str, Vec<ToolCall>> = HashMap::new();
                for prior in previous {
                    if finished(prior)
                        && let Some(run) = prior.args["runId"].as_str()
                    {
                        reports.entry(run).or_default().push(prior);
                    }
                    if starts(prior.method)
                        && let Some((run, key)) = debug_call(prior)
                        && key == series
                        && !history.contains(&run)
                        && reports.get(run.as_str()).is_some_and(|calls| {
                            calls.iter().any(|call| terminal(*call, &run))
                        })
                    {
                        history.push(run);
                    }
                }
                if history.len() > 1 {
                    let mut data = payload(call.output).unwrap();
                    data["history"] = json!(history);
                    return CardDisplay::Group(data.to_string());
                }
            }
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

// Virtual rows lose their keyed state as soon as they leave the viewport.
// Keep a bounded, window-local working set of the actual views (including
// in-flight reads). A new provider, turn or installation never reuses a view.
struct Cached<T: 'static> {
    key: String,
    seen: Rc<Cell<Instant>>,
    view: gpui_kit::Entity<T>,
}
struct Recent<T: 'static>(std::cell::RefCell<std::collections::VecDeque<Cached<T>>>);
impl<T: 'static> gpui_kit::Global for Recent<T> {}

// Remember geometry for longer than we keep the actual views. The cache
// carries no screenshots, text, account data, provider or live scroll handles.
#[derive(Clone, Default)]
pub(super) struct CardSize(Rc<Cell<Option<gpui_kit::Size<gpui_kit::Pixels>>>>);

#[derive(Default)]
struct CardSizes(std::collections::VecDeque<(u64, CardSize)>);
impl gpui_kit::Global for CardSizes {}

impl CardSizes {
    fn for_key(&mut self, key: &str) -> CardSize {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut hash = DefaultHasher::new();
        key.hash(&mut hash);
        let id = hash.finish();
        let size = self
            .0
            .iter()
            .position(|(k, _)| *k == id)
            .and_then(|index| self.0.remove(index))
            .map(|(_, size)| size)
            .unwrap_or_default();
        self.0.push_front((id, size.clone()));
        self.0.truncate(256);
        size
    }
}

impl CardSize {
    pub(super) fn for_key(key: &str, cx: &mut App) -> Self {
        cx.default_global::<CardSizes>().for_key(key)
    }

    pub(super) fn height(&self) -> Option<gpui_kit::Pixels> {
        self.0.get().map(|size| size.height)
    }

    pub(super) fn width(&self) -> Option<gpui_kit::Pixels> {
        self.0.get().map(|size| size.width)
    }

    pub(super) fn record(&self, measured: gpui_kit::Size<gpui_kit::Pixels>) {
        if measured.width > px(0.) && measured.height > px(0.) {
            self.0.set(Some(measured));
        }
    }

    pub(super) fn slot(
        &self,
        id: &'static str,
        ready: bool,
        child: impl IntoElement,
    ) -> AnyElement {
        let size = self.clone();
        div()
            .w_full()
            .min_w_0()
            .when(ready, |slot| {
                slot.on_children_prepainted(move |children, _, _| {
                    if let Some(bounds) = children.first() {
                        size.record(bounds.size);
                    }
                })
            })
            .id(id)
            .test_support()
            .child(child)
            .into_any_element()
    }
}

pub(super) fn recent<T: Render + 'static>(
    key: String,
    limit: usize,
    w: &mut Window,
    cx: &mut App,
    create: impl FnOnce(&mut Window, &mut Context<T>) -> T,
) -> AnyElement {
    if !cx.has_global::<Recent<T>>() {
        cx.set_global(Recent::<T>(Default::default()));
    }
    let cached = {
        let mut rows = cx.global::<Recent<T>>().0.borrow_mut();
        rows.iter()
            .position(|r| r.key == key)
            .and_then(|i| rows.remove(i))
    };
    // Pin each mounted view for the lifetime of its row. A long visible
    // group may exceed the offscreen LRU limit, including in a member pane.
    let mounted = w.use_keyed_state(key.clone(), cx, |w, cx| {
        cached.unwrap_or_else(|| {
            let seen = Rc::new(Cell::new(Instant::now()));
            let clock = seen.clone();
            let view = cx.new(|cx| {
                cx.spawn(async move |card, cx| {
                    let ttl = Duration::from_secs(120);
                    loop {
                        cx.background_executor().timer(ttl).await;
                        let Some(view) = card.upgrade() else { break };
                        if clock.get().elapsed() >= ttl {
                            cx.update(|cx| {
                                cx.global::<Recent<T>>()
                                    .0
                                    .borrow_mut()
                                    .retain(|r| r.view != view)
                            });
                            break;
                        }
                    }
                })
                .detach();
                create(w, cx)
            });
            Cached {
                key: key.clone(),
                seen,
                view,
            }
        })
    });
    let current = mounted.read(cx);
    let entry = Cached {
        key,
        seen: current.seen.clone(),
        view: current.view.clone(),
    };
    entry.seen.set(Instant::now());
    let result = entry.view.clone().into_any_element();
    let mut rows = cx.global::<Recent<T>>().0.borrow_mut();
    rows.push_front(entry);
    rows.truncate(limit);
    result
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
    let explore = declared.explore.as_deref() == Some(method);
    if !explore && ![declared.start.as_deref(), declared.retry.as_deref()].contains(&Some(method)) {
        return None;
    }
    let id = receipt(output, if explore { "sessionId" } else { "runId" })?;
    let cache_key = format!(
        "{:?}:{:p}:{}:{key}",
        w.window_handle().window_id(),
        Arc::as_ptr(&target.backend),
        card_key(&target, method, &id)
    );
    if explore {
        return Some(explore_card::render_card(
            target, id, cache_key, output, w, cx,
        ));
    }
    let size_key = cache_key.clone();
    Some(recent(cache_key, 24, w, cx, |w, cx| {
        let size = CardSize::for_key(&size_key, cx);
        let width = size.width().map(|w| w - px(2.));
        let history = payload(output)
            .and_then(|p| serde_json::from_value::<Vec<String>>(p["history"].clone()).ok())
            .unwrap_or_else(|| vec![id.clone()]);
        let mut card = RunCard {
            history,
            disclosure: Default::default(),
            operations: Default::default(),
            narrow: width.is_some_and(|w| w <= px(480.)),
            size,
            target,
            online: false,
            id,
            receipt_state: payload(output).and_then(|p| p["state"].as_str().map(str::to_owned)),
            report: None,
            pending: false,
            confirm_cancel: false,
            compact: width.is_some_and(|w| w <= px(620.)),
            error: None,
            request: 0,
        };
        cx.observe_global_in::<storage::Cleaned>(w, |card: &mut RunCard, w, cx| {
            let own = storage::Cleaned::includes(&card.target, &card.id, cx);
            let sibling = card.report.as_ref().is_some_and(|r| {
                r.history
                    .iter()
                    .any(|h| storage::Cleaned::includes(&card.target, &h.run_id, cx))
            });
            if own || sibling {
                if own {
                    card.report = None;
                    card.operations = Default::default();
                }
                card.refresh(w, cx);
                cx.notify();
            }
        })
        .detach();
        card.refresh(w, cx);
        card
    }))
}
struct RunCard {
    size: CardSize,
    history: Vec<String>,
    disclosure: operations::Disclosure,
    operations: operations::Operations,
    narrow: bool,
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
                            s.update_operations(&report);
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
        let step = attempt.and_then(Attempt::failed_step);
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
// The title buffer is bounded, but the colour strip follows the whole attempt.
// A retry replaces its previous attempt. Earlier attempts remain in the report.
#[derive(Default)]
struct LaneSteps {
    checks: bool,
    check_activity: Option<CheckActivity>,
    cells: Vec<StepState>,
    links: Vec<(String, Option<String>)>,
    started: usize,
    current: Option<usize>,
    total_known: bool,
}

// Checks publish their results, not a reliable start event. A yellow cursor
// marks the boundary of the completed prefix, never a recorded assertion.
#[derive(Debug, PartialEq)]
enum CheckActivity {
    Cursor(usize),
    Sweep,
}

impl LaneSteps {
    fn for_project(
        report: &Report,
        project: &str,
        cases: &[&Case],
        live: bool,
        planned: usize,
    ) -> Self {
        if cases.is_empty()
            && let Some(plan) = report.step_plans_by_project.get(project)
        {
            return Self {
                checks: report
                    .step_plan_kinds_by_project
                    .get(project)
                    .is_some_and(|k| k == "checks"),
                total_known: !plan.is_empty(),
                cells: vec![StepState::Pending; plan.len()],
                links: plan.iter().map(|p| (p.title.clone(), None)).collect(),
                ..Default::default()
            };
        }
        Self::collect(cases, live, planned)
    }

    fn collect(cases: &[&Case], running: bool, planned_cases: usize) -> Self {
        let mut lane = Self {
            checks: !cases.is_empty()
                && cases
                    .iter()
                    .all(|c| c.step_plan_kind.as_deref() == Some("checks")),
            total_known: !cases.is_empty() && cases.len() == planned_cases,
            ..Default::default()
        };
        for case in cases {
            let live = running && case.result.is_none();
            let offset = lane.cells.len();
            let steps = if case.trace.is_empty() {
                case.attempts
                    .last()
                    .map(|a| a.steps.iter().filter(|s| s.in_tree()).collect::<Vec<_>>())
                    .unwrap_or_default()
            } else {
                case.trace.iter().collect()
            };
            if !case.step_plan.is_empty() {
                let ids: HashMap<_, _> = steps
                    .iter()
                    .enumerate()
                    .map(|(i, s)| (s.step_id.as_str(), operations::row_key(case, s, i + 1)))
                    .collect();
                for plan in &case.step_plan {
                    let state = plan.state.settled(live);
                    if plan.step_id.is_some() || state != StepState::Pending {
                        lane.started = lane.cells.len() + 1;
                    }
                    if state == StepState::Running {
                        lane.current = Some(lane.cells.len() + 1);
                    }
                    lane.cells.push(state);
                    lane.links.push((
                        plan.title.clone(),
                        plan.step_id.as_deref().and_then(|id| ids.get(id)).cloned(),
                    ));
                }
                if lane.checks && live {
                    let cells = &lane.cells[offset..];
                    let pending = cells.iter().position(|s| *s == StepState::Pending);
                    lane.check_activity = Some(match pending {
                        Some(i)
                            if lane.check_activity.is_none()
                                && cells[i..].iter().all(|s| *s == StepState::Pending)
                                && cells[..i].iter().all(|s| *s == StepState::Passed) =>
                        {
                            CheckActivity::Cursor(offset + i)
                        }
                        _ => CheckActivity::Sweep,
                    });
                }
                continue;
            }
            if !case.step_states.is_empty() {
                lane.cells
                    .extend(case.step_states.iter().map(|s| s.settled(live)));
            } else if !case.trace.is_empty() {
                let omitted = case.step_count.saturating_sub(case.trace.len());
                lane.cells
                    .extend(std::iter::repeat_n(StepState::Pending, omitted.min(10000)));
                lane.cells.extend(case.trace.iter().map(|s| s.state(live)));
            } else if let Some(attempt) = case.attempts.last() {
                lane.cells.extend(
                    attempt
                        .steps
                        .iter()
                        .filter(|s| s.in_tree())
                        .map(|s| s.state(live)),
                );
            }
            let seen = lane.cells.len() - offset;
            lane.started += seen;
            let missing = seen.saturating_sub(steps.len());
            lane.links.resize(offset + missing, Default::default());
            lane.links
                .extend(steps.iter().take(seen).enumerate().map(|(i, s)| {
                    (
                        s.label().into(),
                        Some(operations::row_key(case, s, i + 1 + missing)),
                    )
                }));
            if live && lane.current.is_none() {
                lane.current = lane.cells[offset..]
                    .iter()
                    .rposition(|s| *s == StepState::Running)
                    .map(|index| offset + index + 1);
            }
            // 'plannedByProject' counts cases, never steps. A dynamic script
            // usually has no denominator until its steps are actually emitted.
            if case.planned_steps >= seen && (1..=10000).contains(&case.planned_steps) {
                lane.cells
                    .resize(offset + case.planned_steps, StepState::Pending);
                lane.links
                    .resize(offset + case.planned_steps, Default::default());
            } else {
                lane.total_known = false;
            }
        }
        // The existing device and step spinners still show live work after
        // the last check. Leave the completed strip entirely green.
        if lane.current.is_some()
            || (lane.check_activity == Some(CheckActivity::Sweep)
                && lane.cells.iter().all(|s| *s == StepState::Passed))
        {
            lane.check_activity = None;
        }
        lane
    }

    fn counter(&self) -> String {
        let step = self.current.unwrap_or(self.started);
        if self.checks && self.total_known {
            let done = self
                .cells
                .iter()
                .filter(|s| matches!(s, StepState::Passed | StepState::Failed))
                .count();
            format!("核对 {done}/{} 项", self.cells.len())
        } else if self.total_known && step == 0 {
            format!("共 {} 步", self.cells.len())
        } else if self.total_known {
            format!("第 {step} / {} 步", self.cells.len())
        } else {
            format!("第 {step} 步")
        }
    }
}

fn step_ink(state: StepState) -> gpui_kit::Hsla {
    color(match state {
        StepState::Passed => theme::GREEN,
        StepState::Failed => theme::RED,
        StepState::Running => theme::ACCENT,
        StepState::Pending | StepState::Skipped => theme::Tone::new(0xd4d5db, 0xe5e5e9),
    })
}

impl Render for RunCard {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let compact = self.compact;
        let narrow = self.narrow;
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
        let display = r
            .and_then(|r| r.run.outcome.as_deref())
            .filter(|s| {
                matches!(
                    *s,
                    "blocked" | "not_run" | "assertion_failed" | "case_error"
                )
            })
            .unwrap_or(state);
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
                    .child(
                        r.and_then(|r| {
                            r.cases
                                .first()
                                .filter(|first| r.cases.iter().all(|c| c.title == first.title))
                                .map(|c| c.title.clone())
                                .or_else(|| (!r.run.title.is_empty()).then(|| r.run.title.clone()))
                        })
                        .map(|title| format!("运行 {} · {title}", &self.id[..8]))
                        .unwrap_or_else(|| format!("运行 {}", &self.id[..8])),
                    ),
            );
        let mut body = v_flex().px(px(14.)).py(px(5.)).gap(px(4.)).min_w_0();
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
            let label = match display {
                "failed" if r.summary.failed > 0 => format!("{} 项失败", r.summary.failed),
                "failed" => "出错".into(),
                "running" => "运行中".into(),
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
            body = body.children(self.log_header(busy, cx));
            let names = &r.run.projects;
            let mut groups: Vec<_> = groups.into_iter().collect();
            groups.sort_by_key(|(name, _)| {
                names.iter().position(|n| n == name).unwrap_or(usize::MAX)
            });
            for (row, (name, cases)) in groups
                .into_iter()
                .filter(|(project, cases)| {
                    (!matches!(state, "queued" | "building")
                        || r.step_plans_by_project.contains_key(*project))
                        && (state != "error" || !cases.is_empty())
                })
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
                let active = cases
                    .iter()
                    .find(|c| c.result.is_none())
                    .or_else(|| cases.iter().find(|c| c.result.as_deref() == Some("failed")))
                    .or_else(|| cases.last());
                let released = r.project_states.get(name).map(String::as_str);
                let steps = LaneSteps::for_project(
                    r,
                    name,
                    &cases,
                    self.online && state == "running" && released.is_none(),
                    planned,
                );
                let step_count = steps.started;
                let count = if let Some("blocked") = released {
                    status("blocked").0.into()
                } else if steps.total_known || step_count > 0 {
                    steps.counter()
                } else {
                    active.and_then(|c| c.last_step.clone()).unwrap_or_else(|| {
                        if failed > 0 {
                            "失败".into()
                        } else if passed > 0 {
                            format!("{passed}/{planned} 项通过")
                        } else {
                            "未开始".into()
                        }
                    })
                };
                let platform = name.to_owned();
                let phase = if let Some(released) = released {
                    released
                } else if busy && active.is_some_and(|c| c.result.is_none()) {
                    "running"
                } else if failed > 0 {
                    "failed"
                } else if passed > 0 && passed == planned {
                    "passed"
                } else if busy {
                    "running"
                } else {
                    state
                };
                let open = move |s: &RunCard, w: &mut Window, cx: &mut App| {
                    s.target.navigate(
                        Navigation::Page {
                            project: s.target.project.clone(),
                            route: json!({"run":s.id,"platform":platform}),
                        },
                        w,
                        cx,
                    );
                };
                let key = open.clone();
                let os = dashboard::platform_label(&r.platforms, name);
                let line = h_flex()
                    .id(("tl-lane", row))
                    .test_support()
                    .flex_1()
                    .min_w_0()
                    .min_h(px(26.))
                    .gap(px(if narrow { 6. } else { 10. }))
                    .role(Role::Button)
                    .tab_index(0)
                    .aria_label(format!("{os} · 查看报告"))
                    .cursor_pointer()
                    .rounded(px(6.))
                    .hover(|el| el.bg(color(theme::HOVER)))
                    .focus_visible(|b| b.border_1().border_color(color(theme::ACCENT_TEXT)))
                    .child(header_glyph(phase))
                    .child(
                        detail(os)
                            .flex_none()
                            .text_size(px(13.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(color(theme::TEXT)),
                    )
                    .child(detail(self.model(name)).flex_1().min_w_0().truncate())
                    .child(detail(count).flex_none())
                    .on_click(cx.listener(move |s, _, w, cx| open(s, w, cx)))
                    .on_key_down(cx.listener(move |s, e: &gpui_kit::KeyDownEvent, w, cx| {
                        if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                            cx.stop_propagation();
                            key(s, w, cx);
                        }
                    }));
                body = body.child(
                    v_flex()
                        .w_full()
                        .min_w_0()
                        .pt(px(9.))
                        .when(row > 0, |b| {
                            b.border_t_1().border_color(color(theme::LINE_SOFT))
                        })
                        .child(
                            h_flex()
                                .min_w_0()
                                .gap(px(10.))
                                .child(line)
                                .children(self.lane_shots(name, cx)),
                        )
                        .children(self.lights(name, &steps, cx))
                        .children(self.preview(name, cx)),
                );
            }
            body = body.children(self.log_body(w, cx));
            if state == "failed"
                && let Some(case) = r
                    .cases
                    .iter()
                    .find(|c| c.result.as_deref() == Some("failed"))
            {
                body = body.child(self.failure(r, case, cx));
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
            body = body.child(detail(format!(
                "已受理 · {} · 正在同步",
                self.receipt_state
                    .as_deref()
                    .map(|v| status(v).0)
                    .unwrap_or("运行报告")
            )));
        }
        let archived = r.is_some_and(|r| r.run.archived);
        if let Some(r) = r.filter(|r| r.run.archived) {
            body = v_flex()
                .px(px(14.))
                .pt(px(10.))
                .gap(px(8.))
                .child(
                    detail(format!(
                        "{} 项检查 · {} 项通过 · {} 项失败",
                        r.summary.total, r.summary.passed, r.summary.failed
                    ))
                    .text_color(color(theme::TEXT)),
                )
                .child(detail("详细记录已清理，保留当时的结论。"));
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
            .border_t_1()
            .border_color(color(theme::LINE_SOFT))
            .min_h(px(44.))
            .py(px(6.));
        if let Some(r) = r.filter(|r| r.run.purpose.as_deref() == Some("debug")) {
            let total = r.history.len().max(self.history.len());
            let gone = r.history.iter().filter(|h| h.archived).count();
            let title = if gone > 0 {
                if total == gone {
                    format!("调试 {total} 次 · 详情已清理")
                } else {
                    format!("调试 {total} 次 · 可查 {} 份", total - gone)
                }
            } else {
                format!("调试记录 · {total} 次")
            };
            foot = foot.child(
                small_button("tl-history")
                    .ghost()
                    .icon(Lucide::Clock)
                    .label(title)
                    .on_click(cx.listener(|s, _, w, cx| {
                        if let Some(r) = &s.report {
                            replay::history(s.target.clone(), r, &s.history, w, cx)
                        }
                    })),
            );
        }
        if archived && self.online {
            foot = foot.child(
                small_button("tl-card-storage")
                    .outline()
                    .label("存储与清理")
                    .on_click(cx.listener(|card, _, w, cx| {
                        storage::open(card.target.clone(), None, w, cx)
                    })),
            );
        } else if self.online {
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
            if !compact
                && r.is_some_and(|r| {
                    r.run.ended_at.is_some() && r.run.purpose.as_deref() == Some("debug")
                })
                && target.source.storage_status.is_some()
            {
                foot = foot.child(
                    small_button("tl-card-storage")
                        .outline()
                        .label("存储与清理")
                        .on_click(cx.listener(|card, _, w, cx| {
                            storage::open(card.target.clone(), None, w, cx)
                        })),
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
            .when(r.is_none() && self.error.is_none(), |el| {
                // Header, compact activity summary, one lane and footer.
                el.min_h(self.size.height().unwrap_or(px(190.)))
            })
            .when(!self.online && self.error.is_some(), |el| {
                el.border_dashed().bg(gpui_kit::transparent_black())
            })
            .on_children_prepainted(move |children, w, _| {
                if let Some(head) = children.first() {
                    let next = head.size.width <= px(620.);
                    let small = head.size.width <= px(480.);
                    if next != compact || small != narrow {
                        let owner = owner.clone();
                        w.on_next_frame(move |_, cx| {
                            let _ = owner.update(cx, |card, cx| {
                                if card.compact != next || card.narrow != small {
                                    card.narrow = small;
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
            .child(foot.child(div().flex_1()).when(!compact, |row| {
                row.child(
                    detail(if !self.online && self.error.is_some() {
                        "服务恢复后可以重新读取"
                    } else {
                        "回归运行不调用模型"
                    })
                    .text_size(px(11.5))
                    .text_color(color(theme::FAINT)),
                )
            }));
        self.size.slot(
            "tl-run-slot",
            r.is_some(),
            enter(card.into_any_element(), "tl-run-enter"),
        )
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

#[cfg(test)]
mod step_tests {
    use super::*;
    use StepState::*;

    #[cfg(feature = "ui-test")]
    #[gpui_kit::test]
    fn mounted_rows_survive_a_smaller_offscreen_cache(cx: &mut gpui_kit::TestAppContext) {
        use gpui_kit::{VisualTestContext, test::TestWindowExt as _};
        struct Row;
        impl Render for Row {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                div().h(px(24.))
            }
        }
        struct Group(Rc<Cell<usize>>);
        impl Render for Group {
            fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                v_flex().children((0..4).map(|i| {
                    recent(format!("row-{i}"), 2, w, cx, |_, _| {
                        self.0.set(self.0.get() + 1);
                        Row
                    })
                }))
            }
        }
        let count = Rc::new(Cell::new(0));
        let (handle, view) = cx.update(|cx| {
            gpui_kit::init(cx);
            gpui_kit::open_window(Default::default(), cx, |_, cx| {
                cx.new(|_| Group(count.clone()))
            })
            .unwrap()
        });
        let mut window = VisualTestContext::from_window(handle, cx);
        window.run_until_parked();
        window.update(|w, cx| {
            for _ in 0..4 {
                view.update(cx, |_, cx| cx.notify());
                w.render_frame(cx);
            }
            assert_eq!(count.get(), 4, "each mounted row should load exactly once");
            assert_eq!(cx.global::<Recent<Row>>().0.borrow().len(), 2);
        });
    }

    #[test]
    fn measured_height_outlives_view_eviction_but_is_bounded_and_scoped() {
        let mut sizes = CardSizes::default();
        let key = "window-a/project-a/installation-a/receipt";
        sizes
            .for_key(key)
            .0
            .set(Some(gpui_kit::size(px(720.), px(453.))));
        for other in [
            "window-b/project-a/installation-a/receipt",
            "window-a/project-b/installation-a/receipt",
            "window-a/project-a/installation-b/receipt",
            "window-a/project-a/installation-a/other",
        ] {
            assert_eq!(sizes.for_key(other).height(), None);
        }
        for i in 0..32 {
            sizes.for_key(&i.to_string());
        }
        assert_eq!(sizes.for_key(key).height(), Some(px(453.)));
        for i in 0..300 {
            sizes.for_key(&i.to_string());
        }
        assert_eq!(sizes.0.len(), 256);
        assert_eq!(sizes.for_key(key).height(), None);
    }

    fn case(fields: Value) -> Case {
        let mut c = json!({"title":"flow","project":"ios","file":"spec","line":1,"attempts":[]});
        c.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        serde_json::from_value(c).unwrap()
    }

    #[test]
    fn check_activity_is_visual_only_and_stops_with_the_case() {
        let mut c = case(json!({"stepPlanKind":"checks","stepPlan":[
            {"title":"A","state":"passed"},{"title":"B","state":"pending"}
        ]}));
        let lane = LaneSteps::collect(&[&c], true, 1);
        assert_eq!(lane.check_activity, Some(CheckActivity::Cursor(1)));
        assert_eq!(lane.cells, [Passed, Pending]);
        assert_eq!(lane.counter(), "核对 1/2 项");
        c.step_plan[1].state = Passed;
        let restoring = LaneSteps::collect(&[&c], true, 1);
        assert_eq!(restoring.check_activity, None);
        assert_eq!(restoring.counter(), "核对 2/2 项");
        assert_eq!(restoring.cells, [Passed, Passed]);
        c.step_plan[0].state = Pending;
        assert_eq!(
            LaneSteps::collect(&[&c], true, 1).check_activity,
            Some(CheckActivity::Sweep)
        );
        assert_eq!(LaneSteps::collect(&[&c], false, 1).check_activity, None);
        c.result = Some("failed".into());
        assert_eq!(LaneSteps::collect(&[&c], true, 1).check_activity, None);
    }

    #[test]
    fn all_checks_stay_green_while_the_last_operation_is_running() {
        let mut c = case(json!({"stepPlanKind":"checks","stepPlan":
            vec![json!({"title":"check","state":"passed"});12]}));
        c.step_plan[11].state = Pending;
        let checking = LaneSteps::collect(&[&c], true, 1);
        assert_eq!(checking.check_activity, Some(CheckActivity::Cursor(11)));
        c.step_plan[11].state = Passed;
        let live = LaneSteps::collect(&[&c], true, 1);
        assert_eq!(live.check_activity, None);
        assert_eq!(live.cells, [Passed; 12]);
        assert_eq!(live.counter(), "核对 12/12 项");
        assert_eq!(live.links.len(), 12);
        assert!(c.result.is_none());
    }

    #[test]
    fn dynamic_steps_are_not_case_counts_and_interruption_does_not_pulse() {
        let c = case(json!({"stepStates":["passed","skipped","failed","running"]}));
        let lane = LaneSteps::collect(&[&c], true, 1);
        assert_eq!(lane.counter(), "第 4 步");
        assert!(!lane.total_known);
        assert_eq!(lane.cells, [Passed, Skipped, Failed, Running]);
        assert_eq!(
            LaneSteps::collect(&[&c], false, 1).cells,
            [Passed, Skipped, Failed, Pending]
        );
    }

    #[test]
    fn plan_maps_by_step_id_and_keeps_unreached_phases_white() {
        let c = case(json!({"result":"failed","stepPlan":[
            {"title":"购买","stepId":"pay","state":"failed"},
            {"title":"清理","state":"pending"}
        ],"stepStates":["passed","failed","failed"],"trace":[
            {"stepId":"setup","title":"登录"},
            {"stepId":"pay","title":"购买"},
            {"stepId":"check","parentId":"pay","title":"核对","semantic":"assertion"}
        ]}));
        let lane = LaneSteps::collect(&[&c], true, 1);
        assert_eq!(lane.counter(), "第 1 / 2 步");
        assert_eq!(lane.cells, [Failed, Pending]);
        assert_eq!(
            lane.links[0].1,
            Some(operations::row_key(&c, &c.trace[1], 2))
        );
        assert_eq!(lane.links[1], ("清理".into(), None));
    }

    #[test]
    fn independent_devices_keep_their_own_step_counts_and_remaining_cells() {
        let ios = case(json!({"plannedSteps":5,"stepStates":["passed","running"]}));
        let android = case(json!({"plannedSteps":4,"stepStates":["passed","passed","running"]}));
        let lane = LaneSteps::collect(&[&ios], true, 1);
        assert_eq!(lane.counter(), "第 2 / 5 步");
        assert_eq!(lane.cells, [Passed, Running, Pending, Pending, Pending]);
        assert_eq!(
            LaneSteps::collect(&[&android], true, 1).counter(),
            "第 3 / 4 步"
        );
    }

    #[test]
    fn history_uses_latest_attempt_report_order_and_leaves_incomplete_steps_grey() {
        let c = case(json!({"result":"failed","attempts":[
            {"steps":[{"title":"retry","error":"fail"}],"checks":[],"observations":[]},
            {"steps":[{"title":"setup","category":"hook"},{"title":"entry","durationMs":0},
            {"title":"assertion","error":"failure"},{"title":"unknown"}],"checks":[],"observations":[]}
        ]}));
        let lane = LaneSteps::collect(&[&c], false, 1);
        assert_eq!(lane.cells, [Passed, Failed, Pending]);
        let a = c.attempts.last().unwrap();
        assert_eq!(
            lane.cells[a.displayed_step_number(a.failed_step().unwrap()) - 1],
            Failed
        );
    }
}
