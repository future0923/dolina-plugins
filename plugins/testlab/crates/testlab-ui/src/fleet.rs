use super::*;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use gpui_kit::StyledImage as _;
use gpui_kit::component::{Sizable as _, spinner::Spinner};

pub(crate) fn preview_image<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<Arc<gpui_kit::Image>>, D::Error> {
    let data = Option::<String>::deserialize(input)?;
    Ok(data
        .filter(|s| s.len() < 180_000)
        .and_then(|s| STANDARD.decode(s).ok())
        .filter(|b| b.starts_with(&[0xff, 0xd8]))
        .map(|b| Arc::new(gpui_kit::Image::from_bytes(gpui_kit::ImageFormat::Jpeg, b))))
}
fn model_name(d: &Device) -> String {
    d.model.clone().unwrap_or_else(|| d.name.clone())
}

fn os(d: &Device) -> String {
    d.os.clone().unwrap_or_else(|| d.platform.clone())
}
fn phone(d: &Device) -> AnyElement {
    let mut screen = div()
        .relative()
        .size_full()
        .rounded(px(10.))
        .overflow_hidden()
        .bg(gpui_kit::rgb(0x111114));
    if d.state == "booting" {
        screen = screen.child(
            v_flex()
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(2.5))
                .text_color(gpui_kit::rgb(0x8d8d95))
                .child(Spinner::new().with_size(px(5.)).color(color(theme::FAINT)))
                .child(div().text_size(px(3.2)).child("正在启动")),
        );
    } else if let Some(image) = &d.preview {
        screen = screen.child(
            gpui_kit::img(image.clone())
                .size_full()
                .rounded(px(10.08))
                .object_fit(gpui_kit::ObjectFit::Cover),
        );
    }
    if d.state == "offline" {
        screen = screen.child(div().absolute().inset_0().bg(gpui_kit::rgba(0x20202299)));
    }
    if d.state != "booting" && d.frame.as_deref() == Some("island") {
        screen = screen.child(
            h_flex()
                .absolute()
                .top(px(3.))
                .w_full()
                .justify_center()
                .child(
                    div()
                        .w(px(19.))
                        .h(px(5.))
                        .rounded_full()
                        .bg(gpui_kit::rgb(0x080808)),
                ),
        );
    }
    div()
        .flex_none()
        .w(px(72.))
        .h(px(156.))
        .rounded(px(12.24))
        .p(px(2.52))
        .bg(linear_gradient(
            155.,
            linear_color_stop(gpui_kit::rgb(0x4a4a52), 0.),
            linear_color_stop(gpui_kit::rgb(0x1d1d20), 0.6),
        ))
        .shadow(vec![
            BoxShadow {
                color: gpui_kit::rgb(0x45454c).into(),
                offset: point(px(0.), px(0.)),
                blur_radius: px(0.),
                spread_radius: px(1.),
                inset: false,
            },
            BoxShadow {
                color: gpui_kit::rgba(0x00000059).into(),
                offset: point(px(0.), px(8.)),
                blur_radius: px(18.),
                spread_radius: px(0.),
                inset: false,
            },
        ])
        .child(screen)
        .into_any_element()
}
fn device_button(
    d: &Device,
    verb: &'static str,
    label: &'static str,
    icon: Lucide,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    button(
        format!("tl-{verb}-{}", d.id),
        label,
        icon,
        false,
        true,
        Select::DeviceAction(verb.into(), d.platform.clone(), d.id.clone()),
        cx,
    )
}
fn release_hint(at: Option<u64>, now: u64) -> String {
    match at {
        None => "释放时间待估".into(),
        Some(at) if at <= now => "已超过预计时间".into(),
        Some(at) if at - now < 30_000 => format!("约 {} 秒后释放", (at - now).div_ceil(1000)),
        Some(at) => format!("约 {} 分钟后释放", (at - now + 30_000) / 60_000),
    }
}

fn card(
    d: &Device,
    reset: &ResetText,
    width: f32,
    is_resetting: bool,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let (label, tone) = match d.state.as_str() {
        "idle" => ("空闲", theme::GREEN),
        "busy" => ("使用中", theme::ACCENT_TEXT),
        "booting" if is_resetting => ("正在重置", theme::ACCENT_TEXT),
        "booting" => ("启动中", theme::ACCENT_TEXT),
        _ => ("离线", theme::MUTED),
    };
    let mut acts = h_flex().flex_wrap().gap(px(6.)).pt(px(12.));
    match d.state.as_str() {
        "idle" => {
            acts = acts.child(device_button(
                d,
                "install",
                "安装构建…",
                Lucide::Download,
                cx,
            ));
            if d.can_reset {
                acts = acts.child(device_button(d, "reset", "重置", Lucide::RefreshCw, cx));
            } else {
                acts = acts.child(
                    action(
                        format!("tl-reset-{}", d.id),
                        Some(Lucide::RefreshCw),
                        "重置",
                        false,
                    )
                    .aria_label("重置，当前设备不支持")
                    .tab_stop(false)
                    .h(px(26.))
                    .rounded(px(7.))
                    .opacity(0.4)
                    .tooltip({
                        let note = reset.unavailable.clone();
                        move |window, cx| {
                            gpui_kit::component::tooltip::Tooltip::new(note.clone())
                                .build(window, cx)
                        }
                    }),
                );
            }
        }
        "busy" => {
            if d.holder_kind.as_deref() == Some("exploration") {
                if let Some(id) = d.source_conversation.filter(|_| d.source_title.is_some()) {
                    acts = acts.child(button(
                        format!("tl-explore-holder-{}", d.id),
                        "看探索",
                        Lucide::Eye,
                        false,
                        true,
                        Select::Source(id),
                        cx,
                    ));
                }
            } else if let Some(run) = &d.holder {
                acts = acts.child(button(
                    format!("tl-holder-{}", d.id),
                    "看运行",
                    Lucide::Eye,
                    false,
                    true,
                    Select::Run(run.clone()),
                    cx,
                ));
            }
        }
        "offline" => {
            acts = acts.child(device_button(d, "probe", "重新检测", Lucide::RefreshCw, cx));
            if d.kind == "simulator" {
                acts = acts.child(device_button(d, "start", "启动", Lucide::Play, cx));
            }
        }
        _ => {}
    }
    let muted = d.state == "offline";
    let model = model_name(d);
    let nickname = d.name.clone();
    let dot = div().size(px(6.)).rounded_full().bg(color(tone));
    let dot = if d.state == "busy" && !cx.reduce_motion() {
        dot.with_animation(
            format!("tl-busy-{}", d.id),
            Animation::new(Duration::from_millis(1600)).repeat(),
            |dot, phase| {
                let pulse = theme::ease(1. - (2. * phase - 1.).abs(), [0.42, 0., 0.58, 1.]);
                dot.shadow(vec![BoxShadow {
                    color: theme::alpha(theme::ACCENT, 0.35 * (1. - pulse)),
                    offset: point(px(0.), px(0.)),
                    blur_radius: px(0.),
                    spread_radius: px(4. * pulse),
                    inset: false,
                }])
            },
        )
        .into_any_element()
    } else {
        dot.into_any_element()
    };
    let body = v_flex()
        .flex_1()
        .min_w_0()
        .items_start()
        .gap(px(3.))
        .child(
            div()
                .text_size(px(14.))
                .line_height(px(18.))
                .font_weight(FontWeight::MEDIUM)
                .when(muted, |v| v.opacity(0.6))
                .id(format!("tl-name-{}", d.id))
                .when(model != nickname, |title| {
                    title.tooltip(move |window, cx| {
                        gpui_kit::component::tooltip::Tooltip::new(nickname.clone())
                            .build(window, cx)
                    })
                })
                .child(model.clone()),
        )
        .child(
            detail(format!(
                "{} · {}",
                os(d),
                if d.kind == "device" {
                    "真机"
                } else {
                    "模拟器"
                }
            ))
            .line_height(px(16.5))
            .when(muted, |v| v.opacity(0.6)),
        )
        .child(
            h_flex()
                .mt(px(8.))
                .gap(px(5.))
                .h(px(20.))
                .px(px(8.))
                .rounded_full()
                .bg(if d.state == "idle" {
                    gpui_kit::rgba(0x57c78b1c).into()
                } else if matches!(d.state.as_str(), "busy" | "booting") {
                    theme::alpha(theme::ACCENT, 0.12)
                } else {
                    theme::alpha(tone, 0.11)
                })
                .child(dot)
                .child(
                    div()
                        .text_size(px(11.5))
                        .text_color(color(tone))
                        .child(label),
                ),
        )
        .when(d.state == "booting", |body| {
            let fill = div().h_full().rounded_full().bg(color(theme::ACCENT));
            let fill = if let Some(percent) = d.progress {
                fill.w(relative(percent.clamp(0., 100.) / 100.))
                    .into_any_element()
            } else if cx.reduce_motion() {
                fill.w(relative(0.35)).into_any_element()
            } else {
                fill.absolute()
                    .w(relative(0.35))
                    .with_animation(
                        format!("tl-boot-{}", d.id),
                        Animation::new(Duration::from_millis(1400)).repeat(),
                        |bar, t| bar.left(relative(-0.35 + 1.35 * t)),
                    )
                    .into_any_element()
            };
            body.child(
                div()
                    .relative()
                    .mt(px(8.))
                    .w_full()
                    .h(px(4.))
                    .rounded_full()
                    .overflow_hidden()
                    .bg(color(theme::TRACK))
                    .child(fill),
            )
        })
        .child(
            v_flex()
                .mt(px(6.))
                .min_w_0()
                .max_w_full()
                .child(
                    if let Some(run) = d.holder.as_ref().filter(|_| d.state == "busy") {
                        let short = run.chars().take(8).collect::<String>();
                        let holder = format!(
                            "{} {short}",
                            if d.holder_kind.as_deref() == Some("exploration") {
                                "探索"
                            } else {
                                "运行"
                            }
                        );
                        let hint = release_hint(d.estimated_release_at, now_ms());
                        let ink = gpui_kit::HighlightStyle {
                            color: Some(color(theme::TEXT_2)),
                            font_weight: Some(FontWeight::MEDIUM),
                            ..Default::default()
                        };
                        div()
                            .text_size(px(12.))
                            .text_color(color(theme::MUTED))
                            .child(
                                gpui_kit::StyledText::new(format!("被 {holder} 占用 · {hint}"))
                                    .with_highlights([(
                                        "被 ".len().."被 ".len() + holder.len(),
                                        ink,
                                    )]),
                            )
                    } else {
                        detail(d.note.clone())
                    }
                    .line_height(px(18.)),
                )
                .when(d.state == "busy", |body| {
                    if let (Some(id), Some(title)) =
                        (d.source_conversation, d.source_title.as_ref())
                    {
                        let label = format!("对话「{title}」");
                        body.child(
                            h_flex()
                                .min_w_0()
                                .max_w_full()
                                .gap(px(3.))
                                .child(detail("来自").flex_none())
                                .child(trigger(
                                    div()
                                        .id(format!("tl-source-{}", d.id))
                                        .min_w_0()
                                        .aria_label(format!("来自{label}"))
                                        .text_size(px(12.))
                                        .line_height(px(18.))
                                        .text_color(color(theme::TEXT_2))
                                        .truncate()
                                        .underline()
                                        .child(label),
                                    Select::Source(id),
                                    cx,
                                )),
                        )
                    } else {
                        body
                    }
                }),
        )
        .child(div().flex_1())
        .child(acts);
    h_flex()
        .id(format!("tl-device-{}", d.id))
        .w(px(width))
        .min_h(px(190.))
        .items_stretch()
        .gap(px(16.))
        .p(px(16.))
        .rounded(px(14.))
        .border_1()
        .border_color(if d.state == "busy" {
            theme::alpha(theme::ACCENT, 0.35)
        } else {
            color(theme::LINE)
        })
        .bg(color(theme::LANE))
        .when(d.state == "busy", |card| {
            card.bg(linear_gradient(
                145.,
                linear_color_stop(
                    color(theme::LANE).blend(theme::alpha(theme::ACCENT, 0.08)),
                    0.,
                ),
                linear_color_stop(color(theme::LANE), 0.6),
            ))
        })
        .child(phone(d))
        .child(body)
        .into_any_element()
}
pub(super) fn grid(page: &Page, width: f32, cx: &mut Context<Dashboard>) -> AnyElement {
    let data = &page.overview;
    let cols = ((width + 12.) / 280.).floor().max(1.);
    let tile = (width - 12. * (cols - 1.)) / cols;
    let mut grid = h_flex().w_full().items_stretch().flex_wrap().gap(px(12.));
    for (index, d) in data.devices.iter().enumerate() {
        let mut resetting;
        let is_resetting = page
            .resetting_device
            .as_ref()
            .is_some_and(|(platform, id)| platform == &d.platform && id == &d.id);
        let d = if is_resetting {
            resetting = d.clone();
            resetting.state = "booting".into();
            resetting.note = "抹掉数据后重新启动".into();
            resetting.progress = None;
            &resetting
        } else {
            d
        };
        let item = card(d, &data.reset, tile, is_resetting, cx);
        let wrap = div().w(px(tile)).min_w_0().child(item);
        grid = grid.child(if cx.reduce_motion() {
            wrap.into_any_element()
        } else {
            let delay = index.min(8) as f32 * 40.;
            let duration = 250. + delay;
            wrap.with_animation(
                format!("tl-fleet-in-{}", d.id),
                Animation::new(Duration::from_millis(duration as u64)),
                move |el, t| {
                    el.opacity(theme::ease(
                        ((t * duration - delay) / 250.).clamp(0., 1.),
                        [0., 0., 0.58, 1.],
                    ))
                },
            )
            .into_any_element()
        });
    }
    grid = grid.child(trigger(
        v_flex()
            .id("tl-add-device")
            .track_scroll(&page.device_anchor)
            .when(
                dolina_gpui::menu::is_outlined(&ElementId::from("tl-add-device"), cx),
                |el| {
                    el.bg(color(theme::HOVER))
                        .border_color(color(theme::BORDER_HOVER))
                },
            )
            .aria_label("添加设备")
            .w(px(tile))
            .min_h(px(if data.devices.is_empty() { 170. } else { 190. }))
            .rounded(px(14.))
            .border_1()
            .border_dashed()
            .border_color(color(theme::LINE))
            .gap(px(8.))
            .items_center()
            .justify_center()
            .text_color(color(theme::MUTED))
            .child(Icon::new(Lucide::Plus).size(px(16.)))
            .child(
                div()
                    .text_size(px(13.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("添加设备"),
            )
            .child(muted("新建模拟器，或登记一台真机")),
        Select::Devices,
        cx,
    ));
    // Simulator, physical iOS and Android discovery can report the same
    // problem. Keep the first occurrence and preserve distinct diagnostics.
    let mut seen = HashSet::new();
    let messages = data.issues.iter().filter(|i| seen.insert(&i.message));
    v_flex()
        .gap(px(10.))
        .child(grid)
        .when_some(page.device_message.clone(), |el, text| {
            el.child(detail(text))
        })
        .children(messages.map(|i| detail(i.message.clone())))
        .into_any_element()
}
impl Dashboard {
    pub(crate) fn fleet_menu(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self
            .plugin_surface
            .open
            .as_ref()
            .and_then(|o| o.reports.as_ref())
        else {
            return;
        };
        let anchor = page.device_anchor.bounds();
        let Some(target) = self.plugin_surface.open.as_ref().map(|open| &open.target) else {
            return;
        };
        let item = |name: String, platform: String, action: &'static str, icon, note: String| {
            Line::Item(
                Item::new(name, icon, move |ws, w, cx| {
                    ws.fleet_candidates(&platform, action, w, cx)
                })
                .note(Some(note)),
            )
        };
        let platforms = &target.source.platforms;
        let mut lines: Vec<_> = platforms
            .iter()
            .filter_map(|platform| {
                Some(item(
                    format!("新建 {} 模拟器", platform.label),
                    platform.id.clone(),
                    "create",
                    Lucide::Monitor,
                    platform.create.clone()?,
                ))
            })
            .collect();
        let register: Vec<&str> = platforms
            .iter()
            .filter_map(|platform| platform.register.as_deref())
            .collect();
        if !register.is_empty() {
            if !lines.is_empty() {
                lines.push(Line::Rule);
            }
            lines.push(item(
                "登记真机…".into(),
                String::new(),
                "register",
                Lucide::Link,
                register.join("，"),
            ));
        }
        if lines.is_empty() {
            return;
        }
        self.host.menu.open(
            lines,
            "添加设备",
            Some("tl-add-device".into()),
            MenuPlace::Dropdown(anchor),
            w,
            cx,
        );
    }
    fn fleet_candidates(
        &mut self,
        platform: &str,
        action: &str,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self
            .plugin_surface
            .open
            .as_ref()
            .and_then(|o| o.reports.as_ref())
        else {
            return;
        };
        let mut lines = vec![];
        for d in &state.overview.candidates {
            if action == "create"
                && (d.platform != platform || !matches!(d.kind.as_str(), "simulator" | "image"))
            {
                continue;
            }
            if action == "register"
                && (d.kind != "device"
                    || state
                        .overview
                        .devices
                        .iter()
                        .any(|r| r.platform == d.platform && r.id == d.id))
            {
                continue;
            }
            let (p, id, a) = (d.platform.clone(), d.id.clone(), action.to_owned());
            let name = format!("{} · {}", d.name, os(d));
            lines.push(Line::Item(Item::new(
                name,
                Lucide::Smartphone,
                move |ws, w, cx| ws.fleet_select(a.clone(), p.clone(), id.clone(), w, cx),
            )));
        }
        if lines.is_empty() {
            w.push_notification("没有可选设备或已安装的系统镜像", cx);
            return;
        }
        self.host.menu.open(
            lines,
            "选择设备",
            None,
            MenuPlace::Pointer(w.mouse_position()),
            w,
            cx,
        );
    }
    pub(crate) fn fleet_select(
        &mut self,
        action: String,
        platform: String,
        id: String,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if action == "probe" {
            self.refresh_fleet(w, cx);
            return;
        }
        let Some(page) = self.plugin_surface.open.as_ref() else {
            return;
        };
        let target = &page.target;
        let target = target.clone();
        let args = json!({"action":action,"platform":platform,"id":id});
        if action == "reset" {
            let Some(device) = page.reports.as_ref().and_then(|s| {
                s.overview
                    .devices
                    .iter()
                    .find(|d| d.platform == platform && d.id == id && d.can_reset)
            }) else {
                return;
            };
            let warning = page
                .reports
                .as_ref()
                .map(|s| s.overview.reset.warning.clone())
                .unwrap_or_default();
            self.confirm_device_reset(target, args, device.name.clone(), warning, w, cx);
            return;
        }
        if action == "install" {
            let pick = cx.prompt_for_paths(gpui_kit::PathPromptOptions {
                files: true,
                directories: target
                    .source
                    .platforms
                    .iter()
                    .any(|p| p.id == platform && p.install_folders),
                multiple: false,
                prompt: Some("选择测试构建".into()),
            });
            cx.spawn_in(w, async move |ws, cx| {
                if let Ok(Ok(Some(paths))) = pick.await
                    && let Some(path) = paths.first()
                {
                    let mut args = args;
                    args["path"] = json!(path);
                    let _ = ws.update_in(cx, |ws, w, cx| ws.fleet_write(&target, args, w, cx));
                }
            })
            .detach();
            return;
        }
        self.fleet_write(&target, args, w, cx);
    }
    fn confirm_device_reset(
        &self,
        target: Target,
        args: Value,
        name: String,
        warning: SharedString,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        use gpui_kit::component::{button::Button, dialog::DialogEntrance};
        let focus = cx.focus_handle();
        let panel = focus.clone();
        let cancel = cx.focus_handle().tab_index(0);
        let confirm = cx.focus_handle().tab_index(0);
        let owner = cx.entity().downgrade();
        let reset = Rc::new(move |window: &mut Window, cx: &mut App| {
            window.close_dialog(cx);
            let _ = owner.update(cx, |ws, cx| {
                ws.fleet_write(&target, args.clone(), window, cx)
            });
        });
        window.open_dialog(cx, move |dialog, window, _| {
            let click = reset.clone();
            let submit = reset.clone();
            let (ok, back) = (confirm.clone(), cancel.clone());
            dialog.centered().width(px(580.).min(window.viewport_size().width - px(24.)))
                .entrance(DialogEntrance::Fade).close_button(false).rounded(px(16.)).p_0().bg(color(theme::DIALOG))
                .on_ok(move |_, w, cx| {
                    if ok.is_focused(w) { submit(w, cx); } else if back.is_focused(w) { w.close_dialog(cx); }
                    false
                }).child(v_flex().id("tl-reset-dialog").track_focus(&panel).on_key_down(dismiss_panel).gap(px(10.))
                    .child(h_flex().gap(px(8.)).px(px(18.)).pt(px(18.)).font_weight(FontWeight::SEMIBOLD)
                        .child(Icon::new(Lucide::RefreshCw).size(px(16.))).child(format!("重置 {name}？")))
                    .child(detail(warning.clone()).mx(px(18.)).line_height(px(20.)))
                    .child(h_flex().mx(px(18.)).items_start().px(px(11.)).py(px(9.)).gap(px(8.)).rounded(px(10.)).border_1().border_color(alpha(theme::ORANGE,0.25)).bg(alpha(theme::ORANGE,0.08))
                        .child(Icon::new(Lucide::TriangleAlert).size(px(14.)).text_color(color(theme::ORANGE)))
                        .child(detail("重置期间设备不能租用，排队的运行会等重置完成，通常 30 秒左右。")))
                    .child(h_flex().justify_end().px(px(18.)).py(px(14.)).gap(px(8.)).border_t_1().border_color(color(theme::LINE_SOFT))
                        .child(Button::new("tl-reset-cancel").outline().track_focus(&cancel).label("取消").on_click(|_, w,cx|w.close_dialog(cx)))
                        .child(Button::new("tl-reset-confirm").outline().bg(alpha(theme::RED,0.14)).border_color(alpha(theme::RED,0.4)).text_color(color(theme::RED)).track_focus(&confirm).label("重置").on_click(move |_,w,cx|click(w,cx)))))
        });
        window.focus(&focus, cx);
    }
    fn fleet_write(
        &mut self,
        target: &Target,
        args: Value,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.recheck_plugin_page(cx);
        let Some(open) = self.plugin_surface.open.as_mut() else {
            return;
        };
        if open.target != *target {
            return;
        }
        let Some(page) = open.reports.as_mut() else {
            return;
        };
        if page.device_busy {
            return;
        }
        page.device_busy = true;
        if args["action"] == "reset" {
            page.resetting_device = args["platform"]
                .as_str()
                .zip(args["id"].as_str())
                .map(|(platform, id)| (platform.to_owned(), id.to_owned()));
            page.device_message = None;
        } else {
            page.device_message = Some("正在处理设备…".into());
        }
        let slot = open.slot.clone();
        let target = target.clone();
        cx.notify();
        cx.spawn_in(w, async move |ws, cx| {
            let result = cx
                .background_spawn(async move {
                    target
                        .call(
                            target
                                .source
                                .devices
                                .as_deref()
                                .ok_or("插件未声明设备操作")?,
                            args,
                        )
                        .map(|_| ())
                })
                .await;
            let _ = ws.update_in(cx, |ws, w, cx| {
                let Some(page) = ws
                    .plugin_surface
                    .open
                    .as_mut()
                    .filter(|p| Arc::ptr_eq(&p.slot, &slot))
                    .and_then(|p| p.reports.as_mut())
                else {
                    return;
                };
                page.device_busy = false;
                page.resetting_device = None;
                match result {
                    Ok(()) => {
                        page.device_message = None;
                        ws.refresh_fleet(w, cx)
                    }
                    Err(e) => {
                        page.device_message = Some(e);
                        cx.notify()
                    }
                }
            });
        })
        .detach();
    }
}
