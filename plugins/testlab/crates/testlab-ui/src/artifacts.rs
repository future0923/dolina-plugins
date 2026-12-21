use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use gpui_kit::StyledImage as _;
use gpui_kit::component::Sizable as _;
use gpui_kit::component::button::Button;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Artifact {
    pub id: String,
    pub(super) name: String,
    pub(super) content_type: String,
    pub(super) purged: bool,
    #[serde(rename = "expiresAt")]
    expires_at: Option<i64>,
    bytes: u64,
}
impl Artifact {
    pub(super) fn is_image(&self) -> bool {
        self.content_type.starts_with("image/")
    }
}
#[derive(Default)]
pub(super) struct Selection {
    id: String,
    body: Option<Body>,
    focus: Option<FocusHandle>,
}
#[cfg(all(test, feature = "ui-test"))]
impl Selection {
    pub(super) fn image_loaded(&self) -> bool {
        matches!(self.body, Some(Body::Image(_)))
    }
    pub(super) fn current_id(&self) -> &str {
        &self.id
    }
    pub(super) fn preview_focused(&self, w: &Window) -> bool {
        self.focus.as_ref().is_some_and(|f| f.is_focused(w))
    }
}
enum Body {
    Image(Picture),
    Text(String),
    Purged,
    Error(String),
}
struct Picture {
    image: Arc<gpui_kit::Image>,
    width: u32,
    height: u32,
}
fn fit(width: u32, height: u32, available_width: f32, available_height: f32) -> (f32, f32) {
    let scale =
        (available_width.max(1.) / width as f32).min(available_height.max(1.) / height as f32);
    (width as f32 * scale, height as f32 * scale)
}
// The recorder saves a failed assertion once, even when the error also
// propagates to every enclosing step. Follow parent IDs within this attempt,
// never a neighbouring check or a previous retry. Only descend from the
// selected failure: looking down again from an ancestor would cross siblings.
pub(super) fn step_images<'a>(attempt: &'a Attempt, mut step: &'a Step) -> Vec<&'a Artifact> {
    let mut preceding = attempt.steps.as_slice();
    let mut selected = true;
    loop {
        let images: Vec<_> = step.artifacts.iter().filter(|a| a.is_image()).collect();
        if !images.is_empty() {
            return images;
        }
        if selected && step.error.is_some() && !step.step_id.is_empty() {
            let mut family = HashSet::from([step.step_id.as_str()]);
            let mut failures = Vec::new();
            // The event stream records step starts in parent-before-child order.
            for child in &attempt.steps {
                if !child.parent_id.as_deref().is_some_and(|id| family.contains(id)) {
                    continue;
                }
                if !child.step_id.is_empty() {
                    family.insert(child.step_id.as_str());
                }
                if child.error.is_some() {
                    failures.extend(child.artifacts.iter().filter(|a| a.is_image()));
                }
            }
            if !failures.is_empty() {
                return failures;
            }
        }
        selected = false;
        let Some(parent) = step.parent_id.as_deref().filter(|id| !id.is_empty()) else {
            return Vec::new();
        };
        let Some(index) = preceding.iter().position(|s| s.step_id == parent) else {
            return Vec::new();
        };
        step = &preceding[index];
        preceding = &preceding[..index];
    }
}

pub(super) fn visible(page: &Page) -> Vec<&Artifact> {
    let Some((_, _, a, s)) = evidence::selection(page) else {
        return vec![];
    };
    if page.evidence_tab == 1 {
        let mut current: Vec<_> = step_images(a, s)
            .into_iter()
            .chain(a.artifacts.iter().filter(|a| a.is_image()))
            .collect();
        // Keep the initial image scoped to this step. A comparison link must
        // never select another step's screenshot as evidence for this check.
        if page.comparison_parent.is_none() && !current.is_empty() {
            let mut seen: HashSet<_> = current.iter().map(|a| a.id.as_str()).collect();
            current.extend(
                a.steps
                    .iter()
                    .flat_map(|step| &step.artifacts)
                    .filter(|a| a.is_image() && seen.insert(&a.id)),
            );
        }
        return current;
    }
    s.artifacts
        .iter()
        .filter(|a| match page.evidence_tab {
            3 => a.content_type == "text/plain",
            _ => false,
        })
        .collect()
}
fn decode(data: Value) -> Result<Body, String> {
    if data["purged"] == true {
        return Ok(Body::Purged);
    }
    let encoded = data["body"]
        .as_str()
        .filter(|s| s.len() <= 2800000)
        .ok_or("附件内容不可用")?;
    let bytes = STANDARD.decode(encoded).map_err(|e| e.to_string())?;
    if data["contentType"] == "text/plain" {
        return Ok(Body::Text(String::from_utf8_lossy(&bytes).into_owned()));
    }
    let reader = image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let format = match reader.format() {
        Some(image::ImageFormat::Png) => gpui_kit::ImageFormat::Png,
        Some(image::ImageFormat::Jpeg) => gpui_kit::ImageFormat::Jpeg,
        _ => return Err("图片格式不受支持".into()),
    };
    let (w, h) = reader.into_dimensions().map_err(|e| e.to_string())?;
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > 32_000_000 {
        return Err("截图尺寸超出限制".into());
    }
    Ok(Body::Image(Picture {
        image: Arc::new(gpui_kit::Image::from_bytes(format, bytes)),
        width: w,
        height: h,
    }))
}
pub(super) fn image_attachment(data: Value, name: String) -> Result<Option<File>, String> {
    match decode(data)? {
        Body::Image(picture) => Ok(Some(File::Image(
            gpui_kit::Image::from_bytes(picture.image.format, picture.image.bytes.clone()),
            name,
        ))),
        Body::Purged => Ok(None),
        _ => Err("报告附件不是截图".into()),
    }
}
impl Dashboard {
    pub(super) fn read_test_artifact(
        &mut self,
        id: String,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(open) = self.plugin_surface.open.as_mut() else {
            return;
        };
        let target = &open.target;
        let Some(page) = open.reports.as_mut() else {
            return;
        };
        let Some(meta) = visible(page).into_iter().find(|a| a.id == id) else {
            return;
        };
        let purged = meta.purged;
        if !purged && page.artifact.id == id && !matches!(page.artifact.body, Some(Body::Error(_)))
        {
            return;
        }
        page.artifact = Selection {
            id: id.clone(),
            body: purged.then_some(Body::Purged),
            focus: page
                .artifact
                .focus
                .take()
                .or_else(|| Some(cx.focus_handle().tab_index(0))),
        };
        if purged {
            return;
        }
        let Some(method) = target.source.artifact.clone() else {
            page.artifact.body = Some(Body::Error("插件未提供附件读取工具".into()));
            return;
        };
        let Some(run) = page.report.as_ref().map(|r| r.run.run_id.clone()) else {
            return;
        };
        let slot = open.slot.clone();
        let target = target.clone();
        let requested = id.clone();
        let requested_run = run.clone();
        cx.spawn_in(w, async move |ws, cx| {
            let result = cx
                .background_spawn(async move {
                    decode(target.read_tool(&method, &json!({"runId":run,"id":requested}))?)
                })
                .await;
            let _ = ws.update(cx, |ws, cx| {
                if let Some(p) = ws
                    .plugin_surface
                    .open
                    .as_mut()
                    .filter(|o| Arc::ptr_eq(&slot, &o.slot))
                    .and_then(|o| o.reports.as_mut())
                    .filter(|p| p.artifact.id == id && p.requested.as_ref() == Some(&requested_run))
                {
                    p.artifact.body = Some(result.unwrap_or_else(Body::Error));
                    cx.notify();
                }
            });
        })
        .detach();
    }
}
fn captured_step<'a>(attempt: &'a Attempt, selected: &'a Step, id: &str) -> &'a Step {
    if step_images(attempt, selected).iter().any(|a| a.id == id) {
        selected
    } else {
        attempt
            .steps
            .iter()
            .find(|s| s.artifacts.iter().any(|a| a.id == id))
            .unwrap_or(selected)
    }
}

fn field(label: &'static str, text: String, mono: bool, cx: &App) -> gpui_kit::Div {
    h_flex()
        .items_start()
        .gap(px(10.))
        .child(
            detail(label)
                .text_color(color(theme::FAINT))
                .w(px(72.))
                .flex_none(),
        )
        .child(
            detail(text)
                .flex_1()
                .text_color(color(theme::TEXT_2))
                .text_size(px(12.5))
                .when(mono, |d| d.font_family(theme::mono(cx)).text_size(px(11.5))),
        )
}

fn save_original(
    image: Arc<gpui_kit::Image>,
    name: &str,
    directory: &Path,
    w: &mut Window,
    cx: &mut App,
) {
    let extension = if matches!(image.format, gpui_kit::ImageFormat::Jpeg) {
        "jpg"
    } else {
        "png"
    };
    let stem = Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("截图")
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | ' '))
        .take(64)
        .collect::<String>();
    let file = format!(
        "{}.{}",
        if stem.trim().is_empty() {
            "截图"
        } else {
            &stem
        },
        extension
    );
    let picker = cx.prompt_for_new_path(directory, Some(&file));
    w.spawn(cx, async move |cx| {
        let result = match picker.await {
            Ok(Ok(Some(path))) => cx
                .background_executor()
                .spawn(async move {
                    use std::io::Write;
                    let mut tmp = tempfile::NamedTempFile::new_in(
                        path.parent().ok_or(std::io::ErrorKind::InvalidInput)?,
                    )?;
                    tmp.write_all(&image.bytes)?;
                    tmp.persist(path)?;
                    Ok::<_, std::io::Error>(())
                })
                .await
                .map_err(|e| e.to_string()),
            Ok(Err(e)) => Err(e.to_string()),
            _ => return,
        };
        let _ = cx.update(|w, cx| {
            w.push_notification(result.err().unwrap_or_else(|| "原图已保存".to_owned()), cx)
        });
    })
    .detach();
}

fn cycle(page: &Page, key: &str) -> Option<String> {
    let media = visible(page);
    if media.len() < 2 {
        return None;
    }
    let at = media.iter().position(|a| a.id == page.artifact.id)?;
    let offset = match key {
        "right" => 1,
        "left" => media.len() - 1,
        _ => return None,
    };
    Some(media[(at + offset) % media.len()].id.clone())
}

fn ask_image(ws: &Dashboard, w: &mut Window, cx: &mut App) {
    let Some(open) = &ws.plugin_surface.open else {
        return;
    };
    let Some(page) = &open.reports else { return };
    let Some((report, _, attempt, selected)) = evidence::selection(page) else {
        return;
    };
    let Some(Body::Image(picture)) = &page.artifact.body else {
        return;
    };
    let Some(meta) = visible(page).into_iter().find(|a| a.id == page.artifact.id) else {
        return;
    };
    let step = captured_step(attempt, selected, &meta.id);
    let Some(reference) = evidence::image_reference(page, &open.target, step, &meta.id, &meta.name)
    else {
        return;
    };
    let file = File::Image(
        gpui_kit::Image::from_bytes(picture.image.format, picture.image.bytes.clone()),
        meta.name.clone(),
    );
    let draft = Navigation::Draft {
        source: report.source_conversation,
        files: vec![file, reference],
        text: "帮我对照截图分析这一步的结果。".into(),
    };
    w.close_dialog(cx);
    open.target.navigate(draft, w, cx);
}

fn lightbox(
    open: &OpenPage,
    owner: WeakEntity<Dashboard>,
    w: &Window,
    cx: &App,
) -> Option<AnyElement> {
    let page = open.reports.as_ref()?;
    let (report, case, attempt, selected) = evidence::selection(page)?;
    let media = visible(page);
    let at = media.iter().position(|a| a.id == page.artifact.id)?;
    let meta = media[at];
    let step = captured_step(attempt, selected, &meta.id);
    let recorded = page.comparison_parent.is_some() && media.len() == 1;
    let viewport = w.viewport_size();
    let narrow = viewport.width < px(660.);
    let width = (f32::from(viewport.width) - 48.).clamp(120., 860.);
    let max_width = (f32::from(viewport.width) * 0.5).min(380.).min(width - 58.);
    let max_height = f32::from(viewport.height)
        - 110.
        - if narrow {
            if recorded { 114. } else { 226. }
        } else {
            0.
        };
    let mut row = if narrow {
        v_flex().items_center()
    } else {
        h_flex().items_start()
    };
    row = row.gap(px(if narrow { 12. } else { 28. })).w_full();
    let mut side = v_flex()
        .gap(px(16.))
        .min_w_0()
        .when(!narrow, |d| d.flex_1())
        .when(narrow, |d| d.w_full());
    let mut foot = h_flex().flex_wrap().items_center().gap(px(8.)).mt_auto();
    let short_id = report.run.run_id.chars().take(8).collect::<String>();
    let heading = h_flex()
        .gap(px(8.))
        .text_size(px(15.))
        .font_weight(FontWeight::SEMIBOLD);
    let Some(Body::Image(picture)) = &page.artifact.body else {
        return Some(match &page.artifact.body {
            Some(Body::Error(e)) => evidence::notice(Lucide::TriangleAlert, e),
            Some(Body::Purged) => notice_purged(true, meta.expires_at),
            _ => detail("正在读取附件…").into_any_element(),
        });
    };
    let (width, height) = fit(picture.width, picture.height, max_width, max_height);
    let preview = div()
        .id("tl-zoom-image")
        .test_support()
        .w(px(width))
        .h(px(height))
        .flex_none()
        .child(
            gpui_kit::img(picture.image.clone())
                .size_full()
                .object_fit(gpui_kit::ObjectFit::Contain),
        );
    if !narrow {
        side = side.min_h(px(height));
    }
    if recorded {
        side = side
            .child(heading.child(step.label().to_owned()))
            .child(detail(short_id).font_family(theme::mono(cx)));
        foot = foot.child(
            Button::new("tl-zoom-close")
                .outline()
                .small()
                .label("关闭")
                .on_click(|_, w, cx| w.close_dialog(cx)),
        );
    } else {
        let platform = dashboard::platform_label(&report.platforms, &case.project);
        let device = case.device_label.as_deref().unwrap_or(&platform);
        let mut fields = v_flex()
            .gap(px(6.))
            .child(field("运行", format!("{short_id} · {platform}"), true, cx))
            .child(field("用例", case.title.clone(), false, cx))
            .child(field(
                "设备",
                format!("{device} · {} × {}", picture.width, picture.height),
                false,
                cx,
            ));
        if let Some(check) = evidence::step_checks(attempt, step).first() {
            fields = fields
                .child(field("期望", value(&check["expected"]), true, cx))
                .child(field("实际", value(&check["actual"]), true, cx));
        }
        side = side
            .child(
                heading
                    .child(Icon::new(Lucide::Image).size(px(15.)))
                    .child(meta.name.clone())
                    .child(
                        detail(format!("{}/{}", at + 1, media.len())).font_family(theme::mono(cx)),
                    ),
            )
            .child(fields);
        let path = open.target.project.clone();
        let image = picture.image.clone();
        let name = meta.name.clone();
        foot = foot
            .child(
                Button::new("tl-zoom-save")
                    .outline()
                    .small()
                    .icon(Lucide::Download)
                    .label("保存原图")
                    .on_click(move |_, w, cx| save_original(image.clone(), &name, &path, w, cx)),
            )
            .child(
                Button::new("tl-zoom-ask")
                    .outline()
                    .small()
                    .icon(Lucide::MessageSquare)
                    .label("问 Agent")
                    .on_click(move |_, w, cx| {
                        let _ = owner.update(cx, |ws, cx| ask_image(ws, w, cx));
                    }),
            )
            .child(
                detail(if media.len() > 1 {
                    "←→ 切换 · Esc 关闭"
                } else {
                    "Esc 关闭"
                })
                .ml_auto()
                .text_color(color(theme::FAINT)),
            );
    }
    Some(
        row.child(preview)
            .child(side.child(foot))
            .into_any_element(),
    )
}

pub(super) fn zoom(page: &Page, w: &mut Window, cx: &mut Context<Dashboard>) {
    if !matches!(page.artifact.body, Some(Body::Image(_))) {
        return;
    }
    if let Some(focus) = &page.artifact.focus {
        w.focus(focus, cx);
    }
    let focus = cx.focus_handle();
    let panel = focus.clone();
    let owner = cx.weak_entity();
    w.open_dialog(cx, move |dialog, w, cx| {
        let body = owner.upgrade().and_then(|view| {
            lightbox(
                view.read(cx).plugin_surface.open.as_ref()?,
                owner.clone(),
                w,
                cx,
            )
        });
        let target = owner.clone();
        let content = div()
            .id("tl-image-dialog")
            .test_support()
            .track_focus(&panel)
            .on_key_down(move |event: &gpui_kit::KeyDownEvent, w, cx| {
                let key = event.keystroke.key.as_str();
                if key == "escape" {
                    cx.stop_propagation();
                    w.close_dialog(cx);
                    return;
                }
                if !matches!(key, "left" | "right") {
                    return;
                }
                cx.stop_propagation();
                let _ = target.update(cx, |ws, cx| {
                    if let Some(id) = ws
                        .plugin_surface
                        .open
                        .as_ref()
                        .and_then(|p| p.reports.as_ref())
                        .and_then(|p| cycle(p, key))
                    {
                        ws.test_report_select(Select::Artifact(id), w, cx);
                    }
                });
            })
            .children(body);
        dialog
            .centered()
            .close_button(false)
            .on_ok(|_, _, _| false)
            .width(
                (w.viewport_size().width - px(48.))
                    .min(px(860.))
                    .max(px(120.)),
            )
            .px(px(28.))
            .py(px(26.))
            .rounded(px(18.))
            .child(content)
    });
    w.focus(&focus, cx);
}

#[derive(Default)]
struct Magnifier {
    over: bool,
    start: f32,
    changed: Option<Instant>,
}
impl Magnifier {
    fn opacity(&self) -> f32 {
        let progress = self
            .changed
            .map_or(1., |t| (t.elapsed().as_secs_f32() / 0.15).min(1.));
        let target = if self.over { 1. } else { 0. };
        self.start + (target - self.start) * theme::ease(progress, [0.25, 0.1, 0.25, 1.])
    }
}
fn zoom_affordance(
    stage: gpui_kit::Stateful<gpui_kit::Div>,
    window: &mut Window,
    cx: &mut Context<Dashboard>,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let hover = window.use_keyed_state("tl-image-hover", cx, |_, _| Magnifier::default());
    let state = hover.read(cx);
    let opacity = if cx.reduce_motion() {
        if state.over { 1. } else { 0. }
    } else {
        if state
            .changed
            .is_some_and(|t| t.elapsed() < Duration::from_millis(150))
        {
            window.request_animation_frame();
        }
        state.opacity()
    };
    let icon = h_flex()
        .absolute()
        .top(px(8.))
        .right(px(8.))
        .justify_center()
        .size(px(28.))
        .rounded(px(8.))
        .bg(color(theme::RAISED))
        .border_1()
        .border_color(color(theme::LINE))
        .text_color(color(theme::MUTED))
        .opacity(opacity)
        .child(Icon::new(Lucide::Search).size(px(13.)));
    stage.child(icon).on_hover(move |over, _, cx| {
        hover.update(cx, |state, cx| {
            if state.over != *over {
                state.start = state.opacity();
                state.over = *over;
                state.changed = Some(Instant::now());
                cx.notify();
            }
        })
    })
}
pub(super) fn view(
    page: &Page,
    narrow: bool,
    window: &mut Window,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let media = visible(page);
    let shot = page.evidence_tab == 1;
    if media.is_empty() {
        return evidence::notice(
            Lucide::Image,
            if shot {
                "这一步没有截图"
            } else {
                "这一步没有日志"
            },
        );
    }
    let a = media
        .iter()
        .find(|a| a.id == page.artifact.id)
        .copied()
        .unwrap_or(media[0]);
    if shot
        && !a.purged
        && page.artifact.id == a.id
        && let Some(Body::Image(image)) = &page.artifact.body
        && let Some((report, case, attempt, selected)) = evidence::selection(page)
    {
        let recorded = page.comparison_parent.is_some() && media.len() == 1;
        let step = captured_step(attempt, selected, &a.id);
        let stage = h_flex()
            .id(if recorded {
                "tl-recorded-shot"
            } else {
                "tl-shot-zoom"
            })
            .when_some(page.artifact.focus.as_ref(), |el, f| el.track_focus(f))
            .justify_center()
            .relative()
            .rounded(px(12.))
            .flex_none()
            .max_w_full()
            .border_1()
            .border_color(color(theme::LINE_SOFT))
            .bg(color(theme::FIELD))
            .px(px(22.))
            .py(px(16.))
            .aria_label(format!("放大{}", a.name))
            .child(
                gpui_kit::img(image.image.clone())
                    .w(px(220.))
                    .max_w_full()
                    .rounded(px(10.))
                    .object_fit(gpui_kit::ObjectFit::Contain),
            );
        let stage = if recorded {
            stage
        } else {
            zoom_affordance(stage, window, cx)
        };
        let preview = trigger(stage, Select::Zoom, cx);
        let mut meta = v_flex()
            .gap(px(6.))
            .min_w_0()
            .when(!narrow, |el| el.flex_1())
            .when(narrow, |el| el.w_full())
            .child(field("截图", a.name.clone(), false, cx));
        if recorded {
            meta = meta.child(field(
                "运行",
                report.run.run_id.chars().take(8).collect(),
                true,
                cx,
            ));
        } else {
            let platform = dashboard::platform_label(&report.platforms, &case.project);
            let device = case.device_label.as_deref().unwrap_or(&platform);
            meta = meta.child(field(
                "设备",
                format!("{device} · {} × {}", image.width, image.height),
                false,
                cx,
            ));
        }
        for check in evidence::step_checks(attempt, step) {
            meta = meta
                .child(field("期望", value(&check["expected"]), true, cx))
                .child(field("实际", value(&check["actual"]), true, cx));
        }
        if media.len() > 1 {
            meta = meta
                .child(field(
                    "本用例",
                    format!("{} 张截图 · ←→ 切换", media.len()),
                    false,
                    cx,
                ))
                .child(
                    h_flex()
                        .flex_wrap()
                        .gap(px(8.))
                        .children(media.iter().enumerate().map(|(i, a)| {
                            pill(
                                format!("tl-film-{i}"),
                                a.name.clone(),
                                a.id == page.artifact.id,
                                Select::Artifact(a.id.clone()),
                                cx,
                            )
                        })),
                );
        }
        return if narrow {
            v_flex().items_center()
        } else {
            h_flex().items_start()
        }
        .id("tl-image-panel")
        .on_key_down(cx.listener(|ws, event: &gpui_kit::KeyDownEvent, w, cx| {
            if let Some(id) = ws
                .plugin_surface
                .open
                .as_ref()
                .and_then(|p| p.reports.as_ref())
                .and_then(|p| cycle(p, &event.keystroke.key))
            {
                cx.stop_propagation();
                ws.test_report_select(Select::Artifact(id), w, cx);
            }
        }))
        .gap(px(20.))
        .child(preview)
        .child(meta)
        .into_any_element();
    }
    let body = if a.purged {
        notice_purged(shot, a.expires_at)
    } else {
        match page
            .artifact
            .body
            .as_ref()
            .filter(|_| page.artifact.id == a.id)
        {
            Some(Body::Text(text)) => detail(text.clone())
                .font_family(theme::mono(cx))
                .into_any_element(),
            Some(Body::Purged) => notice_purged(shot, a.expires_at),
            Some(Body::Error(e)) => evidence::notice(Lucide::TriangleAlert, e),
            _ if shot => h_flex()
                .w_full()
                .h(px(260.))
                .justify_center()
                .child(detail("正在读取附件…"))
                .into_any_element(),
            _ => detail("正在读取附件…").into_any_element(),
        }
    };
    let purged =
        a.purged || (page.artifact.id == a.id && matches!(page.artifact.body, Some(Body::Purged)));
    if purged && media.len() == 1 {
        return body;
    }
    v_flex()
        .gap(px(9.))
        .child(body)
        .child(detail(format!(
            "{} · {} KB",
            a.name,
            a.bytes.div_ceil(1024)
        )))
        .child(
            h_flex()
                .flex_wrap()
                .gap(px(6.))
                .children(media.iter().enumerate().map(|(i, a)| {
                    pill(
                        format!("tl-film-{i}"),
                        a.name.clone(),
                        a.id == page.artifact.id,
                        Select::Artifact(a.id.clone()),
                        cx,
                    )
                })),
        )
        .into_any_element()
}
fn notice_purged(shot: bool, expires: Option<i64>) -> AnyElement {
    let expired = expires
        .filter(|ms| *ms <= chrono::Utc::now().timestamp_millis())
        .and_then(chrono::DateTime::from_timestamp_millis);
    let retention = expired.map_or_else(
        || "附件保留 14 天。".to_owned(),
        |at| {
            format!(
                "附件保留 14 天，已于 {} 到期。",
                at.with_timezone(&chrono::Local).format("%m-%d")
            )
        },
    );
    h_flex()
        .items_start()
        .gap(px(10.))
        .px(px(16.))
        .py(px(14.))
        .rounded(px(10.))
        .border_1()
        .border_dashed()
        .border_color(color(theme::LINE))
        .child(
            Icon::new(Lucide::Archive)
                .size(px(14.))
                .mt(px(2.))
                .text_color(color(theme::FAINT)),
        )
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(2.))
                .child(
                    div()
                        .text_size(px(13.))
                        .font_weight(FontWeight::MEDIUM)
                        .child(if shot {
                            "截图已按保留策略清理"
                        } else {
                            "日志已按保留策略清理"
                        }),
                )
                .child(
                    detail(format!("{retention}结论、期望和实际值仍在「对比」里。"))
                        .text_size(px(12.5))
                        .line_height(px(20.)),
                ),
        )
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lightbox_never_stretches_or_clips_the_photo() {
        for (vw, vh) in [(1440_f32, 900_f32), (950., 760.), (480., 640.)] {
            for (w, h) in [(1206, 2622), (1080, 2400), (2400, 1080)] {
                let (fw, fh) = fit(w, h, (vw * 0.5).min(380.), vh - 110.);
                assert!(fw <= (vw * 0.5).min(380.) + 0.01);
                assert!(fh <= vh - 110. + 0.01);
                assert!((fw / fh - w as f32 / h as f32).abs() < 0.0001);
            }
        }
    }
    #[test]
    fn failed_steps_share_their_own_nested_failure_image_only() {
        let shot = |id: &str| json!({"id":id, "name":id, "contentType":"image/png", "purged":false, "bytes":1});
        let attempt: Attempt = serde_json::from_value(json!({
            "checks": [], "observations": [], "steps": [
                {"stepId":"root","title":"root","artifacts":[shot("outer")]},
                {"stepId":"op","parentId":"root","title":"operation","error":"failure"},
                {"stepId":"pass","parentId":"op","title":"earlier check","artifacts":[shot("before")]},
                {"stepId":"mid","parentId":"op","title":"nested","error":"failure"},
                {"stepId":"fail","parentId":"mid","title":"check","error":"failure","artifacts":[shot("failure")]},
                {"stepId":"sibling","parentId":"op","title":"other check"},
                {"stepId":"separate","title":"unrelated","error":"failure","artifacts":[shot("different")]},
                {"stepId":"orphan","title":"missing","error":"failure","parentId":"missing"}
            ]
        })).unwrap();
        for (index, expected) in [(0, "outer"), (1, "failure"), (2, "before"), (3, "failure"), (4, "failure"), (5, "outer"), (6, "different")] {
            let images = step_images(&attempt, &attempt.steps[index]);
            assert_eq!(images.len(), 1);
            assert_eq!(images[0].id, expected);
        }
        assert!(step_images(&attempt, &attempt.steps[7]).is_empty());
    }

    #[test]
    fn screenshot_follows_the_selected_check_scope() {
        let shot = |id: &str| json!({"id":id, "name":id, "contentType":"image/png", "purged":false, "bytes":1});
        let attempt: Attempt = serde_json::from_value(json!({
            "checks": [], "observations": [], "steps": [
                {"stepId":"cart", "title":"cart", "artifacts":[shot("cart-image")]},
                {"stepId":"checkout", "title":"checkout", "artifacts":[shot("checkout-image")]},
                {"stepId":"coupon", "parentId":"checkout", "title":"coupon"},
                {"stepId":"inline", "parentId":"checkout", "title":"inline", "artifacts":[shot("own-image")]},
                {"stepId":"missing", "parentId":"unknown", "title":"missing"}
            ]
        })).unwrap();
        assert_eq!(
            step_images(&attempt, &attempt.steps[2])[0].id,
            "checkout-image"
        );
        assert_eq!(step_images(&attempt, &attempt.steps[3])[0].id, "own-image");
        assert!(step_images(&attempt, &attempt.steps[4]).is_empty());
    }
}
