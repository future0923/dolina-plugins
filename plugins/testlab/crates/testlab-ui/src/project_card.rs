use super::*;

/// Card data returned by a plugin's declared `inspect` tool and by its `bind` tool.
/// Text wrapped in backticks is drawn in the monospace font.
#[derive(Clone, Deserialize, PartialEq)]
struct Card {
    title: String,
    status: CardStatus,
    #[serde(default)]
    rows: Vec<Row>,
    #[serde(default)]
    dirs: Vec<Dir>,
    #[serde(default)]
    note: String,
    action: Option<CardAction>,
}
#[derive(Clone, Deserialize, PartialEq)]
struct CardStatus {
    text: String,
    tone: String,
}
#[derive(Clone, Deserialize, PartialEq)]
struct Row {
    label: String,
    text: String,
}
#[derive(Clone, Deserialize, PartialEq)]
struct Dir {
    name: String,
    role: String,
    detail: String,
    #[serde(default)]
    muted: bool,
    action: Option<CardAction>,
}
#[derive(Clone, Deserialize, PartialEq)]
struct CardAction {
    kind: String,
    label: String,
    #[serde(default)]
    primary: bool,
    tool: String,
    #[serde(default)]
    arguments: Value,
}

fn card_of(value: &Value) -> Option<Card> {
    serde_json::from_value(value.get("card")?.clone()).ok()
}

// Policy and rendering must agree on the same receipt. Skip preflight, branch
// inventories and method indexes, including when replaying an MCP text envelope.
fn inspection_card(output: &str) -> Option<Card> {
    #[derive(Deserialize)]
    struct Part {
        r#type: String,
        text: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Inspection {
        #[serde(default)]
        is_error: bool,
        card: Option<Card>,
        structured_content: Option<Box<Inspection>>,
        content: Option<Vec<Part>>,
    }
    let reply: Inspection = serde_json::from_str(output).ok()?;
    if reply.is_error {
        return None;
    }
    let data = if let Some(data) = reply.structured_content {
        *data
    } else if let Some(parts) = reply.content {
        let text = parts.into_iter().find(|part| part.r#type == "text")?.text?;
        serde_json::from_str(&text).ok()?
    } else {
        reply
    };
    if data.is_error { None } else { data.card }
}

pub(super) fn can_collapse(output: &str) -> bool {
    inspection_card(output).is_some_and(|card| {
        // A multi-directory project without app sources can already be
        // remembered but still needs the primary directory picker.
        card.status.tone == "done"
            && !card.action.is_some_and(|action| action.primary)
            && card.dirs.iter().all(|dir| dir.action.is_none())
    })
}

pub(super) fn render_card(
    key: String,
    target: Target,
    output: &str,
    w: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    let card = inspection_card(output)?;
    let key = run_card::card_key(&target, "project", &key);
    let editable = card.action.is_some() || card.dirs.iter().any(|dir| dir.action.is_some());
    // A directory picker or binding can outlive the expanded row.
    let key = format!(
        "{:?}:{:p}:{key}",
        w.window_handle().window_id(),
        Arc::as_ptr(&target.backend)
    );
    // A recycled table used to start with a zero width, stacking every
    // directory for one frame even when the wide layout had been measured.
    let geometry = if card.dirs.is_empty() {
        None
    } else {
        Some((
            run_card::CardSize::for_key(&key, cx),
            run_card::CardSize::for_key(&format!("{key}:action"), cx),
        ))
    };
    let create = |_: &mut Window, _: &mut Context<ProjectCard>| ProjectCard {
        target,
        card,
        generation: 0,
        busy: false,
        error: None,
        width: geometry.as_ref().and_then(|(t, _)| t.width()).map_or(0., f32::from),
        act_width: geometry.as_ref().and_then(|(_, a)| a.width()).map_or(0., f32::from),
        geometry,
    };
    if editable {
        return Some(run_card::recent(key, 16, w, cx, create));
    }
    Some(w.use_keyed_state(key, cx, create).into_any_element())
}

struct ProjectCard {
    target: Target,
    card: Card,
    /// Bumped whenever the card data changes, to replay the row fade.
    generation: u32,
    busy: bool,
    error: Option<String>,
    /// Measured outer width of the directory table and of its widest action button.
    width: f32,
    act_width: f32,
    geometry: Option<(run_card::CardSize, run_card::CardSize)>,
}

impl ProjectCard {
    fn replace(&mut self, card: Card) {
        if card != self.card {
            self.act_width = 0.;
            self.card = card;
            self.generation += 1;
        }
    }
    fn run(&mut self, action: CardAction, w: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let target = self.target.clone();
        if !target.active() {
            self.error = Some("插件已停用或服务不可用".into());
            cx.notify();
            return;
        }
        if !matches!(action.kind.as_str(), "pickDirectory" | "call")
            || target.source.bind.as_ref() != Some(&action.tool)
        {
            self.error = Some("插件未声明此项目操作".into());
            cx.notify();
            return;
        }
        if action.kind == "pickDirectory" {
            self.busy = true;
            cx.notify();
            let picker = cx.prompt_for_paths(gpui_kit::PathPromptOptions {
                files: false,
                directories: true,
                multiple: false,
                prompt: Some("选择文件夹".into()),
            });
            cx.spawn_in(w, async move |card, cx| {
                let picked = picker.await;
                let Ok(Ok(Some(paths))) = picked else {
                    let _ = card.update(cx, |state, cx| {
                        state.busy = false;
                        if !matches!(picked, Ok(Ok(None))) {
                            state.error = Some("无法打开目录选择框".into());
                        }
                        cx.notify();
                    });
                    return;
                };
                let Some(directory) = paths.first() else {
                    let _ = card.update(cx, |state, cx| {
                        state.busy = false;
                        cx.notify();
                    });
                    return;
                };
                let mut arguments = action.arguments;
                if !arguments.is_object() {
                    arguments = json!({});
                }
                arguments["directory"] = json!(directory.to_string_lossy());
                let _ =
                    card.update_in(cx, |s, w, cx| s.call(target, action.tool, arguments, w, cx));
            })
            .detach();
        } else {
            self.call(target, action.tool, action.arguments, w, cx);
        }
    }
    fn call(
        &mut self,
        target: Target,
        tool: String,
        arguments: Value,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.busy = true;
        self.error = None;
        cx.notify();
        cx.spawn_in(w, async move |card, cx| {
            let result = cx
                .background_spawn(async move {
                    let response = target.call(&tool, arguments)?;
                    run_card::payload(&response.to_string())
                        .ok_or_else(|| "插件没有返回结果".to_owned())
                })
                .await;
            let _ = card.update_in(cx, |s, w, cx| {
                s.busy = false;
                match result {
                    Ok(value) => {
                        if let Some(fresh) = card_of(&value) {
                            s.replace(fresh);
                        }
                        if let Some(notice) = value["notice"].as_str() {
                            w.push_notification(notice.to_owned(), cx);
                        }
                    }
                    Err(error) => s.error = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
    }
    fn button(
        &self,
        id: impl Into<ElementId>,
        action: &CardAction,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let icon = (action.kind == "pickDirectory").then_some(Lucide::Folder);
        let click = action.clone();
        let key = action.clone();
        super::action(id, icon, action.label.clone(), action.primary)
            .h(px(26.))
            .px(px(10.))
            .rounded(px(7.))
            .text_size(px(12.))
            .when(self.busy, |b| b.opacity(0.5).cursor_default())
            .on_click(cx.listener(move |s, _, w, cx| s.run(click.clone(), w, cx)))
            .on_key_down(cx.listener(move |s, e: &gpui_kit::KeyDownEvent, w, cx| {
                if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                    s.run(key.clone(), w, cx);
                    cx.stop_propagation();
                }
            }))
            .into_any_element()
    }
}

/// Text with backtick-quoted parts drawn in the monospace font one point smaller.
pub(super) fn rich(text: &str, size: f32, tone: theme::Tone, cx: &App) -> gpui_kit::Div {
    let mono = theme::mono(cx);
    let mut line = h_flex()
        .flex_wrap()
        .items_baseline()
        .min_w_0()
        .text_color(color(tone));
    for (index, part) in text.split('`').enumerate() {
        if part.is_empty() {
            continue;
        }
        let segment = div().min_w_0().child(part.to_owned());
        line = line.child(if index % 2 == 1 {
            segment.font_family(mono.clone()).text_size(px(size - 1.))
        } else {
            segment.text_size(px(size))
        });
    }
    line
}

fn fade(element: gpui_kit::Div, key: String, cx: &App) -> AnyElement {
    if cx.reduce_motion() {
        return element.into_any_element();
    }
    element
        .with_animation(key, Animation::new(Duration::from_millis(200)), |el, t| {
            el.opacity(theme::ease(t, [0., 0., 0.58, 1.]))
        })
        .into_any_element()
}

impl Render for ProjectCard {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let card = self.card.clone();
        let generation = self.generation;
        let pending = card.status.tone == "pending";
        let tone = if pending {
            theme::ACCENT_TEXT
        } else {
            theme::GREEN
        };
        let head = h_flex()
            .gap(px(8.))
            .h(px(38.))
            .px(px(14.))
            .border_b_1()
            .border_color(color(theme::LINE_SOFT))
            .text_size(px(13.))
            .child(
                Icon::new(Lucide::Folder)
                    .flex_none()
                    .size(px(13.))
                    .text_color(color(theme::ACCENT_TEXT)),
            )
            .child(
                div()
                    .flex_none()
                    .text_size(px(12.))
                    .text_color(color(theme::FAINT))
                    .child(self.target.name.clone()),
            )
            .child(
                div()
                    .min_w_0()
                    .overflow_hidden()
                    .text_ellipsis()
                    .whitespace_nowrap()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(color(theme::TEXT))
                    .child(card.title.clone()),
            )
            .child(div().flex_1())
            .child(
                h_flex()
                    .flex_none()
                    .gap(px(4.))
                    .text_size(px(12.))
                    .text_color(color(tone))
                    .child(
                        Icon::new(if pending {
                            Lucide::Folder
                        } else {
                            Lucide::Check
                        })
                        .size(px(12.)),
                    )
                    .child(card.status.text.clone()),
            );
        let mut body = v_flex().px(px(14.)).pt(px(12.)).pb(px(6.)).min_w_0();
        if card.dirs.is_empty() {
            let mut list = v_flex().gap(px(7.)).mb(px(8.)).text_size(px(12.5));
            for (index, row) in card.rows.iter().enumerate() {
                let value = fade(
                    rich(&row.text, 12.5, theme::TEXT_2, cx),
                    format!("tl-pj-row-{generation}-{index}"),
                    cx,
                );
                list = list.child(
                    h_flex()
                        .items_start()
                        .gap(px(14.))
                        .child(
                            div()
                                .flex_none()
                                .w(px(64.))
                                .text_color(color(theme::FAINT))
                                .child(row.label.clone()),
                        )
                        .child(div().flex_1().min_w_0().child(value)),
                );
            }
            body = body.child(list);
        } else {
            let compact = self.width <= 562.;
            let has_action = card.dirs.iter().any(|d| d.action.is_some());
            let act = if has_action { self.act_width } else { 0. };
            // Columns of the prototype grid: minmax(112px, .9fr) minmax(0, 1.4fr) minmax(0, 1fr) auto,
            // with 10px row padding, 10px gaps and a 1px border on each side.
            let free = (self.width - 22. - 30. - act).max(0.);
            let name_width = (free * 0.9 / 3.3).max(112.);
            let rest = (free - name_width).max(0.);
            let (role_width, git_width) = (rest * 1.4 / 2.4, rest / 2.4);
            let mut table = v_flex()
                .mb(px(8.))
                .border_1()
                .border_color(color(theme::LINE_SOFT))
                .rounded(px(8.))
                .overflow_hidden()
                .text_size(px(12.5));
            for (index, dir) in card.dirs.iter().enumerate() {
                let name = div()
                    .min_w_0()
                    .font_family(theme::mono(cx))
                    .text_size(px(12.))
                    .text_color(color(theme::TEXT))
                    .child(dir.name.clone());
                let role = rich(&dir.role, 12.5, theme::TEXT_2, cx);
                let git = v_flex().min_w_0().children(dir.detail.lines().map(|line| {
                    if line.starts_with("本地 ") {
                        rich(line, 12., theme::FAINT, cx)
                    } else if dir.detail.contains('\n') {
                        rich(line, 12.5, theme::TEXT_2, cx)
                    } else {
                        rich(line, 12.5, theme::FAINT, cx).flex_nowrap().overflow_hidden().whitespace_nowrap()
                    }
                }));
                let action = dir
                    .action
                    .as_ref()
                    .map(|a| self.button(("tl-pj-pick", index), a, cx));
                let mut row = h_flex()
                    .min_h(px(36.))
                    .px(px(10.))
                    .py(px(5.))
                    .gap(px(10.))
                    .when(index > 0, |r| {
                        r.border_t_1().border_color(color(theme::LINE_SOFT))
                    });
                row = if compact {
                    row.child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap(px(2.))
                            .child(name)
                            .child(role)
                            .child(git),
                    )
                    .children(action.map(|a| div().flex_none().child(a)))
                } else {
                    row.child(name.flex_none().w(px(name_width)))
                        .child(role.flex_none().w(px(role_width)))
                        .child(git.flex_none().w(px(git_width)))
                        .child(match action {
                            Some(a) => div().flex_none().child(a),
                            None => div().flex_none().w(px(act)),
                        })
                };
                let row = if dir.muted && !cx.reduce_motion() {
                    row.with_animation(
                        format!("tl-pj-off-{generation}-{index}"),
                        Animation::new(Duration::from_millis(200)),
                        |el, t| el.opacity(1. - 0.5 * theme::ease(t, [0., 0., 0.58, 1.])),
                    )
                    .into_any_element()
                } else {
                    row.when(dir.muted, |r| r.opacity(0.5)).into_any_element()
                };
                table = table.child(row);
            }
            let owner = cx.entity().downgrade();
            let measured = self.width;
            let geometry = self.geometry.clone();
            let table = div()
                .w_full()
                .child(table)
                .on_children_prepainted(move |tables, w, _| {
                    let Some(width) = tables.first().map(|t| f32::from(t.size.width)) else {
                        return;
                    };
                    if let Some((size, _)) = &geometry { size.record(tables[0].size); }
                    if width <= 0. { return; }
                    if (width - measured).abs() > 0.5 {
                        let owner = owner.clone();
                        w.on_next_frame(move |_, cx| {
                            let _ = owner.update(cx, |card, cx| {
                                card.width = width;
                                cx.notify();
                            });
                        });
                    }
                });
            body = body.child(table);
            if has_action {
                // Measure the widest action button once, so every row reserves the same last column.
                let label = card
                    .dirs
                    .iter()
                    .filter_map(|d| d.action.as_ref())
                    .max_by_key(|a| a.label.chars().count())
                    .map(|a| a.label.clone())
                    .unwrap_or_default();
                let owner = cx.entity().downgrade();
                let geometry = self.geometry.clone();
                let measured = self.act_width;
                body = body.child(
                    div()
                        .absolute()
                        .invisible()
                        .child(
                            super::action("tl-pj-measure", None, label, false)
                                .h(px(26.))
                                .px(px(10.))
                                .text_size(px(12.)),
                        )
                        .on_children_prepainted(move |buttons, w, _| {
                            if let Some(button) = buttons.first() {
                                let width = f32::from(button.size.width);
                                if let Some((_, size)) = &geometry { size.record(button.size); }
                                if width <= 0. || (width - measured).abs() <= 0.5 {
                                    return;
                                }
                                let owner = owner.clone();
                                w.on_next_frame(move |_, cx| {
                                    let _ = owner.update(cx, |card, cx| {
                                        card.act_width = width;
                                        cx.notify();
                                    });
                                });
                            }
                        }),
                );
            }
        }
        if let Some(error) = &self.error {
            body = body.child(
                div()
                    .pb(px(6.))
                    .text_size(px(12.))
                    .text_color(color(theme::RED))
                    .child(error.clone()),
            );
        }
        let mut foot = h_flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .px(px(14.))
            .pt(px(10.))
            .pb(px(12.));
        if let Some(action) = &card.action {
            foot = foot.child(self.button("tl-pj-folder", action, cx));
        }
        foot = foot.child(div().flex_1()).child(
            div()
                .text_size(px(11.5))
                .text_color(color(theme::FAINT))
                .child(card.note.clone()),
        );
        let frame = frame().child(head).child(body).child(foot);
        if cx.reduce_motion() {
            frame.into_any_element()
        } else {
            frame
                .with_animation(
                    "tl-pj-enter",
                    Animation::new(Duration::from_millis(180)),
                    |el, t| el.opacity(theme::ease(t, [0., 0., 0.58, 1.])),
                )
                .into_any_element()
        }
    }
}
