//! Case launch is a draft until Start. Device and app choices always travel as a pair.
use super::*;
use gpui_kit::{Div, KeyDownEvent, base::Popover, component::dialog::DialogEntrance};

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Choice {
    platform: String,
    device: String,
    name: String,
    #[serde(default)]
    physical: bool,
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    app_name: String,
    #[serde(default)]
    selected: bool,
    unavailable: Option<String>,
}

impl Choice {
    fn valid(&self) -> bool {
        self.unavailable.is_none() && !self.device.is_empty() && !self.app_id.is_empty()
    }
    fn description(&self) -> String {
        let kind = if self.physical { "真机" } else { "模拟器" };
        let app = if self.app_name.is_empty() {
            &self.app_id
        } else {
            &self.app_name
        };
        [kind, app, self.unavailable.as_deref().unwrap_or_default()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" · ")
    }
}

#[derive(Deserialize)]
struct Options {
    #[serde(default)]
    checking: bool,
    #[serde(default)]
    split: bool,
    #[serde(default)]
    unchanged: bool,
    environment: String,
    targets: Vec<Choice>,
    #[serde(default, rename = "testData")]
    test_data: bool,
}

struct Row {
    platform: String,
    label: String,
    enabled: bool,
    checking: bool,
    request: u64,
    menu_open: Rc<Cell<bool>>,
    preferred: Option<(String, String)>,
    failed: Option<String>,
    choices: Vec<Choice>,
    selected: Option<usize>,
    focus: FocusHandle,
    toggle: FocusHandle,
    menu: FocusHandle,
    cursor: Rc<Cell<Option<usize>>>,
    scroll: ScrollHandle,
}

impl Row {
    // Keep the exact app and device across unplug/replug. A missing pair
    // must not switch to the default for a different phone.
    fn replace(&mut self, options: &Options) -> bool {
        let before = self.choice().map(|c| (c.device.clone(), c.app_id.clone()));
        let cursor = self.cursor.get().and_then(|i| self.choices.get(i)).cloned();
        self.choices = options
            .targets
            .iter()
            .filter(|c| c.platform == self.platform)
            .cloned()
            .collect();
        self.cursor.set(cursor.and_then(|p| {
            self.choices
                .iter()
                .position(|c| c.valid() && c.device == p.device && c.app_id == p.app_id)
        }));
        if self.preferred.is_none() {
            let mut marked = self.choices.iter().filter(|c| c.selected && c.valid());
            if let Some(c) = marked.next().filter(|_| marked.next().is_none()) {
                self.preferred = Some((c.device.clone(), c.app_id.clone()));
            }
        }
        self.selected = self.preferred.as_ref().and_then(|(device, app)| {
            self.choices
                .iter()
                .position(|c| c.valid() && c.device == *device && c.app_id == *app)
        });
        before != self.choice().map(|c| (c.device.clone(), c.app_id.clone()))
    }
    fn choice(&self) -> Option<&Choice> {
        self.choices.get(self.selected?)
    }
}

struct Launch {
    owner: WeakEntity<Dashboard>,
    target: Target,
    item: CatalogItem,
    rows: Vec<Row>,
    environment: Option<String>,
    checking: bool,
    split: bool,
    error: Option<String>,
    test_data: bool,
    consent: bool,
    grant: FocusHandle,
    cancel: FocusHandle,
    start: FocusHandle,
    retry: FocusHandle,
}

pub(crate) fn open(
    page: &Page,
    target: &Target,
    key: &str,
    w: &mut Window,
    cx: &mut Context<Dashboard>,
) {
    let Some(item) = page
        .overview
        .catalog
        .iter()
        .flatten()
        .find(|c| c.catalog_key == key)
        .cloned()
    else {
        return;
    };
    let owner = cx.weak_entity();
    let focus = cx.focus_handle();
    let panel = cx.new(|cx| {
        let rows = item
            .projects
            .iter()
            .filter(|p| p.as_str() != "api" && platform_uses_device(&target.source.platforms, p))
            .map(|id| Row {
                platform: id.clone(),
                label: platform_label(&target.source.platforms, id),
                enabled: item.projects.len() == 1
                    || page
                        .catalog_selection
                        .get(key)
                        .is_none_or(|prev| prev.contains(id)),
                checking: false,
                request: 0,
                menu_open: Rc::new(Cell::new(false)),
                preferred: None,
                failed: None,
                choices: vec![],
                selected: None,
                focus: cx.focus_handle().tab_index(0).tab_stop(true),
                toggle: cx.focus_handle().tab_index(0).tab_stop(true),
                menu: cx.focus_handle(),
                cursor: Rc::new(Cell::new(None)),
                scroll: ScrollHandle::new(),
            })
            .collect();
        let mut panel = Launch {
            owner,
            target: target.clone(),
            item,
            rows,
            environment: None,
            checking: false,
            split: false,
            error: None,
            test_data: false,
            consent: false,
            grant: cx.focus_handle().tab_index(0).tab_stop(true),
            cancel: cx.focus_handle().tab_index(0).tab_stop(true),
            start: cx.focus_handle().tab_index(0).tab_stop(true),
            retry: cx.focus_handle().tab_index(0).tab_stop(true),
        };
        panel.load(w, cx);
        panel
    });
    let handle = focus.clone();
    w.open_dialog(cx, move |d, w, _| {
        let enter = panel.downgrade();
        let padding = if w.viewport_size().width <= px(410.) {
            14.
        } else {
            22.
        };
        d.centered()
            .width(px(430.).min(w.viewport_size().width - px(32.)))
            .close_button(false)
            .entrance(DialogEntrance::Fade)
            .rounded(px(16.))
            .p(px(padding))
            .bg(color(theme::DIALOG))
            .on_ok(move |_, w, cx| {
                let _ = enter.update(cx, |panel, cx| panel.enter(w, cx));
                false
            })
            .child(
                div()
                    .id("tl-launch-dialog")
                    .test_support()
                    .track_focus(&handle)
                    .tab_group()
                    .max_h(w.viewport_size().height - px(36. + 2. * padding))
                    .overflow_y_scroll()
                    .child(panel.clone()),
            )
    });
    focus.focus(w, cx);
}

impl Launch {
    fn enter(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.cancel.is_focused(w) {
            w.close_dialog(cx);
        } else if self.start.is_focused(w) {
            self.submit(w, cx);
        } else if self.error.is_some() && self.retry.is_focused(w) {
            self.load(w, cx);
        } else if self.test_data && self.grant.is_focused(w) {
            self.toggle(None, cx);
        } else if let Some(slot) = self.rows.iter().position(|row| row.toggle.is_focused(w)) {
            self.toggle(Some(slot), cx);
        }
    }

    fn load(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.consent = false;
        let target = self.target.clone();
        let key = self.item.catalog_key.clone();
        self.error = None;
        self.checking = true;
        self.split = false;
        for row in &mut self.rows {
            row.request += 1;
            row.checking = false;
            row.failed = None;
        }
        cx.notify();
        cx.spawn_in(w, async move |weak, cx| {
            for refresh in [false, true] {
                let target = target.clone();
                let args = json!({"section":"launchOptions","catalogKey":key,"refresh":refresh,"platform":"all"});
                let result = cx
                    .background_spawn(async move {
                        let value = target.read_tool(&target.source.list, &args)?;
                        serde_json::from_value::<Options>(value)
                            .map_err(|e| format!("无法读取设备与应用，{e}"))
                    })
                    .await;
                let again = weak.update_in(cx, |panel, w, cx| {
                    match result {
                        Ok(options) if refresh && options.checking => {
                            panel.error = Some("设备检查未完成，请重试".into());
                        }
                        Ok(options) => {
                            if panel.environment.as_ref() != Some(&options.environment)
                                || options.test_data != panel.test_data
                            {
                                panel.consent = false;
                            }
                            panel.split = options.split;
                            panel.checking = options.checking && !options.split;
                            panel.test_data = options.test_data;
                            for row in &mut panel.rows {
                                if row.replace(&options) && row.enabled {
                                    panel.consent = false;
                                }
                            }
                            panel.environment = Some(options.environment);
                            if panel.split {
                                for slot in 0..panel.rows.len() {
                                    panel.refresh_row(slot, w, cx);
                                }
                            }
                        }
                        Err(e) => panel.error = Some(e),
                    }
                    cx.notify();
                    panel.checking && panel.error.is_none()
                });
                if !again.unwrap_or(false) {
                    break;
                }
            }
        })
        .detach();
    }

    // The service starts a separate job per OS. A poll only collects its
    // result, so one slow platform cannot occupy the shared read channel.
    fn refresh_row(&mut self, slot: usize, w: &mut Window, cx: &mut Context<Self>) {
        if !self.split || self.error.is_some() {
            return;
        }
        let row = &mut self.rows[slot];
        if row.checking {
            return;
        }
        row.request += 1;
        row.checking = true;
        row.failed = None;
        let ticket = row.request;
        let menu_open = row.menu_open.clone();
        let platform = row.platform.clone();
        let target = self.target.clone();
        let key = self.item.catalog_key.clone();
        cx.notify();
        cx.spawn_in(w, async move |weak, cx| {
            let mut refresh = true;
            let mut watch = false;
            let mut polls = 0;
            loop {
                if watch || polls > 0 {
                    let delay = if watch {
                        800
                    } else if polls < 6 {
                        100
                    } else {
                        350
                    };
                    cx.background_executor()
                        .timer(Duration::from_millis(delay))
                        .await;
                }
                if watch && !menu_open.get() {
                    return;
                }
                let current = weak.read_with(cx, |panel, _| {
                    panel.rows[slot].request == ticket && panel.error.is_none()
                });
                if !current.unwrap_or(false) {
                    return;
                }
                let args = json!({
                    "section": "launchOptions", "platform": platform, "catalogKey": key,
                    "refresh": refresh, "watch": watch || (refresh && menu_open.get())
                });
                let target = target.clone();
                let result = cx
                    .background_spawn(async move {
                        let value = target.read_tool(&target.source.list, &args)?;
                        serde_json::from_value::<Options>(value)
                            .map_err(|e| format!("无法读取设备与应用，{e}"))
                    })
                    .await;
                refresh = false;
                if watch && matches!(&result, Ok(options) if options.unchanged) {
                    continue;
                }
                if polls < 90 && matches!(&result, Ok(options) if options.checking) {
                    watch = false;
                    polls += 1;
                    continue;
                }
                let success = weak.update(cx, |panel, cx| {
                    let row = &mut panel.rows[slot];
                    if row.request != ticket {
                        return false;
                    }
                    row.checking = false;
                    match result {
                        Ok(options) if options.checking => {
                            row.failed = Some("设备检查超时，请重新打开选择列表".into());
                        }
                        Ok(options)
                            if panel.environment.as_ref() != Some(&options.environment)
                                || panel.test_data != options.test_data =>
                        {
                            panel.error = Some("运行环境已变化，请重试".into());
                            panel.consent = false;
                        }
                        Ok(options) => {
                            if row.replace(&options) && row.enabled {
                                panel.consent = false;
                            }
                        }
                        Err(error) => row.failed = Some(error),
                    }
                    if row.failed.is_some() {
                        row.selected = None;
                        row.choices.clear();
                        row.cursor.set(None);
                        if row.enabled {
                            panel.consent = false;
                        }
                    }
                    cx.notify();
                    row.failed.is_none() && panel.error.is_none()
                });
                if !success.unwrap_or(false) || !menu_open.get() {
                    break;
                }
                watch = true;
                polls = 0;
            }
        })
        .detach();
    }

    fn projects(&self) -> Vec<String> {
        self.item
            .projects
            .iter()
            .filter(|p| !self.rows.iter().any(|r| r.platform == **p && !r.enabled))
            .cloned()
            .collect()
    }

    fn needs_consent(&self) -> bool {
        self.test_data && self.rows.iter().any(|row| row.enabled)
    }
    fn args(&self, projects: &[String]) -> Option<Value> {
        let env = self.environment.as_deref()?;
        if self.checking
            || self.error.is_some()
            || projects.is_empty()
            || (self.needs_consent() && !self.consent)
        {
            return None;
        }
        let mut args = json!({"catalogLaunch":true,"catalogKey":self.item.catalog_key,"purpose":"regression","environment":env,"projects":projects});
        if self.needs_consent() && self.consent {
            args["allowTestData"] = json!(true);
        }
        for row in self.rows.iter().filter(|r| r.enabled) {
            if row.checking || row.failed.is_some() {
                return None;
            }
            let choice = row.choice().filter(|c| c.valid())?;
            args[format!("{}Device", row.platform)] = json!(choice.device);
            args["appIds"][&row.platform] = json!(choice.app_id);
        }
        Some(args)
    }
    fn submit(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let projects = self.projects();
        let Some(args) = self.args(&projects) else {
            return;
        };
        let key = &self.item.catalog_key;
        let _ = self.owner.update(cx, |ws, cx| {
            let Some(page) = ws
                .plugin_surface
                .open
                .as_mut()
                .filter(|p| p.target == self.target)
                .and_then(|p| p.reports.as_mut())
            else {
                return;
            };
            if page.starting {
                return;
            }
            if !self.target.active()
                || !page.overview.catalog.iter().flatten().any(|i| {
                    i.catalog_key == *key
                        && i.projects == self.item.projects
                        && i.title == self.item.title
                })
            {
                w.close_dialog(cx);
                w.push_notification("用例已变更，请重新选择用例", cx);
                return;
            }
            let notice = page.launch_notice(key, &projects, &self.target.source.platforms);
            page.catalog_selection.insert(key.clone(), projects);
            w.close_dialog(cx);
            ws.start_desktop_tests(
                &self.target,
                self.target.source.start.clone(),
                args,
                Some(notice),
                w,
                cx,
            );
        });
    }
    fn choose(
        &mut self,
        slot: usize,
        picked: Option<&Choice>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let row = &mut self.rows[slot];
        if let Some(choice) = picked {
            if let Some(index) = row
                .choices
                .iter()
                .position(|c| c.valid() && c.device == choice.device && c.app_id == choice.app_id)
            {
                if row.selected != Some(index) {
                    self.consent = false;
                }
                row.selected = Some(index);
                row.preferred = Some((choice.device.clone(), choice.app_id.clone()));
                row.focus.focus(w, cx);
                cx.notify();
            }
        } else {
            w.close_dialog(cx);
            let _ = self
                .owner
                .update(cx, |ws, cx| ws.test_report_select(Select::Tab(2), w, cx));
        }
    }
    fn picker(&self, slot: usize, narrow: bool, cx: &mut Context<Self>) -> AnyElement {
        let row = &self.rows[slot];
        let name = if self.environment.is_none() && self.error.is_none() {
            "正在读取设备与应用…".to_owned()
        } else {
            row.choice()
                .map_or("选择设备与应用", |c| &c.name)
                .to_owned()
        };
        let detail = if let Some(error) = &row.failed {
            Some(error.clone())
        } else if self.environment.is_some()
            && (self.checking || row.checking)
            && self.error.is_none()
        {
            Some("正在检查设备与应用…".to_owned())
        } else {
            row.choice().map(Choice::description)
        };
        let trigger = h_flex()
            .id(("tl-launch-pick", slot))
            .test_support()
            .role(Role::Button)
            .aria_label(format!("{}，{}", row.label, name))
            .w_full()
            .min_w_0()
            .p(px(7.))
            .gap(px(10.))
            .rounded(px(7.))
            .when(narrow, |s| s.justify_between())
            .when(!narrow, |s| s.justify_end())
            .text_color(color(theme::TEXT_2))
            .text_size(px(13.))
            .child(
                v_flex()
                    .min_w_0()
                    .when(!narrow, |s| s.text_right())
                    .child(name)
                    .when_some(detail, |s, t| {
                        s.child(
                            div()
                                .mt(px(3.))
                                .text_color(color(theme::MUTED))
                                .text_size(px(12.))
                                .child(t),
                        )
                    }),
            )
            .child(
                Icon::new(Lucide::ChevronDown)
                    .size(px(14.))
                    .text_color(color(theme::MUTED)),
            );
        if !row.enabled || self.environment.is_none() {
            return trigger.flex_1().opacity(0.45).into_any_element();
        }
        let trigger = trigger
            .track_focus(&row.focus)
            .cursor_pointer()
            .focus_visible(|s| s.border_1().border_color(color(theme::ACCENT)));
        let menu_focus = row.menu.clone();
        let mut options = row.choices.clone();
        let checking = self.split && row.checking;
        if checking {
            for c in &mut options {
                c.unavailable = Some("正在检查…".into());
            }
        }
        let refresh = cx.weak_entity();
        let menu_open = row.menu_open.clone();
        let title = format!("{} 设备与应用", row.label);
        let selected = row.selected;
        let owner = cx.weak_entity();
        let cursor = row.cursor.clone();
        let reset = cursor.clone();
        let scroll = row.scroll.clone();
        Popover::new(format!("tl-launch-popup-{slot}"))
            .flex_1()
            .min_w_0()
            .when(narrow, |s| s.flex_none().w_full())
            .anchor(gpui_kit::Anchor::TopRight)
            .offset(px(6.))
            .track_focus(&menu_focus)
            .on_open_change(move |open, w, cx| {
                reset.set(None);
                menu_open.set(*open);
                if *open {
                    let _ = refresh.update(cx, |panel, cx| panel.refresh_row(slot, w, cx));
                }
            })
            .trigger_with(move |_, _, _| trigger.into_any_element())
            .content(move |_, w, cx| {
                let popover = cx.entity();
                let choose = {
                    let popover = popover.clone();
                    let owner = owner.clone();
                    let displayed = options.clone();
                    Rc::new(move |i: usize, w: &mut Window, cx: &mut App| {
                        popover.update(cx, |p, cx| p.dismiss(w, cx));
                        let _ = owner.update(cx, |s, cx| s.choose(slot, displayed.get(i), w, cx));
                    })
                };
                let mut available = options
                    .iter()
                    .enumerate()
                    .filter_map(|(i, c)| c.valid().then_some(i))
                    .collect::<Vec<_>>();
                let manage = available.is_empty() && !checking;
                if manage {
                    available.push(options.len())
                }
                let current = cursor.get();
                let cursor = cursor.clone();
                let keyboard = choose.clone();
                let handle = scroll.clone();
                let mut menu = v_flex()
                    .id("tl-launch-menu")
                    .test_support()
                    .role(Role::Menu)
                    .track_focus(&menu_focus)
                    .w(px(286.).min(w.viewport_size().width - px(16.)))
                    .max_h(px(320.).min(w.viewport_size().height * 0.45))
                    .overflow_y_scroll()
                    .track_scroll(&scroll)
                    .p(px(6.))
                    .rounded(px(12.))
                    .bg(color(theme::MENU))
                    .border_1()
                    .border_color(color(theme::MENU_BORDER))
                    .shadow_lg()
                    .child(
                        div()
                            .flex_none()
                            .p(px(8.))
                            .text_size(px(12.))
                            .text_color(color(theme::MUTED))
                            .child(if checking && options.is_empty() {
                                "正在读取设备与应用…".to_owned()
                            } else {
                                title.clone()
                            }),
                    )
                    .on_key_down(move |event: &KeyDownEvent, w, cx| {
                        let back = match event.keystroke.key.as_str() {
                            "up" => true,
                            "down" => false,
                            "tab" => event.keystroke.modifiers.shift,
                            "enter" | "space" => {
                                cx.stop_propagation();
                                if let Some(i) = cursor.get() {
                                    keyboard(i, w, cx)
                                }
                                return;
                            }
                            _ => return,
                        };
                        cx.stop_propagation();
                        let at = available.iter().position(|i| Some(*i) == cursor.get());
                        let count = available.len();
                        if count == 0 {
                            return;
                        }
                        let next = if back {
                            (at.unwrap_or(0) + count - 1) % count
                        } else {
                            (at.unwrap_or(count - 1) + 1) % count
                        };
                        let i = available[next];
                        cursor.set(Some(i));
                        handle.scroll_to_item(i + 1);
                        popover.update(cx, |_, cx| cx.notify());
                    });
                for (i, entry) in options
                    .iter()
                    .map(Some)
                    .chain(manage.then_some(None))
                    .enumerate()
                {
                    let choose = choose.clone();
                    let name = entry.map_or("管理设备", |o| &o.name).to_owned();
                    menu = menu.child(
                        h_flex()
                            .id(("tl-launch-option", i))
                            .test_support()
                            .role(Role::MenuItem)
                            .aria_label(name.clone())
                            .flex_none()
                            .gap(px(8.))
                            .py(px(9.))
                            .px(px(12.))
                            .rounded(px(8.))
                            .text_color(color(theme::TEXT_2))
                            .text_size(px(13.))
                            .when(current == Some(i), |s| s.bg(color(theme::MENU_HOVER)))
                            .when(!entry.is_none_or(Choice::valid), |s| s.opacity(0.65))
                            .when(entry.is_none_or(Choice::valid), |s| {
                                s.cursor_pointer()
                                    .on_click(move |_, w, cx| choose(i, w, cx))
                            })
                            .child(v_flex().flex_1().min_w_0().child(name).when_some(
                                entry,
                                |s, o| {
                                    s.child(
                                        div()
                                            .mt(px(3.))
                                            .text_color(color(theme::MUTED))
                                            .text_size(px(12.))
                                            .child(o.description()),
                                    )
                                },
                            ))
                            .when(selected == Some(i), |s| {
                                s.child(
                                    Icon::new(Lucide::Check)
                                        .size(px(14.))
                                        .text_color(color(theme::ACCENT_TEXT)),
                                )
                            }),
                    );
                }
                menu
            })
            .into_any_element()
    }

    fn toggle(&mut self, slot: Option<usize>, cx: &mut Context<Self>) {
        if let Some(slot) = slot {
            self.rows[slot].enabled = !self.rows[slot].enabled;
            self.consent = false;
        } else {
            self.consent = !self.consent;
        }
        cx.notify();
    }

    fn checkbox(&self, slot: Option<usize>, cx: &mut Context<Self>) -> AnyElement {
        let (id, label, checked) = match slot {
            Some(i) => (
                ElementId::from(("tl-launch-platform", i)),
                self.rows[i].label.clone(),
                self.rows[i].enabled,
            ),
            None => (
                ElementId::from("tl-launch-consent"),
                "仅本次允许修改并恢复当前测试账号的数据".to_owned(),
                self.consent,
            ),
        };
        h_flex()
            .id(id)
            .test_support()
            .role(Role::Button)
            .aria_label(format!(
                "{label}，{}",
                if checked { "已选择" } else { "未选择" }
            ))
            .flex_none()
            .border_1()
            .border_color(alpha(theme::ACCENT, 0.))
            .when(slot.is_some(), |s| {
                s.gap(px(10.))
                    .p(px(6.))
                    .rounded(px(7.))
                    .text_size(px(14.))
                    .font_weight(FontWeight::MEDIUM)
            })
            .when(slot.is_none(), |s| {
                s.mt(px(14.))
                    .gap(px(8.))
                    .p(px(3.))
                    .rounded(px(6.))
                    .text_size(px(13.))
            })
            .when(slot.is_none() || self.item.projects.len() > 1, |s| {
                s.track_focus(slot.map_or(&self.grant, |i| &self.rows[i].toggle))
                    .cursor_pointer()
                    .focus_visible(|s| s.border_color(color(theme::ACCENT)))
                    .on_click(cx.listener(move |s, _, _, cx| s.toggle(slot, cx)))
                    .on_key_down(cx.listener(move |s, e: &KeyDownEvent, _, cx| {
                        if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                            cx.stop_propagation();
                            s.toggle(slot, cx);
                        }
                    }))
            })
            .child(
                h_flex()
                    .flex_none()
                    .justify_center()
                    .size(px(15.))
                    .rounded(px(4.))
                    .border_1()
                    .border_color(color(theme::FAINT))
                    .when(checked, |s| {
                        s.bg(color(theme::ACCENT))
                            .border_color(color(theme::ACCENT))
                            .child(
                                Icon::new(Lucide::Check)
                                    .size(px(12.))
                                    .text_color(color(theme::ACCENT_INK)),
                            )
                    }),
            )
            .child(label)
            .into_any_element()
    }

    fn row(&self, slot: usize, narrow: bool, cx: &mut Context<Self>) -> Div {
        let toggle = self.checkbox(Some(slot), cx);
        h_flex()
            .min_h(px(66.))
            .gap(px(10.))
            .when(slot > 0, |s| {
                s.border_t_1().border_color(color(theme::LINE))
            })
            .when(narrow, |s| s.flex_col().items_start().gap_0().py(px(5.)))
            .child(toggle)
            .child(self.picker(slot, narrow, cx))
    }
}
impl Render for Launch {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let narrow = w.viewport_size().width <= px(410.);
        let ready = self.args(&self.projects()).is_some();
        v_flex()
            .w_full()
            .text_color(color(theme::TEXT))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_size(px(17.))
                    .child("运行用例"),
            )
            .child(
                div()
                    .mt(px(5.))
                    .text_color(color(theme::MUTED))
                    .text_size(px(13.))
                    .child(self.item.title.clone()),
            )
            .when(!self.rows.is_empty(), |s| {
                s.child(
                    v_flex()
                        .mt(px(20.))
                        .bg(color(theme::LANE))
                        .px(px(13.))
                        .border_1()
                        .border_color(color(theme::LINE_SOFT))
                        .rounded(px(11.))
                        .children((0..self.rows.len()).map(|i| self.row(i, narrow, cx))),
                )
            })
            .when(self.test_data, |s| s.child(self.checkbox(None, cx)))
            .when_some(self.error.clone(), |s, e| {
                s.child(
                    h_flex()
                        .mt(px(10.))
                        .gap(px(8.))
                        .child(
                            div()
                                .flex_1()
                                .text_size(px(13.))
                                .text_color(color(theme::RED))
                                .child(e),
                        )
                        .child(
                            action_style("tl-launch-retry", None, "重试", false, false)
                                .track_focus(&self.retry)
                                .on_key_down(cx.listener(|s, e: &KeyDownEvent, w, cx| {
                                    if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                                        cx.stop_propagation();
                                        s.load(w, cx);
                                    }
                                }))
                                .on_click(cx.listener(|s, _, w, cx| s.load(w, cx))),
                        ),
                )
            })
            .child(
                h_flex()
                    .justify_end()
                    .mt(px(20.))
                    .gap(px(8.))
                    .child(
                        action_style("tl-launch-cancel", None, "取消", false, false)
                            .track_focus(&self.cancel)
                            .h(px(32.))
                            .px(px(14.))
                            .text_size(px(13.5))
                            .on_click(|_, w, cx| w.close_dialog(cx))
                            .on_key_down(|e: &KeyDownEvent, w, cx| {
                                if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                                    cx.stop_propagation();
                                    w.close_dialog(cx)
                                }
                            }),
                    )
                    .child(
                        action_style(
                            "tl-launch-submit",
                            Some(Icon::new(Lucide::Play).size(px(14.)).into_any_element()),
                            "开始运行",
                            true,
                            false,
                        )
                        .h(px(32.))
                        .px(px(14.))
                        .text_size(px(13.5))
                        .when(!ready, |s| s.opacity(0.45).tab_stop(false).cursor_default())
                        .when(ready, |s| {
                            s.track_focus(&self.start)
                                .on_click(cx.listener(|s, _, w, cx| s.submit(w, cx)))
                                .on_key_down(cx.listener(|s, e: &KeyDownEvent, w, cx| {
                                    if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                                        cx.stop_propagation();
                                        s.submit(w, cx)
                                    }
                                }))
                        }),
                    ),
            )
    }
}
