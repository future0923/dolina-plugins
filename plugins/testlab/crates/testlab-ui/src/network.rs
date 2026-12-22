use super::*;
use gpui_kit::{
    Entity,
    base::Disableable,
    component::{
        button::{Button, ButtonVariants as _},
        dialog::DialogEntrance,
        input::{Input, InputEvent, InputState},
        menu::{DropdownMenu as _, PopupMenuItem},
    },
};
use std::net::Ipv4Addr;

pub(super) struct PendingRun {
    pub tool: Option<String>,
    pub args: Value,
    pub notice: Option<String>,
}
struct Panel {
    owner: WeakEntity<Dashboard>,
    target: Target,
    device: Value,
    title: String,
    peer: Entity<InputState>,
    domains: Entity<InputState>,
    bind: String,
    cards: Vec<(String, String, String)>,
    state: Value,
    stage: usize,
    expanded: bool,
    preview: bool,
    qr: Option<Arc<gpui_kit::Image>>,
    busy: bool,
    error: Option<String>,
    pending: Option<PendingRun>,
    focus: FocusHandle,
}
fn qr(url: &str) -> Option<Arc<gpui_kit::Image>> {
    let code = qrcode::QrCode::new(url).ok()?;
    let side = (code.width() as u32 + 8) * 8;
    let image = image::GrayImage::from_fn(side, side, |x, y| {
        let x = x / 8;
        let y = y / 8;
        let dark = x >= 4
            && y >= 4
            && x < side / 8 - 4
            && y < side / 8 - 4
            && code[((x - 4) as usize, (y - 4) as usize)] == qrcode::Color::Dark;
        image::Luma([if dark { 0 } else { 255 }])
    });
    let mut png = std::io::Cursor::new(Vec::new());
    image.write_to(&mut png, image::ImageFormat::Png).ok()?;
    Some(Arc::new(gpui_kit::Image::from_bytes(
        gpui_kit::ImageFormat::Png,
        png.into_inner(),
    )))
}
fn same_network(bind: &str, mask: &str, peer: &str) -> bool {
    let parse = |s: &str| s.parse::<Ipv4Addr>().map(u32::from);
    matches!((parse(bind),parse(mask),parse(peer)),(Ok(a),Ok(m),Ok(b)) if a!=b&&(a^b)&m==0)
}
pub(super) fn result_value(result: &Value) -> Result<Value, String> {
    if let Some(value) = result.get("structuredContent") {
        return Ok(value.clone());
    }
    serde_json::from_str(result["content"][0]["text"].as_str().unwrap_or_default())
        .map_err(|_| "代理状态格式无效".to_owned())
}

impl Panel {
    fn ready(&self) -> bool {
        self.state["state"] == "connected"
            && self.state["changed"] != true
            && self.state["tlsError"] != true
    }
    fn address(&self) -> String {
        format!("http://{}:8879", self.bind)
    }
    fn ios(&self) -> bool {
        self.device["platform"] == "ios"
    }
    fn wifi(&self) -> &'static str {
        if self.ios() {
            "「设置 → 无线局域网 → ⓘ → 配置代理」选「自动」"
        } else {
            "当前 Wi-Fi 的高级选项中选择「代理自动配置」"
        }
    }
    fn apply(&mut self, op: &str, value: Value, w: &mut Window, cx: &mut Context<Self>) {
        let active = matches!(value["state"].as_str(), Some("connected" | "waiting"));
        let settings = &value["settings"];
        if let Some(cards) = value["cards"].as_array() {
            self.cards = cards
                .iter()
                .filter_map(|c| {
                    Some((
                        c["address"].as_str()?.into(),
                        c["netmask"].as_str()?.into(),
                        c["name"].as_str()?.into(),
                    ))
                })
                .collect();
        }
        if matches!(op, "load" | "scan" | "stop" | "preflight") {
            let bind = settings["bind"].as_str();
            self.bind = if active {
                bind
            } else {
                value["bind"].as_str().or(bind)
            }
            .unwrap_or_default()
            .to_owned();
            let peer = value["peer"]
                .as_str()
                .or(settings["peer"].as_str())
                .unwrap_or_default();
            if op == "scan" && value["detected"] != true {
                let peer = self.peer.read(cx).value();
                if let Some((address, _, _)) = self
                    .cards
                    .iter()
                    .find(|(a, m, _)| same_network(a, m, peer.trim()))
                {
                    self.bind = address.clone();
                }
            } else {
                self.peer
                    .update(cx, |input, cx| input.set_value(peer.to_owned(), w, cx));
            }
            if op != "scan" {
                let domain = settings["domains"]
                    .as_str()
                    .or(value["domains"].as_str())
                    .unwrap_or_default();
                self.domains
                    .update(cx, |input, cx| input.set_value(domain.to_owned(), w, cx));
            }
        }
        self.stage = if op == "check"
            || op == "preflight"
            || active && (value["state"] == "connected" || value["changed"] == true)
        {
            2
        } else {
            usize::from(active)
        };
        self.expanded = self.stage == 0 && self.peer.read(cx).value().is_empty();
        if active && self.qr.is_none() {
            self.qr = qr(&format!("{}/setup", self.address()));
        }
        if !active {
            self.qr = None;
        }
        self.state = value;
        self.focus.focus(w, cx);
    }
    fn request(&mut self, op: &'static str, w: &mut Window, cx: &mut Context<Self>) {
        if op != "close" && (self.busy || !self.target.active()) {
            return;
        }
        self.error = None;
        match op {
            "close" | "finish" | "skip" => {
                w.close_dialog(cx);
                if op != "close"
                    && let Some(mut run) = self.pending.take()
                {
                    if op == "skip" {
                        run.args["skipCapture"] = json!(true);
                    }
                    let _ = self.owner.update(cx, |ws, cx| {
                        ws.start_desktop_tests(&self.target, run.tool, run.args, run.notice, w, cx)
                    });
                }
                return;
            }
            "preview" | "desktop" => {
                self.preview = op == "preview";
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            "expand" => {
                self.expanded = !self.expanded;
                cx.notify();
                return;
            }
            "back" if self.state["changed"] != true && self.state["fingerprint"].is_string() => {
                self.stage = 1;
                self.focus.focus(w, cx);
                cx.notify();
                return;
            }
            "cert" | "validate" => {
                w.push_notification("请在测试手机的配置页完成此操作", cx);
                return;
            }
            _ => {}
        }
        let op = if op == "back" { "stop" } else { op };
        let target = self.target.clone();
        let mut args = self.device.clone();
        if op == "start" {
            let peer = self.peer.read(cx).value().trim().to_owned();
            if !self.cards.is_empty()
                && !self
                    .cards
                    .iter()
                    .any(|(a, m, _)| a == &self.bind && same_network(a, m, &peer))
            {
                self.error = Some(
                    "请填写手机连接当前 Wi-Fi 后获得的局域网 IPv4 地址，并选择匹配的电脑 IP。"
                        .into(),
                );
                cx.notify();
                return;
            }
            if self.bind.is_empty() {
                self.error = Some("未找到局域网地址，请连接与手机相同的 Wi-Fi 后重新识别。".into());
                cx.notify();
                return;
            }
            let domains = self.domains.read(cx).value();
            if domains.split([',', '，']).map(str::trim).any(|host| {
                !host.contains('.')
                    || host.parse::<Ipv4Addr>().is_ok()
                    || host.len() > 253
                    || host.split('.').any(|label| {
                        label.is_empty()
                            || label.len() > 63
                            || label.starts_with('-')
                            || label.ends_with('-')
                            || !label
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    })
            }) {
                self.error = Some("请填写完整域名，去掉协议、端口和路径。".into());
                cx.notify();
                return;
            }
            args["bind"] = json!(self.bind);
            args["peer"] = json!(peer);
            args["domains"] = json!(domains.trim());
        }
        if op == "check" {
            self.stage = 2;
        }
        self.busy = true;
        let owner = self.owner.clone();
        cx.spawn_in(w, async move |this, cx| {
            let task = target.clone();
            let result = cx
                .background_spawn(async move {
                    if matches!(op, "start" | "stop") {
                        let mut write = args.clone();
                        write["action"] = json!(op);
                        let value = result_value(&task.call("network_configure", write)?)?;
                        if op == "start" {
                            return Ok(value);
                        }
                    }
                    args["discover"] = json!(true);
                    task.read_tool("network_status", &args)
                })
                .await;
            let success = result.is_ok();
            let _ = this.update_in(cx, |s, w, cx| {
                s.busy = false;
                match result {
                    Err(error) => s.error = Some(error),
                    Ok(value) => s.apply(op, value, w, cx),
                }
                cx.notify();
            });
            if matches!(op, "start" | "stop" | "check") {
                let _ = owner.update_in(cx, |ws, w, cx| {
                    if ws
                        .plugin_surface
                        .open
                        .as_ref()
                        .is_some_and(|o| o.target == target)
                    {
                        if ws
                            .plugin_surface
                            .open
                            .as_ref()
                            .and_then(|o| o.reports.as_ref())
                            .is_some_and(|p| p.tab == 2 && p.report.is_none())
                        {
                            ws.refresh_fleet(w, cx);
                        }
                        if success && op == "stop" {
                            w.push_notification("已停止采集，请恢复手机原代理。不再使用时移除测试证书", cx);
                        }
                    }
                });
            }
        })
        .detach();
        cx.notify();
    }
    fn button(&self, op: &'static str, label: &'static str, cx: &Context<Self>) -> Button {
        Button::new(SharedString::from(format!("tl-net-{op}")))
            .outline()
            .label(label)
            .rounded(px(8.))
            .text_size(px(13.))
            .disabled(self.busy && op != "close")
            .on_click(cx.listener(move |s, _, w, cx| s.request(op, w, cx)))
    }
    fn link(&self, op: &'static str, label: &'static str, cx: &Context<Self>) -> Button {
        self.button(op, label, cx)
            .ghost()
            .compact()
            .text_color(color(theme::ACCENT_TEXT))
            .text_size(px(12.5))
            .h(px(22.))
            .px(px(0.))
    }
    fn setup(&self, narrow: bool, cx: &Context<Self>) -> gpui_kit::Div {
        let cards = self.cards.clone();
        let bind = self.bind.clone();
        let label = cards
            .iter()
            .find(|(a, _, _)| a == &bind)
            .map(|(a, _, n)| format!("{a} · {n}"))
            .unwrap_or_else(|| {
                if bind.is_empty() {
                    "未找到局域网地址".into()
                } else {
                    bind.clone()
                }
            });
        let panel = cx.weak_entity();
        let picker = Button::new("tl-net-bind")
            .accessibility_label(format!("电脑 IP {label}"))
            .outline()
            .w_full()
            .h(px(36.))
            .rounded(px(8.))
            .bg(color(theme::LANE))
            .disabled(self.busy || cards.is_empty())
            .child(
                h_flex()
                    .w_full()
                    .justify_between()
                    .child(div().truncate().child(label))
                    .child(Icon::new(Lucide::ChevronDown).size(px(14.))),
            )
            .dropdown_menu(move |mut menu, _, _| {
                for (address, _, name) in &cards {
                    let panel = panel.clone();
                    let selected = address.clone();
                    menu = menu.item(
                        PopupMenuItem::new(format!("{address} · {name}"))
                            .checked(address == &bind)
                            .on_click(move |_, _, cx| {
                                let _ = panel.update(cx, |s, cx| {
                                    s.bind = selected.clone();
                                    cx.notify();
                                });
                            }),
                    );
                }
                menu.min_w(px(205.))
            });
        let field = |label: &'static str, hint: String| {
            v_flex()
                .min_w_0()
                .gap(px(5.))
                .child(h_flex().justify_between().child(label).child(detail(hint)))
        };
        let input = |entity: &Entity<InputState>, label: &'static str| {
            Styled::h(Input::new(entity), px(36.))
                .w_full()
                .text_size(px(13.))
                .rounded(px(8.))
                .bg(color(theme::LANE))
                .aria_label(label)
                .disabled(self.busy)
        };
        let saved = self.state["settings"].is_object();
        let peer = self.peer.read(cx).value();
        let hint = if peer.is_empty() {
            "需要填写"
        } else if self.state["detected"] == true && self.state["peer"] == peer.as_ref() {
            "已识别"
        } else if saved && self.state["settings"]["peer"] == peer.as_ref() {
            "上次使用"
        } else {
            "已填写"
        };
        let domains = self.domains.read(cx).value();
        let domain = if saved && self.state["settings"]["domains"] == domains.as_ref() {
            "上次使用".into()
        } else {
            self.state["environment"]
                .as_str()
                .filter(|_| self.state["domains"] == domains.as_ref())
                .map(|e| format!("来自项目环境 · {e}"))
                .unwrap_or_default()
        };
        v_flex().gap(px(15.))
            .child(h_flex().justify_between().child(heading("确认设备和电脑在同一网络"))
                .child(self.button("scan",if self.busy{"正在识别…"}else{"重新识别"},cx).ghost().compact().icon(Icon::new(Lucide::RefreshCw).size(px(14.)))))
            .child(div().flex().gap(px(14.)).when(narrow,|r|r.flex_col())
                .child(field("电脑 IP","自动匹配".into()).when(!narrow,|r|r.flex_1()).child(picker))
                .child(field("手机 IP",hint.into()).when(!narrow,|r|r.flex_1()).child(input(&self.peer,"手机 IP"))))
            .child(v_flex().items_start().gap(px(6.)).child(self.link("expand",if self.expanded{"▾ 在哪里看手机 IP？"}else{"▸ 在哪里看手机 IP？"},cx))
                .when(self.expanded,|e|e.child(if self.ios(){"在 iPhone 打开「设置 → 无线局域网」，点当前网络右边的 ⓘ，找到「IPv4 地址」下的「IP 地址」。填好后会自动匹配电脑地址。"}else{"在手机打开「设置 → WLAN」，点当前网络，在网络详情中找到 IP 地址。填好后会自动匹配电脑地址。"})))
            .child(field("测试域名",domain).child(input(&self.domains,"测试域名")).child(detail("只填域名，多个用逗号分隔。启动后会记住这台设备的配置。")))
            .when(self.error.is_none(),|p|p.child(note("仅在本项目使用这台设备运行自动化时，采集指定域名的脱敏接口数据。",false)))
    }
    fn phone(&self, narrow: bool, cx: &Context<Self>) -> gpui_kit::Div {
        let address = self.address();
        let fp = self.state["fingerprint"]
            .as_str()
            .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
            .map(|fp| format!("{}\n{}", &fp[..32], &fp[32..]))
            .unwrap_or_default();
        let trust = if self.ios() {
            "设置 → 通用 → VPN 与设备管理 → 安装描述文件\n设置 → 通用 → 关于本机 → 证书信任设置"
        } else {
            "在设置中搜索「安装证书」或「凭据存储」，选择「CA 证书」。测试应用需信任用户证书。"
        };
        v_flex().gap(px(15.)).child(h_flex().gap(px(18.)).when(narrow,|r|r.flex_col())
            .child(v_flex().items_center().gap(px(6.)).flex_none()
                .when_some(self.qr.clone(),|p,image|p.child(gpui_kit::img(image).size(px(if narrow{120.}else{132.})).rounded(px(10.))))
                .child(self.link("preview","预览手机配置页",cx)))
            .child(v_flex().when(!narrow,|p|p.flex_1()).min_w_0().gap(px(5.)).line_height(px(21.))
                .child(heading("用测试手机扫码打开配置页"))
                .child(format!("1. 复制页面里的代理地址，在{}，粘贴地址并保存。",self.wifi()))
                .child(if self.ios(){"2. 首次使用时，下载测试证书，核对指纹后安装并开启完全信任。"}else{"2. 首次使用时，下载测试证书，核对指纹后安装到测试设备。"})
                .child("3. 在手机配置页点「验证连接」。")))
            .child(v_flex().bg(color(theme::LANE)).rounded(px(10.)).px(px(14.)).py(px(12.))
                .child(heading(if self.ios(){"iPhone 证书设置"}else{"Android 证书设置"}))
                .child(div().id("tl-ios-trust").test_support().child(trust))
                .child(detail("同一台电脑、同一系统用户可复用证书。重启后 SHA-256 指纹一致就不用重装。"))
                .child(detail(fp).font_family(theme::mono(cx)).id("tl-net-fingerprint").test_support()))
            .child(v_flex().items_start().gap(px(6.)).child(self.link("expand",if self.expanded{"▾ 不能扫码？查看手动配置地址"}else{"▸ 不能扫码？查看手动配置地址"},cx))
                .when(self.expanded,|e|e.child(detail(format!("代理地址　{address}/proxy.pac\n证书下载　{address}/ca.cer\n验证连接　https://check.testlab.test/")).font_family(theme::mono(cx)).id("tl-net-manual").test_support())))
    }
    fn checks(&self) -> gpui_kit::Div {
        let ready = self.ready() && !self.busy && self.error.is_none();
        let active = self.state["fingerprint"].is_string();
        let changed = self.state["changed"] == true;
        let visited = self.state["visited"] == true && !changed;
        let settings = &self.state["settings"];
        let title = if self.busy {
            "正在检查连接…"
        } else if ready {
            "设备已连接，可以运行自动化"
        } else if self.pending.is_some() {
            "运行前检查发现网络采集未就绪"
        } else {
            "需要完成设备配置"
        };
        let message = if ready {
            "测试结束后，打开「运行记录 → 用例步骤 → 接口」查看结果。应用需使用系统代理并信任测试证书。"
        } else if !active {
            "电脑代理已停止，请返回配置并重新启动代理。"
        } else if changed {
            "网络已变化，请重新确认电脑和手机地址。"
        } else if self.state["tlsFailure"]["endpoint"] == "app" {
            "应用未能建立 HTTPS 连接。请确认测试应用支持系统代理并信任用户证书。"
        } else if self.state["tlsError"] == true {
            match self.state["tlsFailure"]["reason"].as_str() {
                Some("expired") => "测试证书已过期，请停止采集后重新启动代理并安装新证书。",
                Some("timeout") => "HTTPS 验证超时，请确认代理已保存，再用手机验证连接。",
                Some("unknown_ca") => "手机未信任测试证书。请返回上一步，核对指纹和信任设置。",
                Some("certificate_rejected") => {
                    "手机拒绝了测试证书。请返回上一步核对本次指纹和信任设置。"
                }
                _ => "HTTPS 握手未完成。请核对手机上的代理地址、证书指纹和信任设置，再验证连接。",
            }
        } else if !visited {
            "尚未收到手机访问。请检查同一 Wi-Fi 下的手机 IP 和电脑防火墙，再用测试手机扫码。"
        } else {
            "请用手机打开验证地址，再点「重新检查」。"
        };
        let mut checks = v_flex().gap(px(6.));
        for (label, value, ok) in [
            (
                "电脑代理",
                format!("{} · 8879", settings["bind"].as_str().unwrap_or_default()),
                active,
            ),
            (
                "手机访问",
                settings["peer"].as_str().unwrap_or_default().to_owned(),
                visited,
            ),
            (
                "HTTPS 验证",
                if ready {
                    "检查通过"
                } else if self.busy {
                    "检查中"
                } else {
                    "待验证"
                }
                .to_owned(),
                ready,
            ),
        ] {
            checks = checks.child(
                h_flex()
                    .min_h(px(32.))
                    .gap(px(9.))
                    .child(
                        Icon::new(if ok {
                            Lucide::CircleCheck
                        } else {
                            Lucide::TriangleAlert
                        })
                        .size(px(16.))
                        .text_color(color(if ok {
                            theme::GREEN
                        } else {
                            theme::ACCENT_TEXT
                        })),
                    )
                    .child(label)
                    .child(div().flex_1())
                    .child(detail(value)),
            );
        }
        v_flex()
            .gap(px(15.))
            .child(heading(title))
            .child(checks)
            .when(self.error.is_none(), |el| el.child(note(message, !ready)))
            .child(detail(format!(
                "采集范围　{}\n测试后恢复手机原代理。不再使用时移除测试证书。",
                settings["domains"].as_str().unwrap_or_default()
            )))
    }
    fn mobile(&self, cx: &Context<Self>) -> gpui_kit::Div {
        let article = |title| {
            v_flex()
                .border_t_1()
                .border_color(color(theme::LINE))
                .pt(px(16.))
                .gap(px(6.))
                .child(heading(title))
        };
        v_flex().gap(px(16.)).text_size(px(14.)).line_height(px(22.))
            .child(h_flex().justify_between().child(detail("Test Lab　/　手机端预览")).child(self.button("desktop","返回电脑",cx).ghost()))
            .child(v_flex().child(heading("配置测试手机").text_size(px(20.))).child(detail("请保持手机和电脑在同一网络")))
            .child(article("1　设置自动代理").child(div().rounded(px(8.)).bg(color(theme::RAISED)).p(px(9.)).font_family(theme::mono(cx)).text_size(px(13.)).child(format!("{}/proxy.pac",self.address())))
                .child(format!("长按上方地址复制，记下原来的代理设置。在{}，粘贴地址并保存。",self.wifi())))
            .child(article("2　安装测试证书").child(if self.ios(){"已安装且指纹一致，直接验证连接。首次安装请核对电脑上的 SHA-256 指纹。在「设置 → 通用 → VPN 与设备管理」安装，然后在「设置 → 通用 → 关于本机 → 证书信任设置」开启完全信任。"}else{"已安装且指纹一致，直接验证连接。首次安装请核对电脑上的 SHA-256 指纹。在设置中搜索「安装证书」或「凭据存储」，选择「CA 证书」。测试应用需信任用户证书。"})
                .child(self.button("cert","下载测试证书",cx).w_full().h(px(40.))))
            .child(article("3　验证连接").child("看到「代理已连接」后，回到电脑检查连接。")
                .child(primary(self.button("validate","验证连接",cx)).w_full().h(px(40.))))
            .child(detail("测试后恢复原代理。不再使用时移除测试证书。"))
    }
}
fn heading(title: &'static str) -> gpui_kit::Div {
    div()
        .text_size(px(14.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(title)
}
fn primary(b: Button) -> Button {
    b.bg(color(theme::ACCENT))
        .text_color(color(theme::ACCENT_INK))
        .border_color(color(theme::ACCENT))
}
fn note(msg: impl Into<SharedString>, warn: bool) -> gpui_kit::Div {
    h_flex()
        .items_start()
        .gap(px(9.))
        .px(px(14.))
        .py(px(12.))
        .rounded(px(10.))
        .bg(if warn {
            alpha(theme::ACCENT, 0.08)
        } else {
            color(theme::LANE)
        })
        .child(
            Icon::new(if warn {
                Lucide::TriangleAlert
            } else {
                Lucide::Shield
            })
            .size(px(16.))
            .text_color(color(if warn {
                theme::ACCENT_TEXT
            } else {
                theme::MUTED
            })),
        )
        .child(
            detail(msg)
                .flex_1()
                .text_size(px(12.5))
                .text_color(color(theme::TEXT_2)),
        )
}
impl Render for Panel {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.preview {
            return self.mobile(cx);
        }
        let narrow = w.viewport_size().width < px(520.);
        let project = self
            .target
            .project
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        let gap = if narrow { 4. } else { 9. };
        let mut steps = h_flex()
            .gap(px(gap))
            .text_size(px(if narrow { 12. } else { 12.5 }));
        for (i, label) in ["确认网络", "配置手机", "检查连接"].into_iter().enumerate() {
            let (bg, fg) = if i == self.stage {
                (theme::ACCENT, theme::ACCENT_INK)
            } else if i < self.stage {
                (theme::LANE, theme::GREEN)
            } else {
                (theme::RAISED_2, theme::MUTED)
            };
            steps = steps
                .when(i > 0, |s| {
                    s.child(div().flex_1().h(px(1.)).bg(color(theme::TRACK)))
                })
                .child(
                    h_flex()
                        .gap(px(gap.min(7.)))
                        .text_color(color(if i == self.stage {
                            theme::TEXT
                        } else {
                            theme::MUTED
                        }))
                        .child(
                            h_flex()
                                .size(px(21.))
                                .justify_center()
                                .rounded_full()
                                .bg(color(bg))
                                .text_color(color(fg))
                                .when(i < self.stage, |e| {
                                    e.child(Icon::new(Lucide::Check).size(px(12.)))
                                })
                                .when(i >= self.stage, |e| e.child((i + 1).to_string())),
                        )
                        .child(label),
                );
        }
        let body = match self.stage {
            0 => self.setup(narrow, cx),
            1 => self.phone(narrow, cx),
            _ => self.checks(),
        };
        let mut footer = h_flex()
            .gap(px(10.))
            .flex_wrap()
            .border_t_1()
            .border_color(color(theme::LINE))
            .pt(px(16.))
            .when(self.stage > 0, |f| {
                f.child(
                    self.button("stop", "停止采集", cx)
                        .ghost()
                        .text_color(color(theme::RED)),
                )
            })
            .child(div().flex_1());
        let pending = self.pending.is_some();
        footer = match self.stage {
            0 => footer
                .child(self.button("close", "取消", cx))
                .child(primary(self.button("start", "启动代理", cx))),
            1 => footer.child(primary(self.button("check", "检查连接", cx))),
            _ if self.ready() && self.error.is_none() => footer
                .child(self.button("check", "重新检查", cx))
                .child(primary(self.button(
                    "finish",
                    if pending { "继续运行" } else { "完成" },
                    cx,
                ))),
            _ => footer
                .when(pending, |f| f.child(self.button("skip", "仅运行测试", cx)))
                .child(self.button("back", "返回配置", cx))
                .child(primary(self.button(
                    "check",
                    if self.busy {
                        "检查中…"
                    } else {
                        "重新检查"
                    },
                    cx,
                ))),
        };
        let body = if cx.reduce_motion() {
            body.into_any_element()
        } else {
            body.with_animation(
                ("tl-net-stage", self.stage),
                Animation::new(Duration::from_millis(180))
                    .with_easing(|t| theme::ease(t, [0.2, 0.8, 0.2, 1.])),
                |e, t| e.opacity(t),
            )
            .into_any_element()
        };
        v_flex()
            .gap(px(if narrow { 14. } else { 18. }))
            .text_size(px(13.))
            .line_height(px(20.))
            .child(
                h_flex()
                    .items_start()
                    .gap(px(10.))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap(px(3.))
                            .child(heading("网络采集").text_size(px(17.)))
                            .child(detail(format!("{}　/　{project}", self.title)).truncate()),
                    )
                    .child(
                        Button::new("tl-net-x")
                            .ghost()
                            .accessibility_label("关闭")
                            .icon(Icon::new(Lucide::X).size(px(16.)))
                            .size(px(26.))
                            .on_click(|_, w, cx| w.close_dialog(cx)),
                    ),
            )
            .child(steps)
            .child(body)
            .when_some(self.error.clone(), |el, e| el.child(note(e, true)))
            .child(footer)
    }
}
pub(super) fn open(
    ws: &Dashboard,
    title: String,
    device: Value,
    w: &mut Window,
    cx: &mut Context<Dashboard>,
) {
    dialog(ws, title, device, None, w, cx)
}
pub(super) fn preflight(
    ws: &Dashboard,
    check: Value,
    pending: PendingRun,
    w: &mut Window,
    cx: &mut Context<Dashboard>,
) {
    dialog(
        ws,
        check["title"].as_str().unwrap_or("测试设备").to_owned(),
        check["device"].clone(),
        Some((pending, check["state"].clone())),
        w,
        cx,
    )
}
fn dialog(
    ws: &Dashboard,
    title: String,
    device: Value,
    run: Option<(PendingRun, Value)>,
    w: &mut Window,
    cx: &mut Context<Dashboard>,
) {
    let Some(page) = ws.plugin_surface.open.as_ref() else {
        return;
    };
    let owner = cx.weak_entity();
    let target = page.target.clone();
    let focus = cx.focus_handle();
    let panel = cx.new(|cx| {
        let peer = cx.new(|cx| InputState::new(w, cx).placeholder("填写手机的 IPv4 地址"));
        cx.subscribe(&peer, |s: &mut Panel, input, event, cx| {
            if matches!(event, InputEvent::Change) && s.stage == 0 {
                let peer = input.read(cx).value();
                if !s
                    .cards
                    .iter()
                    .any(|(a, m, _)| *a == s.bind && same_network(a, m, peer.trim()))
                    && let Some((a, _, _)) = s
                        .cards
                        .iter()
                        .find(|(a, m, _)| same_network(a, m, peer.trim()))
                {
                    s.bind = a.clone();
                }
                cx.notify();
            }
        })
        .detach();
        let domains = cx.new(|cx| InputState::new(w, cx).placeholder("例如 api.demo.test"));
        cx.subscribe(&domains, |_: &mut Panel, _, event, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        })
        .detach();
        let mut p = Panel {
            owner,
            target,
            device,
            title,
            peer,
            domains,
            bind: String::new(),
            cards: vec![],
            state: Value::Null,
            stage: 0,
            expanded: false,
            preview: false,
            qr: None,
            busy: false,
            error: None,
            pending: None,
            focus: focus.clone(),
        };
        if let Some((pending, value)) = run {
            p.pending = Some(pending);
            p.apply("preflight", value, w, cx);
        } else {
            p.request("load", w, cx);
        }
        p
    });
    let handle = focus.clone();
    w.open_dialog(cx, move |d, w, cx| {
        let preview = panel.read(cx).preview;
        let padding = if preview {
            24.
        } else if w.viewport_size().width < px(520.) {
            16.
        } else {
            22.
        };
        d.centered()
            .width(px(if preview { 390. } else { 540. }).min(w.viewport_size().width - px(32.)))
            .close_button(false)
            .entrance(DialogEntrance::FadeSlide)
            .rounded(px(if preview { 20. } else { 16. }))
            .p(px(padding))
            .bg(color(if preview { theme::MAIN } else { theme::RAISED }))
            .on_ok(|_, _, _| false)
            .child(
                div()
                    .id("tl-network")
                    .test_support()
                    .track_focus(&handle)
                    .max_h(w.viewport_size().height - px(36. + 2. * padding))
                    .overflow_y_scroll()
                    .child(panel.clone()),
            )
    });
    focus.focus(w, cx);
}

#[test]
fn manual_peer_matches_subnets_and_rejects_the_computer_address() {
    assert!(same_network("192.168.2.1", "255.255.254.0", "192.168.3.2"));
    assert!(!same_network("192.168.2.1", "255.255.255.0", "192.168.3.2"));
    assert!(!same_network("192.168.2.1", "255.255.255.0", "192.168.2.1"));
    assert!(!same_network("192.168.2.1", "255.255.255.0", "192.168."));
}
