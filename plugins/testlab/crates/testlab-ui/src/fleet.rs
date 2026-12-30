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
type DeviceKey = (String, String);
type Screenshot = Arc<gpui_kit::Image>;

#[derive(Default)]
pub(crate) struct DeviceShots {
    on_entry: bool,
    visible_phones: Option<HashSet<DeviceKey>>,
    registered: HashSet<DeviceKey>,
    loading: HashMap<DeviceKey, Arc<()>>,
    images: HashMap<DeviceKey, (u64, Option<Screenshot>)>,
}

impl DeviceShots {
    #[cfg(all(test, feature = "ui-test"))]
    pub(crate) fn has_image(&self) -> bool {
        self.images.values().any(|(_, image)| image.is_some())
    }

    #[cfg(all(test, feature = "ui-test"))]
    pub(crate) fn is_loading(&self) -> bool {
        !self.loading.is_empty()
    }

    pub(crate) fn request_on_entry(&mut self) {
        self.on_entry = true;
    }

    // Only an explicit visit, registration or new connection on the visible
    // page can request a phone preview. An unchanged poll never captures.
    pub(crate) fn refresh(&mut self, overview: &Overview) -> Vec<DeviceKey> {
        let online = overview
            .devices
            .iter()
            .filter(|d| d.can_capture())
            .map(|d| (d.key(), d))
            .collect::<HashMap<_, _>>();
        // An inventory read started before the click may finish after the
        // manual capture. Only a newer simulator thumbnail can supersede it.
        self.images.retain(|key, (at, _)| {
            online
                .get(key)
                .is_some_and(|d| d.live_phone() || d.captured.is_none_or(|t| t < *at))
        });
        self.loading.retain(|key, _| online.contains_key(key));
        let on_entry = std::mem::take(&mut self.on_entry);
        let registered = std::mem::take(&mut self.registered);
        let previously_visible = if on_entry || self.visible_phones.is_some() {
            self.visible_phones
                .replace(online.keys().cloned().collect())
        } else {
            None
        };
        online
            .into_iter()
            .filter_map(|(key, d)| {
                let connected = previously_visible
                    .as_ref()
                    .is_some_and(|seen| !seen.contains(&key));
                (d.live_phone() && (on_entry || registered.contains(&key) || connected))
                    .then_some(key)
            })
            .collect()
    }

    fn finish(&mut self, key: DeviceKey, request: &Arc<()>, image: Option<Screenshot>) {
        if self
            .loading
            .get(&key)
            .is_some_and(|r| Arc::ptr_eq(r, request))
        {
            self.loading.remove(&key);
            self.images.insert(key, (now_ms(), image));
        }
    }
}

impl Device {
    fn connection_hint(&self) -> Option<&'static str> {
        match self.state.as_str() {
            "no-adb" => Some("待调试"),
            "unauthorized" => Some("待授权"),
            "no-permissions" => Some("无权限"),
            _ => None,
        }
    }
    fn key(&self) -> DeviceKey {
        (self.platform.clone(), self.id.clone())
    }
    fn maintenance_allowed(&self, action: &str) -> bool {
        if !matches!(self.state.as_str(), "idle" | "offline") {
            return false;
        }
        match (self.kind.as_str(), self.platform.as_str(), action) {
            ("device", "android" | "ios", "unregister") => true,
            ("simulator", "ios", "detach") | ("emulator", "android", "detach") => true,
            ("simulator", "ios", "reset") => self.can_reset,
            ("simulator", "ios", "delete") => self.can_delete,
            _ => false,
        }
    }
    fn can_capture(&self) -> bool {
        matches!(self.state.as_str(), "idle" | "busy")
    }
    fn live_phone(&self) -> bool {
        self.kind == "device" && self.can_capture()
    }
    fn capturing(&self, shots: &DeviceShots) -> bool {
        let key = self.key();
        shots.loading.contains_key(&key)
            || (self.live_phone() && (shots.on_entry || shots.registered.contains(&key)))
    }
    fn shot<'a>(&'a self, shots: &'a DeviceShots) -> Option<&'a Screenshot> {
        if self.capturing(shots) || !self.can_capture() {
            return None;
        }
        match shots.images.get(&self.key()) {
            Some((_, image)) => image.as_ref(),
            None if self.kind == "device" => None,
            None => self.preview.as_ref(),
        }
    }
}

fn dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Jpeg)
        .into_dimensions()
        .ok()
        .filter(|&(w, h)| w > 0 && h > 0 && w <= 1440 && h <= 1440)
}

fn decode_shot(reply: Value, physical: bool) -> Option<Screenshot> {
    let data = run_card::payload(&reply.to_string())?;
    let encoded = data["preview"].as_str().filter(|s| s.len() <= 960_000)?;
    let bytes = STANDARD.decode(encoded).ok()?;
    dimensions(&bytes)?;
    // Some locked phones produce a valid, uniformly black JPEG. Decode on
    // the background worker, before the thumbnail becomes clickable.
    if physical {
        let pixels = image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg)
            .ok()?
            .into_rgb8();
        if pixels.as_raw().iter().all(|&v| v == 0) {
            return None;
        }
    }
    Some(Arc::new(gpui_kit::Image::from_bytes(
        gpui_kit::ImageFormat::Jpeg,
        bytes,
    )))
}

fn phone(d: &Device, shots: &DeviceShots, cx: &mut Context<Dashboard>) -> AnyElement {
    let image = d.shot(shots);
    let offline = d.state == "offline" || d.connection_hint().is_some();
    let loading = d.capturing(shots);
    let mut screen = div()
        .relative()
        .size_full()
        .rounded(px(10.))
        .overflow_hidden()
        .bg(gpui_kit::rgb(0x111114));
    if matches!(d.state.as_str(), "creating" | "booting") {
        screen = screen.child(
            v_flex()
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(2.5))
                .text_color(gpui_kit::rgb(0x8d8d95))
                .child(Spinner::new().with_size(px(5.)).color(color(theme::FAINT)))
                .child(div().text_size(px(3.2)).child(if d.state == "creating" {
                    "正在创建"
                } else {
                    "正在启动"
                })),
        );
    } else if offline || image.is_none() {
        let ink = gpui_kit::rgb(0xbdbdc5);
        let (icon, label) = if let Some(label) = d.connection_hint() {
            (Lucide::Smartphone, label)
        } else if offline {
            (Lucide::Monitor, "离线")
        } else if loading {
            (Lucide::RefreshCw, "截图中…")
        } else {
            (Lucide::RefreshCw, "重试截图")
        };
        screen = screen.child(
            v_flex()
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(6.))
                .bg(gpui_kit::rgb(0x202024))
                .text_color(ink)
                .text_size(px(11.))
                .when(loading, |v| {
                    v.child(Spinner::new().with_size(px(14.)).color(ink.into()))
                })
                .when(!loading, |v| v.child(Icon::new(icon).size(px(14.))))
                .child(label),
        );
    } else if let Some(image) = image {
        screen = screen.child(
            gpui_kit::img(image.clone())
                .size_full()
                .rounded(px(10.08))
                .object_fit(gpui_kit::ObjectFit::Cover),
        );
    }
    if !offline && image.is_some() && d.frame.as_deref() == Some("island") {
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
    let frame = div()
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
        .child(screen);
    if offline || loading || matches!(d.state.as_str(), "creating" | "booting") {
        return frame.into_any_element();
    }
    let label = if image.is_some() {
        "放大截图"
    } else {
        "重试截图"
    };
    let outline = || BoxShadow {
        color: color(theme::ACCENT_TEXT),
        offset: point(px(0.), px(0.)),
        blur_radius: px(0.),
        spread_radius: px(5.),
        inset: false,
    };
    let choice = Select::DeviceAction("shot".into(), d.platform.clone(), d.id.clone());
    let key = choice.clone();
    frame
        .id(format!("tl-shot-{}-{}", d.platform, d.id))
        .test_support()
        .role(Role::Button)
        .aria_label(format!("{label} · {}", model_name(d)))
        .tab_index(0)
        .cursor_pointer()
        .hover(move |v| v.shadow(vec![outline()]))
        .focus_visible(move |v| v.shadow(vec![outline()]))
        .on_click(cx.listener(move |ws, _, w, cx| ws.test_report_select(choice.clone(), w, cx)))
        .on_key_down(cx.listener(move |ws, e: &gpui_kit::KeyDownEvent, w, cx| {
            if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                cx.stop_propagation();
                ws.test_report_select(key.clone(), w, cx);
            }
        }))
        .into_any_element()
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
    shots: &DeviceShots,
    width: f32,
    is_resetting: bool,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let (label, tone) = match d.state.as_str() {
        "idle" => ("空闲", theme::GREEN),
        "busy" => ("使用中", theme::ACCENT_TEXT),
        "creating" => ("创建中", theme::ACCENT_TEXT),
        "booting" if is_resetting => ("正在重置", theme::ACCENT_TEXT),
        "booting" => ("启动中", theme::ACCENT_TEXT),
        _ => (d.connection_hint().unwrap_or("离线"), theme::MUTED),
    };
    let mut acts = h_flex().flex_wrap().gap(px(6.)).pt(px(12.));
    if d.state == "busy" {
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
    let device = d.clone();
    let key = d.clone();
    let mouse = d.clone();
    acts = acts.child(
        action(format!("tl-more-{}", d.id), None, "•••", false)
            .h(px(26.))
            .rounded(px(7.))
            .aria_label(format!("{} 更多操作", d.name))
            .on_click(cx.listener(move |ws, _, w, cx| ws.device_menu(&device, w, cx)))
            .on_key_down(cx.listener(move |ws, e: &gpui_kit::KeyDownEvent, w, cx| {
                if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                    cx.stop_propagation();
                    ws.device_menu(&key, w, cx);
                }
            })),
    );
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
    let shot_failed = d.can_capture() && !d.capturing(shots) && d.shot(shots).is_none();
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
                .gap(px(6.))
                .mt(px(8.))
                .whitespace_nowrap()
                .child(
                    h_flex()
                        .gap(px(5.))
                        .h(px(20.))
                        .px(px(8.))
                        .rounded_full()
                        .bg(if d.state == "idle" {
                            gpui_kit::rgba(0x57c78b1c).into()
                        } else if matches!(d.state.as_str(), "busy" | "creating" | "booting") {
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
                .when_some(d.proxy.as_deref(), |row, state| {
                    let (text, tone) = match state {
                        "connected" => ("代理已连接", theme::GREEN),
                        "waiting" => ("代理待连接", theme::ACCENT_TEXT),
                        _ => ("代理已关闭", theme::MUTED),
                    };
                    row.child(
                        h_flex()
                            .h(px(20.))
                            .px(px(8.))
                            .rounded_full()
                            .bg(theme::alpha(tone, 0.11))
                            .text_size(px(11.5))
                            .text_color(color(tone))
                            .child(text),
                    )
                }),
        )
        .when(matches!(d.state.as_str(), "creating" | "booting"), |body| {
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
                    if shot_failed {
                        detail(if d.live_phone() {
                            "请解锁设备后重试"
                        } else {
                            "截图失败，请重试"
                        })
                    } else if let Some(run) = d.holder.as_ref().filter(|_| d.state == "busy") {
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
                .when(d.state == "busy" && !shot_failed, |body| {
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
        .on_mouse_down(
            gpui_kit::MouseButton::Right,
            cx.listener(move |ws, _, w, cx| {
                cx.stop_propagation();
                ws.device_menu(&mouse, w, cx)
            }),
        )
        .test_support()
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
        .child(phone(d, shots, cx))
        .child(body)
        .into_any_element()
}
impl Page {
    pub(crate) fn creating_simulator(&self) -> bool {
        self.pending_simulator
            .as_ref()
            .is_some_and(|d| d.state == "creating")
    }

    fn begin_simulator(&mut self, args: &Value) -> bool {
        let Some(mut d) = self
            .overview
            .candidates
            .iter()
            .find(|d| {
                args["platform"] == d.platform
                    && args["id"] == d.id
                    && matches!(d.kind.as_str(), "image" | "simulator")
            })
            .cloned()
        else {
            self.device_message = Some("机型已变更，请重新选择".into());
            return false;
        };
        // The selected template can itself be a registered, running device.
        d.id = "pending-simulator".into();
        d.state = "creating".into();
        d.note = "正在创建模拟器".into();
        d.progress = None;
        d.preview = None;
        self.pending_simulator = Some(d);
        self.device_message = None;
        true
    }

    fn simulator_created(&mut self, reply: &Value) {
        let Some(d) = self.pending_simulator.as_mut() else {
            return;
        };
        let payload = run_card::payload(&reply.to_string());
        let Some(id) = payload
            .as_ref()
            .and_then(|v| v["id"].as_str())
            .filter(|s| !s.is_empty())
        else {
            self.pending_simulator = None;
            self.device_message = Some("未收到模拟器编号，正在重新检测".into());
            return;
        };
        d.id = id.to_owned();
        d.state = "booting".into();
        d.note = "正在启动系统".into();
        self.last_created = Some(d.key());
    }

    pub(crate) fn reconcile_simulator(&mut self) {
        if let Some(d) = self.pending_simulator.take()
            && !self
                .overview
                .devices
                .iter()
                .any(|live| live.id == d.id && live.platform == d.platform)
        {
            self.device_message = Some("新模拟器尚未出现在设备列表，请重新检测".into());
        }
    }
}

pub(super) fn grid(page: &Page, width: f32, cx: &mut Context<Dashboard>) -> AnyElement {
    let data = &page.overview;
    let cols = ((width + 12.) / 280.).floor().max(1.);
    let tile = (width - 12. * (cols - 1.)) / cols;
    let mut grid = h_flex().w_full().items_stretch().flex_wrap().gap(px(12.));
    for (index, d) in data
        .devices
        .iter()
        .chain(&page.pending_simulator)
        .enumerate()
    {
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
        let item = card(d, &page.shots, tile, is_resetting, cx);
        let wrap = div().w(px(tile)).min_w_0().child(item);
        // The new card replaces the add tile immediately, without the
        // staggered entrance used when opening the entire device page.
        let new_card = index == data.devices.len()
            || page
                .last_created
                .as_ref()
                .is_some_and(|(platform, id)| platform == &d.platform && id == &d.id);
        grid = grid.child(if new_card || cx.reduce_motion() {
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
            .child(muted("新建模拟器，或重新添加设备")),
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
    fn device_menu(&mut self, d: &Device, w: &mut Window, cx: &mut Context<Self>) {
        let mut lines = vec![Line::Caption(model_name(d).into())];
        let mut add = |label: &'static str, icon, op: &'static str| {
            let d = d.clone();
            if matches!(op, "reset" | "unregister" | "detach") {
                lines.push(Line::Rule);
            }
            let mut item = Item::new(label, icon, move |ws, w, cx| {
                if op == "network" {
                    let title = format!(
                        "{} · {} · {}",
                        model_name(&d),
                        os(&d),
                        if d.kind == "device" {
                            "真机"
                        } else {
                            "模拟器"
                        }
                    );
                    crate::network::open(
                        ws,
                        title,
                        json!({"id":d.id,"platform":d.platform}),
                        w,
                        cx,
                    );
                } else if op == "refresh" {
                    ws.capture_device((d.platform.clone(), d.id.clone()), w, cx);
                } else {
                    ws.fleet_select(op.into(), d.platform.clone(), d.id.clone(), w, cx);
                }
            });
            if matches!(op, "unregister" | "detach" | "delete") {
                item = item.danger();
            }
            lines.push(Line::Item(item));
        };
        if d.state == "idle" {
            add("安装应用…", Lucide::Download, "install");
        }
        if matches!(d.state.as_str(), "idle" | "busy") {
            add("刷新截图", Lucide::RefreshCw, "refresh");
        }
        if d.state == "offline" || d.connection_hint().is_some() {
            add("重新检测", Lucide::RefreshCw, "probe");
            if d.can_start
                .unwrap_or(d.kind == "simulator" || (d.kind == "emulator" && d.managed))
            {
                add("启动", Lucide::Play, "start");
            }
        }
        if d.connection_hint().is_none() {
            add("网络采集…", Lucide::Server, "network");
        }
        if d.maintenance_allowed("unregister") {
            add("移除真机", Lucide::Trash, "unregister");
        }
        if d.maintenance_allowed("detach") {
            add("从项目移除", Lucide::Link, "detach");
        }
        if d.maintenance_allowed("reset") {
            add("重置", Lucide::RefreshCw, "reset");
        }
        if d.maintenance_allowed("delete") {
            add("删除模拟器", Lucide::Trash, "delete");
        }
        self.host.menu.open(
            lines,
            "设备操作",
            None,
            MenuPlace::Pointer(w.mouse_position()),
            w,
            cx,
        );
    }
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
                "登记已有模拟器…".into(),
                String::new(),
                "registerSimulator",
                Lucide::Monitor,
                "使用本机已有的模拟器".into(),
            ));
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
        let simulator = action == "registerSimulator";
        for d in &state.overview.candidates {
            if action == "create"
                && (d.platform != platform || !matches!(d.kind.as_str(), "simulator" | "image"))
            {
                continue;
            }
            if d.connection_hint().is_some() {
                continue;
            }
            if action == "register" || simulator {
                let eligible = if simulator {
                    matches!(
                        (d.platform.as_str(), d.kind.as_str()),
                        ("ios", "simulator") | ("android", "emulator")
                    )
                } else {
                    d.kind == "device"
                };
                if !eligible || state.overview.devices.iter()
                    .any(|r| r.platform == d.platform && r.id == d.id)
                {
                    continue;
                }
            }
            let action = if simulator { "register" } else { action };
            let (p, id, a) = (d.platform.clone(), d.id.clone(), action.to_owned());
            let (name, icon) = if simulator {
                (d.name.clone(), Lucide::Monitor)
            } else {
                (format!("{} · {}", d.name, os(d)), Lucide::Smartphone)
            };
            lines.push(Line::Item(
                Item::new(name, icon, move |ws, w, cx| {
                    ws.fleet_select(a.clone(), p.clone(), id.clone(), w, cx)
                })
                .note(simulator.then(|| os(d))),
            ));
        }
        if lines.is_empty() {
            let message = match action {
                "registerSimulator" => "模拟器自动显示，暂无可重新添加的模拟器",
                "register" => "已连接的真机会自动显示，请检查手机的调试和授权状态",
                _ => "没有可用的系统镜像",
            };
            w.push_notification(message, cx);
            return;
        }
        let place = if simulator {
            MenuPlace::Dropdown(state.device_anchor.bounds())
        } else {
            MenuPlace::Pointer(w.mouse_position())
        };
        self.host.menu.open(
            lines,
            "选择设备",
            None,
            place,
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
        if action == "shot" {
            let Some(page) = self
                .plugin_surface
                .open
                .as_ref()
                .and_then(|p| p.reports.as_ref())
                .filter(|p| p.tab == 2)
            else {
                return;
            };
            let Some(d) = page.overview.devices.iter().find(|d| {
                d.id == id && d.platform == platform && matches!(d.state.as_str(), "idle" | "busy")
            }) else {
                return;
            };
            if let Some(image) = d.shot(&page.shots) {
                zoom_phone(model_name(d), image.clone(), w, cx);
            } else {
                self.capture_device((platform, id), w, cx);
            }
            return;
        }
        if action == "probe" {
            self.refresh_fleet(w, cx);
            return;
        }
        let Some(page) = self.plugin_surface.open.as_ref() else {
            return;
        };
        let target = &page.target;
        let target = target.clone();
        let mut args = json!({"action":action,"platform":platform,"id":id});
        if matches!(action.as_str(), "reset" | "delete" | "unregister" | "detach") {
            let Some(device) = page.reports.as_ref().and_then(|s| {
                s.overview.devices.iter().find(|d| {
                    d.platform == platform && d.id == id && d.maintenance_allowed(&action)
                })
            }) else {
                return;
            };
            let warning = if action == "detach" {
                args["kind"] = json!(device.kind);
                "仅移除当前项目的登记。保留本机模拟器、应用、数据和历史报告，其他项目不受影响。".into()
            } else if action == "unregister" {
                "仅从当前项目移除这台真机，保留手机上的应用、数据和历史测试报告。其他项目不受影响，之后可重新登记。".into()
            } else if action == "delete" {
                "从本机删除这台模拟器及其所有应用、数据和登录状态。所有项目都会移除这台设备，无法撤销。".into()
            } else {
                page.reports
                    .as_ref()
                    .map(|s| s.overview.reset.warning.clone())
                    .unwrap_or_default()
            };
            self.confirm_maintenance(target, args, model_name(device), warning, w, cx);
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
                prompt: Some("选择应用".into()),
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
    fn confirm_maintenance(
        &self,
        target: Target,
        args: Value,
        name: String,
        warning: SharedString,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let owner = cx.entity().downgrade();
        let (title, icon, label) = if args["action"] == "detach" {
            (format!("从项目移除 {name}？"), Lucide::Link, "从项目移除")
        } else if args["action"] == "unregister" {
            (format!("移除真机 {name}？"), Lucide::Trash, "移除真机")
        } else if args["action"] == "delete" {
            (format!("删除 {name} 模拟器？"), Lucide::Trash, "删除模拟器")
        } else {
            (format!("重置 {name}？"), Lucide::RefreshCw, "重置")
        };
        let apply = Rc::new(move |window: &mut Window, cx: &mut App| {
            window.close_dialog(cx);
            let _ = owner.update(cx, |ws, cx| {
                ws.fleet_write(&target, args.clone(), window, cx)
            });
        });
        confirmation(title, icon, label, warning, apply, window, cx);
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
        if page.device_busy || page.pending_simulator.is_some() {
            w.push_notification("正在处理设备，请稍后再试", cx);
            return;
        }
        let creating = args["action"] == "create";
        let registering = if args["action"] == "register" {
            args["platform"]
                .as_str()
                .zip(args["id"].as_str())
                .map(|(platform, id)| (platform.to_owned(), id.to_owned()))
        } else {
            None
        };
        let deleting = args["action"] == "delete";
        let resetting = args["action"] == "reset";
        let detaching = args["action"] == "detach";
        let removing = detaching || args["action"] == "unregister";
        let removed = if deleting || resetting || removing {
            let Some(device) = page.overview.devices.iter().find(|d| {
                args["platform"] == d.platform
                    && args["id"] == d.id
                    && (!detaching || args["kind"] == d.kind)
                    && d.maintenance_allowed(args["action"].as_str().unwrap_or_default())
            }) else {
                return;
            };
            let key = device.key();
            page.shots.registered.remove(&key);
            page.shots.loading.remove(&key);
            page.shots.images.remove(&key);
            (deleting || removing).then_some(key)
        } else {
            None
        };
        if creating {
            if !page.begin_simulator(&args) {
                cx.notify();
                return;
            }
        } else if resetting {
            page.resetting_device = args["platform"]
                .as_str()
                .zip(args["id"].as_str())
                .map(|(platform, id)| (platform.to_owned(), id.to_owned()));
            page.device_message = None;
        } else {
            page.device_message = Some("正在处理设备…".into());
        }
        // Discard all pre-write reads, including pending platform polls.
        // The completion below always requests an authoritative replacement.
        page.fleet_request += 1;
        page.fleet_loading = false;
        page.reconnecting.remove(&Some(Section::Devices));
        page.device_busy = true;
        let slot = open.slot.clone();
        let target = target.clone();
        cx.notify();
        cx.spawn_in(w, async move |ws, cx| {
            let result = cx
                .background_spawn(async move {
                    if removing {
                        let mut request = json!({"platform":args["platform"],"id":args["id"]});
                        if detaching {
                            request["kind"] = args["kind"].clone();
                        }
                        return target.call(
                            target.source.unregister_phone.as_deref().ok_or("插件未声明移除设备")?,
                            request,
                        );
                    }
                    if deleting {
                        return target.call(
                            target
                                .source
                                .delete_simulator
                                .as_deref()
                                .ok_or("插件未声明删除模拟器")?,
                            json!({"id":args["id"]}),
                        );
                    }
                    target.call(
                        target
                            .source
                            .devices
                            .as_deref()
                            .ok_or("插件未声明设备操作")?,
                        args,
                    )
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
                    Ok(reply) => {
                        page.device_message = None;
                        if let Some((platform, id)) = removed {
                            let data = Arc::make_mut(&mut page.overview);
                            data.devices.retain(|d| d.platform != platform || d.id != id);
                            if deleting {
                                data.candidates.retain(|d| d.platform != platform || d.id != id);
                            }
                            cx.notify();
                        }
                        if creating {
                            page.simulator_created(&reply);
                        } else if let Some(key) = registering
                            && page.tab == 2 && page.report.is_none() && page.requested.is_none()
                        {
                            page.shots.registered.insert(key);
                        } else if detaching {
                            w.push_notification("已从当前项目移除模拟器", cx);
                        } else if removing {
                            w.push_notification("已从当前项目移除真机", cx);
                        } else if deleting {
                            w.push_notification("已删除模拟器", cx);
                        } else if resetting {
                            w.push_notification("数据已清空，正在重新启动模拟器", cx);
                        }
                    }
                    Err(e) => {
                        page.pending_simulator = None;
                        page.device_message = Some(if creating {
                            format!("新建模拟器未完成：{e}")
                        } else {
                            e
                        });
                    }
                }
                // Boot can fail after registration. Reload even on a failed
                // create so the user can start that device instead of duplicating it.
                if page.report.is_none() && page.requested.is_none() {
                    ws.refresh_fleet(w, cx);
                } else {
                    cx.notify();
                }
            });
        })
        .detach();
    }
}

impl Dashboard {
    pub(crate) fn capture_device(
        &mut self,
        key: DeviceKey,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(open) = self.plugin_surface.open.as_mut() else {
            return;
        };
        let Some(page) = open
            .reports
            .as_mut()
            .filter(|p| p.tab == 2 && p.report.is_none())
        else {
            return;
        };
        let Some(device) = page
            .overview
            .devices
            .iter()
            .find(|d| d.can_capture() && d.key() == key)
        else {
            return;
        };
        if device.capturing(&page.shots) || page.resetting_device.as_ref() == Some(&key) {
            return;
        }
        let physical = device.live_phone();
        let Some(tool) = open.target.source.devices.clone() else {
            return;
        };
        let target = open.target.clone();
        let request = Arc::new(());
        page.shots.loading.insert(key.clone(), request.clone());
        let args = json!({"action":"preview","platform":key.0,"id":key.1});
        cx.notify();
        cx.spawn_in(w, async move |ws, cx| {
            let image = cx
                .background_spawn(async move {
                    target
                        .call(&tool, args)
                        .ok()
                        .and_then(|reply| decode_shot(reply, physical))
                })
                .await;
            let _ = ws.update_in(cx, |ws, _, cx| {
                ws.recheck_plugin_page(cx);
                if let Some(page) = ws
                    .plugin_surface
                    .open
                    .as_mut()
                    .and_then(|o| o.reports.as_mut())
                    .filter(|p| p.tab == 2 && p.report.is_none())
                {
                    page.shots.finish(key, &request, image);
                    cx.notify();
                }
            });
        })
        .detach();
    }
}

fn zoom_phone(name: String, image: Screenshot, w: &mut Window, cx: &mut Context<Dashboard>) {
    use gpui_kit::component::{button::Button, dialog::DialogEntrance};
    let Some((width, height)) = dimensions(&image.bytes) else {
        return;
    };
    let focus = cx.focus_handle();
    let panel = focus.clone();
    let close = cx.focus_handle().tab_index(0);
    w.open_dialog(cx, move |dialog, w, _| {
        let size = w.viewport_size();
        let scale = ((size.width - px(68.)) / px(width as f32))
            .min((size.height - px(120.)) / px(height as f32))
            .clamp(0.01, 1.);
        let close_key = close.clone();
        dialog
            .centered()
            .width(px(width as f32 * scale + 34.))
            .close_button(false)
            .entrance(DialogEntrance::FadeSlide)
            .rounded(px(18.))
            .p(px(16.))
            .bg(color(theme::RAISED))
            .on_ok(move |_, w, cx| {
                if close_key.is_focused(w) {
                    w.close_dialog(cx);
                }
                false
            })
            .child(
                v_flex()
                    .id("tl-shot-dialog")
                    .test_support()
                    .track_focus(&panel)
                    .on_key_down(dismiss_panel)
                    .gap(px(12.))
                    .child(
                        h_flex()
                            .items_center()
                            .gap(px(12.))
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .text_size(px(14.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .truncate()
                                    .child(name.clone()),
                            )
                            .child(
                                Button::new("tl-shot-close")
                                    .outline()
                                    .small()
                                    .track_focus(&close)
                                    .label("关闭")
                                    .on_click(|_, w, cx| w.close_dialog(cx)),
                            ),
                    )
                    .child(
                        gpui_kit::img(image.clone())
                            .w_full()
                            .h(px(height as f32 * scale))
                            .rounded(px(9.))
                            .object_fit(gpui_kit::ObjectFit::Contain),
                    ),
            )
    });
    w.focus(&focus, cx);
}

#[test]
fn polling_never_captures_or_restores_a_disconnected_phone() {
    let mut overview: Overview = serde_json::from_value(json!({"devices":[
        {"platform":"ios","id":"phone","kind":"device","state":"idle","name":"A"},
        {"platform":"ios","id":"sim","kind":"simulator","state":"idle","name":"B"},
        {"platform":"android","id":"usb","kind":"device","state":"offline","name":"C"}
    ]}))
    .unwrap();
    let mut shots = DeviceShots::default();
    assert!(shots.refresh(&overview).is_empty());
    shots.request_on_entry();
    let key = overview.devices[0].key();
    assert_eq!(shots.refresh(&overview), std::slice::from_ref(&key));
    assert!(shots.refresh(&overview).is_empty());
    let stale = Arc::new(());
    shots.loading.insert(key.clone(), stale.clone());
    overview.devices[0].state = "offline".into();
    assert!(shots.refresh(&overview).is_empty());
    assert!(shots.loading.is_empty());
    overview.devices[0].state = "idle".into();
    assert_eq!(shots.refresh(&overview), std::slice::from_ref(&key));
    assert!(shots.refresh(&overview).is_empty());
    let current = Arc::new(());
    shots.loading.insert(key.clone(), current.clone());
    shots.finish(key.clone(), &stale, None);
    assert!(shots.loading.contains_key(&key));
    shots.finish(key, &current, None);
    assert!(shots.loading.is_empty());
    assert!(decode_shot(json!({"preview":"bad-image"}), true).is_none());
}

#[test]
fn black_phone_frame_offers_retry_and_dark_content_can_recover() {
    let jpeg = |level: u8| {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(80, 160, image::Rgb([level; 3]))
            .write_to(&mut bytes, image::ImageFormat::Jpeg)
            .unwrap();
        json!({"preview":STANDARD.encode(bytes.into_inner())})
    };
    assert!(decode_shot(jpeg(0), true).is_none());
    assert!(decode_shot(jpeg(0), false).is_some());
    assert!(decode_shot(jpeg(4), true).is_some());
}

#[test]
fn manual_refresh_overrides_a_stale_simulator_snapshot_until_a_newer_capture() {
    let mut overview: Overview = serde_json::from_value(json!({"devices":[
        {"platform":"ios","id":"sim","kind":"simulator","state":"idle","name":"A","captured":10}
    ]}))
    .unwrap();
    let mut shots = DeviceShots::default();
    let key = overview.devices[0].key();
    let frame = Arc::new(gpui_kit::Image::from_bytes(
        gpui_kit::ImageFormat::Jpeg,
        vec![0xff, 0xd8],
    ));
    shots.images.insert(key.clone(), (20, Some(frame)));
    shots.request_on_entry();
    assert!(shots.refresh(&overview).is_empty());
    assert!(overview.devices[0].shot(&shots).is_some());
    let request = Arc::new(());
    shots.loading.insert(key.clone(), request.clone());
    assert!(overview.devices[0].shot(&shots).is_none());
    shots.finish(key.clone(), &request, None);
    assert!(overview.devices[0].shot(&shots).is_none());
    overview.devices[0].captured = Some(u64::MAX);
    shots.refresh(&overview);
    assert!(!shots.images.contains_key(&key));
}
