use super::*;

use gpui_kit::component::button::Button;

fn xml(text: &str) -> String {
    text.chars()
        .filter(|c| {
            matches!(c, '\t' | '\n' | '\r') || *c >= ' ' && !matches!(*c, '\u{fffe}' | '\u{ffff}')
        })
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn junit(report: &Report) -> String {
    use std::fmt::Write;
    let mut out = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<testsuite name=\"{}\" tests=\"{}\" failures=\"{}\" errors=\"{}\">\n",
        xml(&report.run.title),
        report.cases.len() + report.errors.len(),
        report.summary.failed,
        report.errors.len()
    );
    for case in &report.cases {
        let attempt = case.attempts.last();
        let elapsed = attempt.and_then(|a| a.duration_ms).unwrap_or(0) as f64 / 1000.;
        let _ = write!(
            out,
            "  <testcase classname=\"{}\" name=\"{}\" time=\"{elapsed:.3}\">",
            xml(&case.project),
            xml(&case.title)
        );
        match case.result.as_deref() {
            Some("failed") => {
                let err = attempt
                    .and_then(|a| a.error.as_deref())
                    .unwrap_or("断言失败");
                let _ = write!(out, "<failure>{}</failure>", xml(&plain_error(err)));
            }
            Some("passed" | "flaky") => {}
            _ => out.push_str("<skipped/>"),
        }
        out.push_str("</testcase>\n");
    }
    for error in &report.errors {
        let _ = writeln!(
            out,
            "  <testcase name=\"运行器\"><error>{}</error></testcase>",
            xml(&plain_error(error))
        );
    }
    out.push_str("</testsuite>\n");
    out
}

pub(super) fn open(ws: &mut Dashboard, w: &mut Window, cx: &mut Context<Dashboard>) {
    let Some(page) = ws.plugin_surface.open.as_ref() else {
        return;
    };
    let target = &page.target;
    let Some((state, r)) = page
        .reports
        .as_ref()
        .and_then(|p| Some((p, p.report.as_ref()?)))
    else {
        return;
    };
    let target = target.clone();
    let id = r.run.run_id.clone();
    let uri = format!("{}://{id}", target.scheme());
    let text = uri.clone();
    let suggested = format!(
        "{}-{}.xml",
        target.scheme(),
        id.chars().take(12).collect::<String>()
    );
    let project = target.project.clone();
    let log = if r.build_log.is_empty() {
        r.errors
            .iter()
            .map(|e| plain_error(e))
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        r.build_log.clone()
    };
    let mut lines = vec![
        Line::Item(
            Item::new("复制引用", Lucide::Copy, move |_, _, cx| {
                cx.write_to_clipboard(ClipboardItem::new_string(text.clone()))
            })
            .note(Some(uri)),
        ),
        Line::Item(Item::new(
            "导出 JUnit 结果",
            Lucide::Download,
            move |ws, w, cx| {
                let Some(r) = ws
                    .plugin_surface
                    .open
                    .as_ref()
                    .and_then(|p| p.reports.as_ref()?.report.as_ref())
                else {
                    return;
                };
                let output = junit(r);
                let picker = cx.prompt_for_new_path(&project, Some(&suggested));
                w.spawn(cx, async move |cx| {
                    let error = match picker.await {
                        Ok(Ok(Some(path))) => cx
                            .background_executor()
                            .spawn(async move {
                                use std::io::Write;
                                let mut tmp = tempfile::NamedTempFile::new_in(
                                    path.parent().ok_or(std::io::ErrorKind::InvalidInput)?,
                                )?;
                                tmp.write_all(output.as_bytes())?;
                                tmp.persist(path)?;
                                Ok::<_, std::io::Error>(())
                            })
                            .await
                            .err()
                            .map(|e| e.to_string()),
                        Ok(Err(e)) => Some(e.to_string()),
                        _ => None,
                    };
                    if let Some(err) = error {
                        let _ = cx.update(|w, cx| w.push_notification(err, cx));
                    }
                })
                .detach();
            },
        )),
        Line::Item(Item::new(
            "构建日志",
            Lucide::FileText,
            move |_, w, cx| {
                let log = if log.is_empty() {
                    "这次运行没有记录构建输出。".to_owned()
                } else {
                    log.clone()
                };
                let focus = cx.focus_handle();
                let panel = focus.clone();
                w.open_dialog(cx, move |d, w, cx| {
                    d.centered()
                        .title("构建日志")
                        .width(px(680.).min(w.viewport_size().width - px(36.)))
                        .child(
                            div()
                                .id("tl-build-output")
                                .track_focus(&panel)
                                .max_h(w.viewport_size().height * 0.6)
                                .overflow_y_scroll()
                                .font_family(theme::mono(cx))
                                .text_size(px(12.))
                                .child(log.clone()),
                        )
                });
                w.focus(&focus, cx);
            },
        )),
    ];
    if target.source.purge.is_some() && r.run.ended_at.is_some() && !r.run.kept {
        lines.push(Line::Rule);
        lines.push(Line::Item(
            Item::new(
                "删除这次的附件…",
                Lucide::Trash,
                move |_, w, cx| confirm(cx.weak_entity(), target.clone(), id.clone(), w, cx),
            )
            .note(Some("截图、录屏和日志，结论保留")),
        ));
    }
    let anchor = state.more_anchor.bounds();
    ws.host
        .menu
        .open(lines, "更多操作", None, MenuPlace::Below(anchor), w, cx);
}

fn confirm(owner: WeakEntity<Dashboard>, target: Target, id: String, w: &mut Window, cx: &mut App) {
    let focus = cx.focus_handle();
    let panel = focus.clone();
    let confirm = cx.focus_handle().tab_index(0);
    let cancel = cx.focus_handle().tab_index(0);
    let submit = Rc::new(move |w: &mut Window, cx: &mut App| {
        w.close_dialog(cx);
        let (t, id, owner) = (target.clone(), id.clone(), owner.clone());
        w.spawn(cx, async move |cx| {
            let task = t.clone();
            let run = id.clone();
            let result = cx
                .background_executor()
                .spawn(async move {
                    task.call(
                        task.source.purge.as_deref().ok_or("插件不支持删除附件")?,
                        json!({"runId":run}),
                    )
                    .map(|_| ())
                })
                .await;
            let _ = cx.update(|w, cx| match result {
                Err(e) => w.push_notification(e, cx),
                Ok(()) => {
                    let _ = owner.update(cx, |ws, cx| {
                        if ws.plugin_surface.open.as_ref().is_some_and(|p| {
                            p.target == t
                                && p.reports
                                    .as_ref()
                                    .is_some_and(|p| p.requested.as_ref() == Some(&id))
                        }) {
                            ws.load_test_reports(Some(id), w, cx);
                        }
                    });
                }
            });
        })
        .detach();
    });
    w.open_dialog(cx, move |d, _, _| {
        let (click, enter, ok, back) = (
            submit.clone(),
            submit.clone(),
            confirm.clone(),
            cancel.clone(),
        );
        d.centered()
            .title("删除这次运行的附件？")
            .on_ok(move |_, w, cx| {
                if ok.is_focused(w) {
                    enter(w, cx);
                } else if back.is_focused(w) {
                    w.close_dialog(cx);
                }
                false
            })
            .child(
                v_flex()
                    .id("tl-purge-panel")
                    .track_focus(&panel)
                    .on_key_down(dismiss_panel)
                    .gap(px(14.))
                    .child(detail(
                        "截图、录屏、构建输出和独立 HTML 报告将被删除，步骤和断言结论保留。",
                    ))
                    .child(
                        h_flex()
                            .justify_end()
                            .gap(px(8.))
                            .child(
                                Button::new("tl-purge-cancel")
                                    .track_focus(&cancel)
                                    .label("取消")
                                    .on_click(|_, w, cx| w.close_dialog(cx)),
                            )
                            .child(
                                Button::new("tl-purge-confirm")
                                    .track_focus(&confirm)
                                    .label("删除附件")
                                    .on_click(move |_, w, cx| click(w, cx)),
                            ),
                    ),
            )
    });
    w.focus(&focus, cx);
}
