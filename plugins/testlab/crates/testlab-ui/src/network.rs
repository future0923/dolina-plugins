use super::*;
use gpui_kit::Entity;
use gpui_kit::base::Disableable;
use gpui_kit::component::{
    button::Button,
    dialog::DialogEntrance,
    input::{Input, InputState},
};

struct Panel {
    owner: WeakEntity<Dashboard>,
    target: Target,
    device: Value,
    title: String,
    fields: [Entity<InputState>; 3],
    state: Value,
    busy: bool,
    error: Option<String>,
}
impl Panel {
    fn request(&mut self, op: &'static str, w: &mut Window, cx: &mut Context<Self>) {
        if self.busy || !self.target.active() {
            return;
        }
        self.busy = true;
        self.error = None;
        let target = self.target.clone();
        let mut args = self.device.clone();
        args["action"] = json!(op);
        if op == "start" {
            for (key, value) in ["bind", "peer", "domains"].into_iter().zip(&self.fields) {
                args[key] = json!(value.read(cx).value().trim());
            }
        }
        let owner = self.owner.clone();
        cx.spawn_in(w, async move |this, cx| {
            let task = target.clone();
            let result = cx
                .background_spawn(async move {
                    if op == "check" || op == "load" {
                        args.as_object_mut().unwrap().remove("action");
                        task.read_tool("network_status", &args)
                    } else {
                        let result = task.call("network_configure", args)?;
                        if let Some(data) = result.get("structuredContent") {
                            Ok(data.clone())
                        } else {
                            serde_json::from_str(
                                result["content"][0]["text"].as_str().unwrap_or_default(),
                            )
                            .map_err(|_| "代理状态格式无效".to_owned())
                        }
                    }
                })
                .await;
            let _ = this.update_in(cx, |s, w, cx| {
                s.busy = false;
                match result {
                    Err(error) => s.error = Some(error),
                    Ok(value) => {
                        s.state = value;
                        if op == "load" || op == "stop" {
                            for (key, field) in
                                ["bind", "peer", "domains"].into_iter().zip(&s.fields)
                            {
                                if let Some(value) = s.state["settings"][key].as_str() {
                                    field.update(cx, |input, cx| {
                                        input.set_value(value.to_owned(), w, cx)
                                    });
                                }
                            }
                        }
                        if op == "check" && s.state["state"] != "connected" {
                            s.error = Some(
                                if s.state["tlsError"] == true {
                                    "HTTPS 无法解析，请检查测试证书"
                                } else {
                                    "等待设备访问连接检查地址"
                                }
                                .into(),
                            );
                        }
                    }
                }
                cx.notify();
            });
            let _ = owner.update_in(cx, |ws, w, cx| {
                if ws
                    .plugin_surface
                    .open
                    .as_ref()
                    .is_some_and(|o| o.target == target)
                {
                    ws.refresh_fleet(w, cx);
                }
            });
        })
        .detach();
        cx.notify();
    }
}
impl Render for Panel {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let state = self.state["state"].as_str().unwrap_or("");
        let active = matches!(state, "connected" | "waiting");
        let status = match state {
            "connected" => "检查通过",
            "waiting" => "等待设备",
            _ => "未开启",
        };
        let project = self
            .target
            .project
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        let mut panel = v_flex()
            .w_full()
            .gap(px(14.))
            .text_size(px(13.))
            .child(
                h_flex()
                    .gap(px(10.))
                    .child(
                        div()
                            .text_size(px(16.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("网络采集"),
                    )
                    .child(detail(status).text_color(color(if state == "connected" {
                        theme::GREEN
                    } else {
                        theme::MUTED
                    })))
                    .child(div().flex_1())
                    .child(
                        Button::new("tl-net-close")
                            .outline()
                            .label("关闭")
                            .on_click(|_, w, cx| w.close_dialog(cx)),
                    ),
            )
            .child(
                v_flex()
                    .gap(px(4.))
                    .child(
                        div()
                            .font_weight(FontWeight::MEDIUM)
                            .child(self.title.clone()),
                    )
                    .child(detail(format!("仅在 {project} 使用这台设备运行测试时记录"))),
            );
        if active {
            let bind = self.state["settings"]["bind"].as_str().unwrap_or_default();
            let domains = self.state["settings"]["domains"]
                .as_str()
                .unwrap_or_default();
            for (label, url) in [
                (
                    "1　将这台设备的 Wi-Fi 代理设为自动",
                    format!("http://{bind}:8879/proxy.pac"),
                ),
                (
                    "2　在测试设备上安装并信任本次测试证书",
                    format!("http://{bind}:8879/ca.cer"),
                ),
            ] {
                panel = panel
                    .child(div().child(label))
                    .child(detail(url).font_family(theme::mono(cx)));
            }
            if self.device["platform"] == "ios" {
                panel = panel.child(detail("iOS 安装后，前往「设置 → 通用 → 关于本机 → 证书信任设置」，核对指纹后仅对本次证书开启完全信任。重启代理后证书会更换。").id("tl-ios-trust").test_support());
            }
            if let Some(fp) = self.state["fingerprint"]
                .as_str()
                .filter(|fp| fp.len() == 64 && fp.bytes().all(|c| c.is_ascii_hexdigit()))
            {
                let (first, second) = fp.split_at(32);
                panel = panel.child(
                    detail(format!("SHA-256　{first}\n{second}"))
                        .font_family(theme::mono(cx))
                        .id("tl-net-fingerprint")
                        .test_support(),
                );
            }
            panel = panel
                .child(div().child("3　在设备浏览器访问以下地址，再检查连接"))
                .child(detail("https://check.testlab.test/").font_family(theme::mono(cx)));
            panel = panel.child(detail(format!(
                "仅采集 {domains} · 结束后恢复原代理并移除证书"
            )));
        } else {
            let field = |i: usize, label: &'static str| {
                v_flex()
                    .min_w_0()
                    .flex_1()
                    .gap(px(5.))
                    .child(detail(label))
                    .child(
                        Styled::h(Input::new(&self.fields[i]), px(34.))
                            .w_full()
                            .text_size(px(13.))
                            .rounded(px(8.))
                            .aria_label(label)
                            .disabled(self.busy),
                    )
            };
            panel=panel.child(h_flex().gap(px(10.)).child(field(0,"电脑 IP")).child(field(1,"设备 IP")))
                .child(field(2,"测试域名（逗号分隔）").flex_none())
                .child(detail("两端连接同一网络。只采集指定域名的脱敏摘要，下一步将引导你配置代理和证书。仅用于已授权的测试设备。"));
        }
        let action = |op: &'static str, label: &'static str, primary: bool| {
            Button::new(SharedString::from(format!("tl-net-{op}")))
                .outline()
                .label(label)
                .when(primary, |b| {
                    b.bg(color(theme::ACCENT))
                        .text_color(color(theme::ACCENT_INK))
                        .border_color(color(theme::ACCENT))
                })
                .disabled(self.busy)
                .on_click(cx.listener(move |s, _, w, cx| s.request(op, w, cx)))
        };
        panel
            .when_some(self.error.clone(), |p, e| {
                p.child(detail(e).text_color(color(theme::RED)))
            })
            .child(
                h_flex()
                    .gap(px(8.))
                    .justify_end()
                    .when(active, |r| {
                        r.child(action("stop", "停止采集", false)).child(action(
                            "check",
                            "检查连接",
                            true,
                        ))
                    })
                    .when(!active, |r| r.child(action("start", "启动代理", true))),
            )
    }
}
pub(super) fn open(
    ws: &Dashboard,
    title: String,
    device: Value,
    w: &mut Window,
    cx: &mut Context<Dashboard>,
) {
    let Some(page) = ws.plugin_surface.open.as_ref() else {
        return;
    };
    let owner = cx.weak_entity();
    let target = page.target.clone();
    let panel = cx.new(|cx| {
        let fields = ["192.168.1.10", "192.168.1.20", "api.demo.test"]
            .map(|hint| cx.new(|cx| InputState::new(w, cx).placeholder(hint)));
        let mut p = Panel {
            owner,
            target,
            title,
            fields,
            device,
            state: Value::Null,
            busy: false,
            error: None,
        };
        p.request("load", w, cx);
        p
    });
    let focus = cx.focus_handle();
    let handle = focus.clone();
    w.open_dialog(cx, move |d, w, _| {
        d.centered()
            .width(px(468.).min(w.viewport_size().width - px(36.)))
            .close_button(false)
            .entrance(DialogEntrance::FadeSlide)
            .rounded(px(14.))
            .p(px(20.))
            .bg(color(theme::RAISED))
            .on_ok(|_, _, _| false)
            .child(
                div()
                    .id("tl-network")
                    .test_support()
                    .track_focus(&handle)
                    .max_h(w.viewport_size().height * 0.8)
                    .overflow_y_scroll()
                    .child(panel.clone()),
            )
    });
    focus.focus(w, cx);
}
