//! Additional controls for this plugin's installation card.
use super::*;
use gpui_kit::component::{button::Button, dialog::DialogEntrance};
use gpui_kit::{Div, KeyDownEvent};

fn meta(text: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(11.5))
        .text_color(color(theme::FAINT))
        .child(text.into())
}

/// One project returned by a plugin's declared `projects` tool. Backtick-quoted text is monospace.
#[derive(Clone, Deserialize)]
struct Project {
    root: String,
    name: String,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    detail: String,
    /// What forgetting means for this project, shown in the confirmation.
    #[serde(default)]
    forget: Option<String>,
}
#[derive(Default, Deserialize)]
struct Listing {
    #[serde(default)]
    projects: Vec<Project>,
    #[serde(default)]
    note: Option<String>,
}

pub(super) struct Remembered {
    target: Target,
    listing: Option<Listing>,
    busy: bool,
    error: Option<String>,
    heading: FocusHandle,
}

pub(super) fn panel(service: Service, w: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let target = Target::new(service);
    target.source.projects.as_ref()?;
    let key = format!(
        "plugin-projects-{}-{}",
        target.snapshot.display(),
        target.project.display()
    );
    Some(
        w.use_keyed_state(key, cx, |window, cx| {
            let mut panel = Remembered {
                target,
                listing: None,
                busy: false,
                error: None,
                heading: cx.focus_handle(),
            };
            panel.load(None, window, cx);
            panel
        })
        .into_any_element(),
    )
}

impl Remembered {
    /// Reads the list, after forgetting `forget` first when given.
    fn load(&mut self, forget: Option<Project>, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        let target = self.target.clone();
        cx.spawn_in(window, async move |owner, cx| {
            let notice = forget
                .as_ref()
                .map(|entry| format!("已忘记 {}", entry.name));
            let result = cx
                .background_spawn(async move {
                    let list = target
                        .source
                        .projects
                        .as_deref()
                        .ok_or("插件没有声明项目列表")?;
                    if let Some(entry) = forget {
                        let tool = target
                            .source
                            .forget
                            .as_deref()
                            .ok_or("插件没有提供忘记项目")?;
                        target.call(tool, json!({"root":entry.root}))?;
                    }
                    let data = target.read_tool(list, &json!({}))?;
                    serde_json::from_value::<Listing>(data).map_err(|error| error.to_string())
                })
                .await;
            let _ = owner.update_in(cx, |p, window, cx| {
                p.busy = false;
                match result {
                    Ok(listing) => {
                        if let Some(notice) = notice {
                            window.push_notification(notice, cx);
                        }
                        p.listing = Some(listing);
                        p.error = None;
                    }
                    Err(error) => p.error = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn confirm(&self, project: Project, w: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let plugin = self.target.name.clone();
        let body = project.forget.clone().unwrap_or_else(|| {
            format!(
                "{plugin} 不再沿用 {} 的设置，下次在这个项目里使用时重新识别。",
                project.name
            )
        });
        let title = format!("忘记 {}？", project.name);
        let focus = cx.focus_handle();
        let panel = focus.clone();
        let cancel = cx.focus_handle().tab_index(0);
        let confirm = cx.focus_handle().tab_index(0);
        let heading = self.heading.clone();
        let owner = cx.entity().downgrade();
        let forget = Rc::new(move |window: &mut Window, cx: &mut App| {
            window.close_dialog(cx);
            window.focus(&heading, cx);
            let _ = owner.update(cx, |panel, cx| {
                panel.load(Some(project.clone()), window, cx)
            });
        });
        w.open_dialog(cx, move |dialog, window, _| {
            let click = forget.clone();
            let submit = forget.clone();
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
                        .id("plugin-forget-dialog")
                        .track_focus(&panel)
                        .on_key_down(|e: &KeyDownEvent, window, cx| {
                            if e.keystroke.key == "escape" {
                                cx.stop_propagation();
                                window.close_dialog(cx);
                            }
                        })
                        .gap(px(10.))
                        .child(
                            h_flex()
                                .gap(px(8.))
                                .px(px(18.))
                                .pt(px(18.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(Icon::new(IconName::Shield).size(px(16.)))
                                .child(title.clone()),
                        )
                        .child(
                            div()
                                .mx(px(18.))
                                .text_size(px(12.))
                                .line_height(px(20.))
                                .text_color(color(theme::MUTED))
                                .child(body.clone()),
                        )
                        .child(
                            h_flex()
                                .justify_end()
                                .px(px(18.))
                                .py(px(14.))
                                .gap(px(8.))
                                .border_t_1()
                                .border_color(color(theme::LINE_SOFT))
                                .child(
                                    Button::new("plugin-forget-cancel")
                                        .outline()
                                        .track_focus(&cancel)
                                        .label("取消")
                                        .on_click(|_, w, cx| w.close_dialog(cx)),
                                )
                                .child(
                                    Button::new("plugin-forget-confirm")
                                        .outline()
                                        .bg(theme::alpha(theme::RED, 0.14))
                                        .border_color(theme::alpha(theme::RED, 0.4))
                                        .text_color(color(theme::RED))
                                        .track_focus(&confirm)
                                        .label("忘记")
                                        .on_click(move |_, w, cx| click(w, cx)),
                                ),
                        ),
                )
        });
        w.focus(&focus, cx);
    }
}

/// Text with backtick-quoted parts in the monospace font.
fn rich(text: &str, window: &Window, cx: &App) -> Div {
    let mono = gpui_kit::component::ActiveTheme::theme(cx)
        .mono_font_family
        .clone();
    let mut label = String::new();
    let mut runs = Vec::new();
    for (index, part) in text
        .split('`')
        .enumerate()
        .filter(|(_, part)| !part.is_empty())
    {
        let mut font = window.text_style().font();
        if index % 2 == 1 {
            font.family = mono.clone();
        }
        runs.push(gpui_kit::TextRun {
            len: part.len(),
            font,
            color: color(theme::MUTED),
            background_color: None,
            underline: None,
            strikethrough: None,
        });
        label.push_str(part);
    }
    div()
        .min_w_0()
        .truncate()
        .child(gpui_kit::StyledText::new(label).with_runs(runs))
}

impl Render for Remembered {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let can_forget = self.target.source.forget.is_some();
        let note = self.listing.as_ref().and_then(|l| l.note.clone());
        let mut rows = v_flex()
            .rounded(px(12.))
            .border_1()
            .border_color(color(theme::LINE))
            .overflow_hidden();
        match &self.listing {
            Some(listing) if !listing.projects.is_empty() => {
                for (index, project) in listing.projects.iter().enumerate() {
                    let click = project.clone();
                    let key = project.clone();
                    rows = rows.child(
                        h_flex()
                            .min_h(px(58.))
                            .pl(px(16.))
                            .pr(px(14.))
                            .py(px(11.))
                            .gap(px(12.))
                            .when(index > 0, |r| {
                                r.border_t_1().border_color(color(theme::LINE_SOFT))
                            })
                            .child(
                                h_flex()
                                    .size(px(32.))
                                    .flex_none()
                                    .justify_center()
                                    .rounded(px(9.))
                                    .bg(color(theme::RAISED))
                                    .text_color(color(theme::TEXT_2))
                                    .child(Icon::new(IconName::Folder).size(px(16.))),
                            )
                            .child(
                                v_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .child(
                                        h_flex()
                                            .gap(px(7.))
                                            .flex_wrap()
                                            .text_size(px(13.5))
                                            .text_color(color(theme::TEXT))
                                            .child(project.name.clone())
                                            .when_some(project.tag.clone(), |row, tag| {
                                                row.child(
                                                    h_flex()
                                                        .h(px(19.))
                                                        .px(px(6.))
                                                        .rounded(px(6.))
                                                        .bg(color(theme::RAISED))
                                                        .text_size(px(11.))
                                                        .text_color(color(theme::MUTED))
                                                        .child(tag),
                                                )
                                            }),
                                    )
                                    .child(
                                        rich(&project.detail, window, cx)
                                            .mt(px(3.))
                                            .text_size(px(12.5))
                                            .text_color(color(theme::MUTED)),
                                    ),
                            )
                            .when(can_forget, |row| {
                                row.child(
                                    action(("plugin-forget", index), None, "忘记", false)
                                        .h(px(26.))
                                        .px(px(10.))
                                        .rounded(px(7.))
                                        .text_size(px(12.))
                                        .aria_label(format!("忘记 {}", project.name))
                                        .on_click(cx.listener(move |p, _, w, cx| {
                                            p.confirm(click.clone(), w, cx)
                                        }))
                                        .on_key_down(cx.listener(
                                            move |p, e: &KeyDownEvent, w, cx| {
                                                if matches!(
                                                    e.keystroke.key.as_str(),
                                                    "enter" | "space"
                                                ) {
                                                    cx.stop_propagation();
                                                    p.confirm(key.clone(), w, cx);
                                                }
                                            },
                                        )),
                                )
                            }),
                    );
                }
            }
            Some(_) => {
                rows = rows.child(
                    meta(format!(
                        "还没有记住的项目。在任一项目的对话里用 {}，会自动识别并记住。",
                        self.target.name
                    ))
                    .text_size(px(12.5))
                    .text_color(color(theme::MUTED))
                    .p(px(14.)),
                );
            }
            None if self.error.is_none() => {
                rows = rows.child(meta("正在读取…").p(px(14.)));
            }
            None => {}
        }
        if let Some(error) = &self.error {
            rows = rows.child(meta(error.clone()).text_color(color(theme::RED)).p(px(14.)));
        }
        v_flex()
            .w_full()
            .gap(px(8.))
            .child(
                h_flex()
                    .id("plugin-projects-heading")
                    .track_focus(&self.heading)
                    .gap(px(8.))
                    .flex_wrap()
                    .child(meta("记住的项目"))
                    .when_some(note, |row, note| row.child(meta(note))),
            )
            .child(rows)
    }
}
