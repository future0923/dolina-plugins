//! The project's team on the Test page: the header chip, the sync bar above
//! the case list and the connect, publish, member and project dialogs.
//! Credentials go only through `team_bind`, a user-gesture tool.
use super::*;
use gpui_kit::base::{Disableable, Popover};
use gpui_kit::component::{
    button::Button,
    dialog::DialogEntrance,
    input::{Input, InputEvent, InputState},
};
use gpui_kit::{Div, Entity, Focusable as _, KeyDownEvent};

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Known {
    connection: String,
    label: String,
    host: String,
    port: Value,
    database: String,
    used_by: Vec<String>,
}
#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct Version {
    pub(crate) version: i64,
    actor: String,
    at: Option<String>,
    what: Vec<String>,
}
#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct Change {
    path: String,
    kind: String,
    add: usize,
    del: usize,
}
/// `team_status`. A project is local, or bound to one team project.
#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct Status {
    pub(crate) step: String,
    pub(crate) project: String,
    teams: Vec<Known>,
    team: Option<Known>,
    pub(crate) actor: Option<String>,
    admin: bool,
    head: Option<Version>,
    pub(crate) version: i64,
    changes: Vec<Change>,
    pub(crate) unpublished: usize,
    /// Files an update marked because both sides changed them.
    conflicts: Vec<String>,
    error: Option<String>,
}
impl Status {
    pub(crate) fn bound(&self) -> bool {
        self.step != "local" && self.team.is_some()
    }
    pub(crate) fn label(&self) -> String {
        self.team.as_ref().map(|t| t.label.clone()).unwrap_or_default()
    }
    pub(crate) fn newer_version(&self) -> Option<i64> {
        self.newer().map(|h| h.version)
    }
    fn newer(&self) -> Option<&Version> {
        self.head.as_ref().filter(|h| self.step == "active" && h.version > self.version)
    }
}

fn sub(s: impl Into<SharedString>) -> Div {
    div()
        .mt(px(8.))
        .text_size(px(13.))
        .line_height(px(20.))
        .text_color(color(theme::MUTED))
        .child(s.into())
}
fn clock(at: &str) -> String {
    let Ok(time) = chrono::DateTime::parse_from_rfc3339(at) else {
        return String::new();
    };
    let local = time.with_timezone(&chrono::Local);
    if local.date_naive() == chrono::Local::now().date_naive() {
        local.format("%H:%M").to_string()
    } else {
        local.format("%m-%d %H:%M").to_string()
    }
}
/// Initial passwords are random and editable.
fn password() -> String {
    const SET: &[u8] = b"abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let bytes = *uuid::Uuid::new_v4().as_bytes();
    let pick = |i: usize| SET[bytes[i] as usize % SET.len()] as char;
    format!(
        "{}-{}",
        (0..4).map(pick).collect::<String>(),
        (4..8).map(pick).collect::<String>()
    )
}
fn small(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    busy: bool,
) -> impl IntoElement + StatefulInteractiveElement + Styled + gpui_kit::ParentElement {
    let label = label.into();
    h_flex()
        .id(id)
        .test_support()
        .role(Role::Button)
        .aria_label(label.clone())
        .tab_index(0)
        .flex_none()
        .h(px(26.))
        .px(px(10.))
        .rounded(px(7.))
        .border_1()
        .border_color(color(theme::LINE))
        .bg(color(theme::RAISED))
        .text_size(px(12.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(color(theme::TEXT_2))
        .cursor_pointer()
        .hover(|s| s.bg(color(theme::HOVER)))
        .focus_visible(|s| s.border_color(color(theme::ACCENT)))
        .when(busy, |s| s.opacity(0.5))
        .child(label)
}
fn pressed(e: &KeyDownEvent) -> bool {
    matches!(e.keystroke.key.as_str(), "enter" | "space")
}

// ---- Header chip, its menu and the sync bar -----------------------------

pub(super) fn chip(page: &Page, cx: &mut Context<Dashboard>) -> Option<AnyElement> {
    let status = page.team.as_ref()?;
    let focus = page.team_focus.as_ref()?;
    let bound = status.bound();
    let name = if bound {
        format!("团队 {}", status.label())
    } else {
        "只在本机".to_owned()
    };
    Some(
        h_flex()
            .id("tl-team")
            .track_scroll(&page.team_anchor)
            .test_support()
            .role(Role::Button)
            .track_focus(focus)
            .tab_index(0)
            .aria_label(format!("{name}，团队菜单"))
            .cursor_pointer()
            .rounded(px(5.))
            .px(px(4.))
            .py(px(1.))
            .gap(px(2.))
            .text_size(px(12.))
            .text_color(color(theme::TEXT_2))
            .border_1()
            .border_color(alpha(theme::ACCENT, 0.))
            .hover(|s| s.bg(color(theme::HOVER)))
            .focus_visible(|s| s.border_color(color(theme::ACCENT)))
            .when(bound, |el| {
                el.child(Icon::new(Lucide::Users).size(px(11.)).mr(px(2.)))
            })
            .child(name)
            .child(
                Icon::new(Lucide::ChevronDown)
                    .size(px(11.))
                    .text_color(color(theme::FAINT)),
            )
            .on_click(cx.listener(|ws, _, w, cx| ws.team_menu(w, cx)))
            .on_key_down(cx.listener(|ws, e: &KeyDownEvent, w, cx| {
                if matches!(e.keystroke.key.as_str(), "enter" | "space" | "down") {
                    cx.stop_propagation();
                    ws.team_menu(w, cx);
                }
            }))
            .into_any_element(),
    )
}

/// Above the case list: a newer team version, and edits only you can run.
pub(super) fn sync_bar(page: &Page, cx: &mut Context<Dashboard>) -> Option<AnyElement> {
    let status = page.team.as_ref().filter(|s| s.step == "active")?;
    let row = |icon: Lucide, title: String, rest: String, action: AnyElement| {
        h_flex()
            .min_h(px(48.))
            .pl(px(16.))
            .pr(px(12.))
            .py(px(8.))
            .gap(px(10.))
            .text_size(px(13.))
            .child(Icon::new(icon).size(px(14.)).text_color(color(theme::ACCENT)))
            .child(
                h_flex()
                    .flex_1()
                    .min_w_0()
                    .flex_wrap()
                    .child(title)
                    .child(div().text_color(color(theme::MUTED)).child(rest)),
            )
            .child(action)
    };
    let mut rows: Vec<Div> = Vec::new();
    if let Some(head) = status.newer() {
        let what = if head.what.is_empty() {
            String::new()
        } else {
            format!(" 改了「{}」", head.what.join("」「"))
        };
        let when = head.at.as_deref().map(clock).unwrap_or_default();
        let version = head.version;
        rows.push(row(
            Lucide::Download,
            format!("团队有新版本 v{version}"),
            format!(" · {} {when}{what}", head.actor),
            small("tl-team-update", format!("更新到 v{version}"), page.team_busy)
                .on_click(cx.listener(|ws, _, w, cx| ws.team_update(w, cx)))
                .on_key_down(cx.listener(|ws, e: &KeyDownEvent, w, cx| {
                    if pressed(e) {
                        cx.stop_propagation();
                        ws.team_update(w, cx);
                    }
                }))
                .into_any_element(),
        ));
    }
    if status.unpublished > 0 || !status.changes.is_empty() {
        let title = if status.unpublished > 0 {
            format!("你有 {} 个用例还没发布", status.unpublished)
        } else {
            format!("你有 {} 个文件还没发布", status.changes.len())
        };
        rows.push(row(
            Lucide::Pencil,
            title,
            " · 只有你自己能运行".into(),
            small("tl-team-publish", "发布…", page.team_busy)
                .when_some(page.publish_focus.as_ref(), |b, f| b.track_focus(f))
                .on_click(cx.listener(|ws, _, w, cx| ws.team_dialog(Kind::Publish, w, cx)))
                .on_key_down(cx.listener(|ws, e: &KeyDownEvent, w, cx| {
                    if pressed(e) {
                        cx.stop_propagation();
                        ws.team_dialog(Kind::Publish, w, cx);
                    }
                }))
                .into_any_element(),
        ));
    }
    if rows.is_empty() {
        return None;
    }
    let mut bar = v_flex()
        .id("tl-team-sync")
        .test_support()
        .border_1()
        .border_color(color(theme::LINE))
        .rounded(px(12.))
        .overflow_hidden();
    for (i, r) in rows.into_iter().enumerate() {
        bar = bar.child(r.when(i > 0, |d| d.border_t_1().border_color(color(theme::LINE_SOFT))));
    }
    Some(bar.into_any_element())
}

impl Dashboard {
    fn team_page(&mut self) -> Option<&mut Page> {
        self.plugin_surface.open.as_mut()?.reports.as_mut()
    }
    /// Reads the project's team binding.
    pub(crate) fn load_team(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.plugin_surface.open.as_ref() else {
            return;
        };
        if open.target.source.projects.is_none() {
            return;
        }
        let target = open.target.clone();
        let slot = open.slot.clone();
        cx.spawn_in(w, async move |ws, cx| {
            let result = cx
                .background_spawn(async move {
                    let data = target.read_tool("team_status", &json!({}))?;
                    serde_json::from_value::<Status>(data).map_err(|e| e.to_string())
                })
                .await;
            let _ = ws.update(cx, |ws, cx| {
                let Some(page) = ws
                    .plugin_surface
                    .open
                    .as_mut()
                    .filter(|o| Arc::ptr_eq(&o.slot, &slot))
                    .and_then(|o| o.reports.as_mut())
                else {
                    return;
                };
                if let Ok(status) = result {
                    page.team = Some(Arc::new(status));
                    cx.notify();
                }
            });
        })
        .detach();
    }
    fn team_menu(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.plugin_surface.open.as_ref() else {
            return;
        };
        let Some(page) = open.reports.as_ref() else {
            return;
        };
        let Some(status) = page.team.clone() else {
            return;
        };
        let local = self.project_title(&open.target.project);
        let mut lines = Vec::new();
        if status.bound() {
            let who = status.actor.clone().map(|a| format!(" · {a}")).unwrap_or_default();
            lines.push(Line::Caption(format!("{local} 连接 {}{who}", status.label()).into()));
            if status.step != "active" {
                lines.push(Line::Item(
                    MenuItem::new("重新登录…", Lucide::Users, |ws, w, cx| {
                        ws.team_dialog(Kind::Connect, w, cx)
                    })
                    .note(Some(status.error.clone().unwrap_or_else(|| "登录过期或密码改过后用".into()))),
                ));
            }
            if status.admin && status.step == "active" {
                lines.push(Line::Item(MenuItem::new("成员管理…", Lucide::Users, |ws, w, cx| {
                    ws.team_dialog(Kind::Members, w, cx)
                })));
            }
            lines.push(Line::Rule);
            lines.push(Line::Item(MenuItem::new("改回只在本机", Lucide::X, |ws, w, cx| {
                ws.team_unbind_prompt(w, cx)
            })));
        } else {
            lines.push(Line::Caption(format!("{local} 只在本机").into()));
            lines.push(Line::Item(
                MenuItem::new("连接团队…", Lucide::Users, |ws, w, cx| {
                    ws.team_dialog(Kind::Connect, w, cx)
                })
                .note(Some("用管理员给你开的账号登录，只影响这个项目")),
            ));
        }
        self.host.menu.open(
            lines,
            "团队",
            Some("tl-team".into()),
            MenuPlace::Dropdown(page.team_anchor.bounds()),
            w,
            cx,
        );
    }
    pub(crate) fn team_unbind_prompt(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.plugin_surface.open.as_ref() else {
            return;
        };
        let label = open
            .reports
            .as_ref()
            .and_then(|p| p.team.as_ref())
            .map(|t| t.label())
            .unwrap_or_default();
        let local = self.project_title(&open.target.project);
        let title = format!("{local} 改回只在本机？");
        let body = format!(
            "只有这个项目不再连接 {label}，其他项目不受影响。本机的用例、草稿和运行记录都保留，以后可以再连。"
        );
        self.team_dialog(Kind::Confirm(Confirm::Unbind(title, body)), w, cx)
    }
    fn team_update(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.plugin_surface.open.as_ref().map(|o| o.target.clone()) else {
            return;
        };
        let Some(page) = self.team_page().filter(|p| !p.team_busy) else {
            return;
        };
        page.team_busy = true;
        cx.notify();
        cx.spawn_in(w, async move |ws, cx| {
            let result = cx
                .background_spawn(async move {
                    let reply = target.call("team_bind", json!({"op":"update"}))?;
                    run_card::payload(&reply.to_string())
                        .and_then(|v| serde_json::from_value::<Status>(v).ok())
                        .ok_or_else(|| "团队返回了无效状态，请刷新".to_owned())
                })
                .await;
            let _ = ws.update_in(cx, |ws, w, cx| {
                let Some(page) = ws.team_page() else {
                    return;
                };
                page.team_busy = false;
                cx.notify();
                match result {
                    Ok(status) => {
                        let notice = if status.conflicts.is_empty() {
                            format!("已更新到团队 v{}，你的改动保留", status.version)
                        } else {
                            let mut files = status.conflicts.iter().take(3).cloned().collect::<Vec<_>>().join("、");
                            if status.conflicts.len() > 3 {
                                files.push_str(&format!(" 等 {} 个文件", status.conflicts.len()));
                            }
                            format!("已更新到团队 v{}。{files} 你和团队都改过，两边内容已在文件里标出，请让 Agent 合并后再发布", status.version)
                        };
                        w.push_notification(notice, cx);
                        page.team = Some(Arc::new(status));
                        ws.load_test_reports(None, w, cx);
                    }
                    Err(error) => w.push_notification(error, cx),
                }
            });
        })
        .detach();
    }
    pub(crate) fn team_dialog(&mut self, kind: Kind, w: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.plugin_surface.open.as_ref() else {
            return;
        };
        let Some(page) = open.reports.as_ref() else {
            return;
        };
        let status = page.team.clone().unwrap_or_default();
        let local = self.project_title(&open.target.project);
        let target = open.target.clone();
        let owner = cx.weak_entity();
        let dialog = cx.new(|cx| TeamDialog::new(owner, target, status, local, kind, w, cx));
        let focus = dialog.read(cx).first.clone();
        let handle = dialog.read(cx).panel.clone();
        let enter = dialog.downgrade();
        let escape = dialog.downgrade();
        w.open_dialog(cx, move |d, w, _| {
            let enter = enter.clone();
            let escape = escape.clone();
            d.centered()
                .width(px(460.).min(w.viewport_size().width - px(36.)))
                .close_button(false)
                .entrance(DialogEntrance::Fade)
                .rounded(px(16.))
                .p(px(18.))
                .bg(color(theme::DIALOG))
                .on_ok(move |_, w, cx| {
                    let _ = enter.update(cx, |d, cx| d.enter(w, cx));
                    false
                })
                // Escape and the backdrop close through the dialog so focus
                // and follow-up dialogs are restored in one place.
                .on_cancel(move |_, w, cx| {
                    let _ = escape.update(cx, |d, cx| d.cancel(w, cx));
                    false
                })
                .child(
                    div()
                        .id("tl-team-dialog")
                        .test_support()
                        .track_focus(&handle)
                        .max_h(w.viewport_size().height - px(76.))
                        .overflow_y_scroll()
                        .child(dialog.clone()),
                )
        });
        focus.focus(w, cx);
    }
    /// A team dialog finished. Refresh what it changed and return focus.
    fn team_closed(&mut self, back: Back, changed: bool, w: &mut Window, cx: &mut Context<Self>) {
        match back {
            Back::Members => return self.team_dialog(Kind::Members, w, cx),
            Back::Projects => return self.team_dialog(Kind::Projects, w, cx),
            Back::Chip | Back::Publish | Back::Project => {}
        }
        if let Some(page) = self.team_page() {
            let focus = match back {
                Back::Project => page.project_focus.clone(),
                Back::Publish if !changed => page.publish_focus.clone(),
                _ => page.team_focus.clone(),
            };
            if let Some(focus) = focus {
                focus.focus(w, cx);
            }
        }
        if changed {
            if back == Back::Project {
                self.load_report_projects(w, cx);
            } else {
                self.load_team(w, cx);
                self.load_test_reports(None, w, cx);
            }
        }
    }
}

// ---- Dialogs -------------------------------------------------------------

#[derive(Clone)]
pub(crate) enum Confirm {
    Unbind(String, String),
    Remove(String),
    Forget(Remembered),
}
#[derive(Clone)]
pub(crate) enum Kind {
    Connect,
    Publish,
    Members,
    /// Create a member, or reset the named member's password.
    Member(Option<String>),
    Projects,
    Confirm(Confirm),
}
#[derive(Clone, Copy, PartialEq)]
enum Back {
    Chip,
    Publish,
    Project,
    Members,
    Projects,
}
#[derive(Clone, Deserialize)]
struct Member {
    name: String,
    #[serde(default)]
    admin: bool,
    #[serde(default, rename = "firstLogin")]
    first_login: Option<String>,
}
/// One project returned by the plugin's declared `projects` tool.
#[derive(Clone, Deserialize)]
pub(crate) struct Remembered {
    root: String,
    name: String,
    #[serde(default)]
    brief: String,
    #[serde(default)]
    tests: String,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    forget: Option<String>,
}
impl Remembered {
    // Same order as the prototype: how the project is laid out, then where its tests live.
    fn summary(&self) -> String {
        if self.brief.is_empty() || self.tests.is_empty() {
            return self.detail.replace('`', "");
        }
        format!("{} · 测试 {}", self.brief, self.tests).replace('`', "")
    }
}
#[derive(Clone, Deserialize)]
struct TeamProject {
    id: String,
    version: i64,
}
enum Step {
    Check(bool),
    Login,
    Publish,
    Unbind,
    Members,
    Member(String, bool),
    Removed(String),
}

pub(crate) struct TeamDialog {
    owner: WeakEntity<Dashboard>,
    target: Target,
    status: Arc<Status>,
    local: String,
    kind: Kind,
    busy: bool,
    error: Option<String>,
    panel: FocusHandle,
    first: FocusHandle,
    ok: FocusHandle,
    cancel: FocusHandle,
    fields: Vec<Entity<InputState>>,
    /// The chosen saved connection. None is a new connection.
    team: Option<usize>,
    checked: Option<String>,
    projects: Option<Vec<TeamProject>>,
    /// None until the user picks. `Some(None)` joins as a new project.
    project: Option<Option<String>>,
    picker: [FocusHandle; 2],
    /// Option menus keep one focus handle so Escape closes the menu first.
    menus: [FocusHandle; 2],
    cursor: Rc<Cell<Option<usize>>>,
    members: Option<Vec<Member>>,
    listing: Option<Vec<Remembered>>,
}

// Connect fields: MySQL host, port, user, password, then account and password.
const CONNECT_FIELDS: [(&str, bool); 6] = [
    ("db.example.com", false),
    ("3306", false),
    ("", false),
    ("", true),
    ("", false),
    ("", true),
];

impl TeamDialog {
    fn new(
        owner: WeakEntity<Dashboard>,
        target: Target,
        status: Arc<Status>,
        local: String,
        kind: Kind,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut specs: Vec<(String, bool, String)> = Vec::new();
        match &kind {
            Kind::Connect => {
                for (hint, masked) in CONNECT_FIELDS {
                    let value = if hint == "3306" { "3306" } else { "" };
                    specs.push((hint.into(), masked, value.into()));
                }
            }
            Kind::Publish => specs.push(("例如 购物车数量上限改成 99".into(), false, String::new())),
            Kind::Member(name) => {
                if name.is_none() {
                    specs.push(("例如 zhaoliu".into(), false, String::new()));
                }
                specs.push((String::new(), false, password()));
            }
            _ => {}
        }
        let fields: Vec<_> = specs
            .into_iter()
            .map(|(hint, masked, value)| {
                let input = cx.new(|cx| {
                    let mut s = InputState::new(w, cx).placeholder(hint).masked(masked);
                    s.set_value(value, w, cx);
                    s
                });
                cx.subscribe_in(&input, w, |d: &mut Self, _, e: &InputEvent, w, cx| match e {
                    InputEvent::PressEnter { .. } => d.submit(w, cx),
                    _ => cx.notify(),
                })
                .detach();
                input
            })
            .collect();
        let panel = cx.focus_handle();
        let picker = [cx.focus_handle().tab_index(0), cx.focus_handle().tab_index(0)];
        // A bound project signs in again to the same connection and project.
        let team = match &kind {
            Kind::Connect if !status.teams.is_empty() => Some(
                status
                    .team
                    .as_ref()
                    .and_then(|t| status.teams.iter().position(|k| k.connection == t.connection))
                    .unwrap_or(0),
            ),
            _ => None,
        };
        // Start in the first field to fill in. A saved connection hides the MySQL fields,
        // so the account comes first, and the pickers never open with a highlight.
        let first_field = match &kind {
            Kind::Connect if team.is_some() => 4,
            _ => 0,
        };
        let first = fields
            .get(first_field)
            .map(|f| f.read(cx).focus_handle(cx))
            .unwrap_or_else(|| panel.clone());
        let project = status.bound().then(|| Some(status.project.clone()));
        let mut dialog = Self {
            owner,
            target,
            status,
            local,
            kind,
            busy: false,
            error: None,
            panel,
            first,
            ok: cx.focus_handle().tab_index(0),
            cancel: cx.focus_handle().tab_index(0),
            fields,
            team,
            checked: None,
            projects: None,
            project,
            picker,
            menus: [cx.focus_handle(), cx.focus_handle()],
            cursor: Rc::default(),
            members: None,
            listing: None,
        };
        match dialog.kind {
            Kind::Connect if dialog.team.is_some() => dialog.check(false, w, cx),
            Kind::Members => dialog.call(json!({"op":"members"}), Step::Members, w, cx),
            Kind::Projects => dialog.list_projects(w, cx),
            _ => {}
        }
        dialog
    }
    fn value(&self, i: usize, cx: &App) -> String {
        self.fields
            .get(i)
            .map(|f| f.read(cx).value().trim().to_owned())
            .unwrap_or_default()
    }
    fn secret(&self, i: usize, cx: &App) -> String {
        self.fields.get(i).map(|f| f.read(cx).value().to_string()).unwrap_or_default()
    }
    fn back(&self) -> Back {
        match &self.kind {
            Kind::Member(_) | Kind::Confirm(Confirm::Remove(_)) => Back::Members,
            Kind::Confirm(Confirm::Forget(_)) => Back::Projects,
            Kind::Projects => Back::Project,
            Kind::Publish => Back::Publish,
            _ => Back::Chip,
        }
    }
    fn close(&mut self, changed: bool, notice: Option<String>, w: &mut Window, cx: &mut Context<Self>) {
        w.close_dialog(cx);
        if let Some(notice) = notice {
            w.push_notification(notice, cx);
        }
        let back = self.back();
        let _ = self.owner.update(cx, |ws, cx| ws.team_closed(back, changed, w, cx));
    }
    fn cancel(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.close(false, None, w, cx);
    }
    /// Enter acts only on the focused button. Text fields submit on their own.
    fn enter(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.cancel.is_focused(w) {
            self.cancel(w, cx);
        } else if self.ok.is_focused(w) {
            if matches!(self.kind, Kind::Members) {
                self.replace(Kind::Member(None), w, cx);
            } else {
                self.submit(w, cx);
            }
        }
    }
    fn ready(&self, cx: &App) -> bool {
        !self.busy
            && match &self.kind {
                Kind::Connect => {
                    (self.team.is_some() || [0, 2, 3].iter().all(|i| !self.value(*i, cx).is_empty()))
                        && !self.value(4, cx).is_empty()
                        && !self.secret(5, cx).is_empty()
                }
                Kind::Member(None) => !self.value(0, cx).is_empty() && !self.value(1, cx).is_empty(),
                Kind::Member(Some(_)) => !self.value(0, cx).is_empty(),
                Kind::Members | Kind::Projects => false,
                _ => true,
            }
    }
    fn submit(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.ready(cx) {
            return;
        }
        match self.kind.clone() {
            Kind::Connect => self.connect(w, cx),
            Kind::Publish => {
                let note = self.value(0, cx);
                self.call(json!({"op":"publish","note":note}), Step::Publish, w, cx)
            }
            Kind::Member(None) => {
                let (name, pass) = (self.value(0, cx), self.value(1, cx));
                self.call(
                    json!({"op":"createUser","username":name,"password":pass}),
                    Step::Member(name, false),
                    w,
                    cx,
                )
            }
            Kind::Member(Some(name)) => {
                let pass = self.value(0, cx);
                self.call(
                    json!({"op":"resetPassword","username":name,"password":pass}),
                    Step::Member(name, true),
                    w,
                    cx,
                )
            }
            Kind::Confirm(Confirm::Unbind(..)) => self.call(json!({"op":"local"}), Step::Unbind, w, cx),
            Kind::Confirm(Confirm::Remove(name)) => {
                self.call(json!({"op":"removeUser","username":name}), Step::Removed(name), w, cx)
            }
            Kind::Confirm(Confirm::Forget(project)) => self.forget(project, w, cx),
            Kind::Members | Kind::Projects => {}
        }
    }
    /// Verifies the chosen connection and lists its team projects.
    fn check(&mut self, then_login: bool, w: &mut Window, cx: &mut Context<Self>) {
        let args = match self.team.and_then(|i| self.status.teams.get(i)) {
            Some(known) => json!({"op":"check","connection":known.connection}),
            None => {
                let port = self.value(1, cx);
                json!({"op":"check","host":self.value(0, cx),
                    "port":if port.is_empty() { 3306 } else { port.parse::<u16>().unwrap_or(0) },
                    "user":self.value(2, cx),"password":self.secret(3, cx)})
            }
        };
        self.call(args, Step::Check(then_login), w, cx);
    }
    fn connect(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(connection) = self.checked.clone() else {
            return self.check(true, w, cx);
        };
        let projects = self.projects.as_deref().unwrap_or_default();
        let project = match &self.project {
            Some(Some(name)) => name.clone(),
            Some(None) => self.local.clone(),
            None if projects.is_empty() || projects.iter().any(|p| p.id == self.local) => self.local.clone(),
            None => {
                self.error = Some("这个团队里已有其他项目，请选择对应的项目，或作为新项目加入".into());
                self.picker[1].focus(w, cx);
                return cx.notify();
            }
        };
        let args = json!({"op":"login","connection":connection,"project":project,
            "username":self.value(4, cx),"password":self.secret(5, cx)});
        self.call(args, Step::Login, w, cx);
    }
    fn list_projects(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(tool) = self.target.source.projects.clone() else {
            return;
        };
        self.busy = true;
        let target = self.target.clone();
        let current = self.target.project.to_string_lossy().into_owned();
        cx.spawn_in(w, async move |d, cx| {
            let result = cx
                .background_spawn(async move {
                    let data = target.read_tool(&tool, &json!({}))?;
                    let mut list = serde_json::from_value::<Vec<Remembered>>(data["projects"].clone())
                        .map_err(|e| e.to_string())?;
                    // The current project leads the list, the rest keep the service's order.
                    list.sort_by_key(|p| p.root != current);
                    Ok::<_, String>(list)
                })
                .await;
            let _ = d.update(cx, |d, cx| {
                d.busy = false;
                match result {
                    Ok(list) => d.listing = Some(list),
                    Err(e) => d.error = Some(e),
                }
                cx.notify();
            });
        })
        .detach();
    }
    fn forget(&mut self, project: Remembered, w: &mut Window, cx: &mut Context<Self>) {
        let Some(tool) = self.target.source.forget.clone() else {
            return;
        };
        self.busy = true;
        let target = self.target.clone();
        let root = project.root.clone();
        cx.spawn_in(w, async move |d, cx| {
            let result = cx
                .background_spawn(async move { target.call(&tool, json!({"root":root})) })
                .await;
            let _ = d.update_in(cx, |d, w, cx| {
                d.busy = false;
                match result {
                    Ok(_) => d.close(true, Some(format!("已忘记 {}", project.name)), w, cx),
                    Err(e) => {
                        d.error = Some(e);
                        cx.notify();
                    }
                }
            });
        })
        .detach();
        cx.notify();
    }
    fn call(&mut self, args: Value, step: Step, w: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.error = None;
        let target = self.target.clone();
        cx.spawn_in(w, async move |d, cx| {
            let result = cx
                .background_spawn(async move {
                    let reply = target.call("team_bind", args)?;
                    run_card::payload(&reply.to_string())
                        .ok_or_else(|| "团队返回了无效状态，请刷新".to_owned())
                })
                .await;
            let _ = d.update_in(cx, |d, w, cx| {
                d.busy = false;
                match result {
                    Err(error) => d.error = Some(error),
                    Ok(data) => d.done(step, data, w, cx),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    fn done(&mut self, step: Step, data: Value, w: &mut Window, cx: &mut Context<Self>) {
        match step {
            Step::Check(then_login) => {
                self.checked = data["connection"].as_str().map(str::to_owned);
                self.projects = serde_json::from_value(data["projects"].clone()).ok();
                if then_login {
                    self.connect(w, cx);
                }
            }
            Step::Login => {
                let label = data["team"]["label"].as_str().unwrap_or_default().to_owned();
                self.close(true, Some(format!("{} 已连接 {label}", self.local)), w, cx);
            }
            Step::Publish => {
                let version = data["version"].as_i64().unwrap_or_default();
                self.close(true, Some(format!("已发布 v{version}，同事在「用例」里就能运行")), w, cx);
            }
            Step::Unbind => self.close(true, Some(format!("{} 已改回只在本机", self.local)), w, cx),
            Step::Members => self.members = serde_json::from_value(data["members"].clone()).ok(),
            Step::Member(name, reset) => self.close(
                false,
                Some(if reset {
                    format!("已重置 {name} 的密码")
                } else {
                    format!("已创建 {name}，把账号和初始密码告诉对方")
                }),
                w,
                cx,
            ),
            Step::Removed(name) => self.close(false, Some(format!("已移除 {name}")), w, cx),
        }
    }
    /// Opens another dialog in place of this one.
    fn replace(&mut self, kind: Kind, w: &mut Window, cx: &mut Context<Self>) {
        w.close_dialog(cx);
        let _ = self.owner.update(cx, |ws, cx| ws.team_dialog(kind, w, cx));
    }

    // ---- Pieces ----

    fn field(&self, i: usize, label: &str, aside: Option<&str>, w: &Window, cx: &App) -> Div {
        let input = &self.fields[i];
        let focused = input.read(cx).focus_handle(cx).is_focused(w);
        v_flex()
            .mt(px(16.))
            .min_w_0()
            .flex_1()
            .child(label_row(label, aside))
            .child(
                Styled::h(Input::new(input).appearance(false), px(36.))
                    .w_full()
                    .px(px(12.))
                    .text_size(px(13.5))
                    .rounded(px(10.))
                    .bg(color(theme::DIALOG_FIELD))
                    .border_1()
                    .border_color(color(if focused { theme::ACCENT } else { theme::LINE }))
                    .aria_label(label.to_owned())
                    .disabled(self.busy),
            )
    }
    #[allow(clippy::too_many_arguments)]
    fn picker(
        &self,
        slot: usize,
        label: &str,
        aside: Option<&str>,
        current: String,
        options: Vec<String>,
        w: &Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let focus = self.picker[slot].clone();
        let menu_focus = self.menus[slot].clone();
        let focused = focus.is_focused(w);
        let owner = cx.weak_entity();
        let cursor = self.cursor.clone();
        let reset = cursor.clone();
        let count = options.len();
        let trigger = h_flex()
            .id(SharedString::from(format!("tl-team-pick-{}", slot)))
            .test_support()
            .role(Role::Button)
            .aria_label(format!("{label}，{current}"))
            .track_focus(&focus)
            .h(px(36.))
            .px(px(12.))
            .gap(px(8.))
            .rounded(px(10.))
            .bg(color(theme::DIALOG_FIELD))
            .border_1()
            .border_color(color(if focused { theme::ACCENT } else { theme::LINE }))
            .cursor_pointer()
            .text_size(px(13.5))
            .child(div().flex_1().min_w_0().truncate().child(current))
            .child(Icon::new(Lucide::ChevronDown).size(px(13.)).text_color(color(theme::MUTED)))
            .on_key_down(cx.listener(move |d: &mut Self, e: &KeyDownEvent, w, cx| {
                let step: isize = match e.keystroke.key.as_str() {
                    "up" => -1,
                    "down" => 1,
                    _ => return,
                };
                cx.stop_propagation();
                d.step_choice(slot, step, w, cx);
            }))
            .into_any_element();
        let popover = Popover::new(SharedString::from(format!("tl-team-popover-{slot}")))
            .anchor(gpui_kit::Anchor::TopLeft)
            .offset(px(4.))
            .track_focus(&menu_focus)
            .on_open_change(move |_, _, _| reset.set(None))
            .trigger_with(move |_, _, _| trigger)
            .content(move |_, _, cx| {
                let popover = cx.entity();
                let choose = {
                    let popover = popover.clone();
                    Rc::new(move |i: usize, w: &mut Window, cx: &mut App| {
                        popover.update(cx, |s, cx| s.dismiss(w, cx));
                        let _ = owner.update(cx, |d, cx| d.choose(slot, i, w, cx));
                    })
                };
                let keyboard = choose.clone();
                let current = cursor.get();
                let cursor = cursor.clone();
                let mut menu = v_flex()
                    .id(SharedString::from(format!("tl-team-options-{}", slot)))
                    .test_support()
                    .role(Role::Menu)
                    .track_focus(&menu_focus)
                    .min_w(px(300.))
                    .max_h(px(320.))
                    .overflow_y_scroll()
                    .p(px(6.))
                    .rounded(px(12.))
                    .bg(color(theme::MENU))
                    .border_1()
                    .border_color(color(theme::MENU_BORDER))
                    .shadow(vec![BoxShadow {
                        color: theme::shadow(0.45, 0.12),
                        offset: point(px(0.), px(18.)),
                        blur_radius: px(40.),
                        spread_radius: px(0.),
                        inset: false,
                    }])
                    .on_key_down(move |e: &KeyDownEvent, w, cx| {
                        let back = match e.keystroke.key.as_str() {
                            "up" => true,
                            "down" => false,
                            "tab" => e.keystroke.modifiers.shift,
                            "enter" | "space" => {
                                cx.stop_propagation();
                                if let Some(i) = cursor.get() {
                                    keyboard(i, w, cx);
                                }
                                return;
                            }
                            _ => return,
                        };
                        cx.stop_propagation();
                        let next = if back {
                            (cursor.get().unwrap_or(0) + count - 1) % count
                        } else {
                            (cursor.get().unwrap_or(count - 1) + 1) % count
                        };
                        cursor.set(Some(next));
                        popover.update(cx, |_, cx| cx.notify());
                    });
                for (i, option) in options.iter().enumerate() {
                    let choose = choose.clone();
                    menu = menu.child(
                        h_flex()
                            .id(SharedString::from(format!("tl-team-option-{}", i)))
                            .test_support()
                            .role(Role::MenuItem)
                            .aria_label(option.clone())
                            .h(px(31.5))
                            .px(px(10.))
                            .rounded(px(8.))
                            .cursor_pointer()
                            .text_size(px(13.5))
                            .text_color(color(theme::TEXT_2))
                            .hover(|r| r.bg(color(theme::MENU_HOVER)))
                            .when(current == Some(i), |r| r.bg(color(theme::MENU_HOVER)))
                            .child(option.clone())
                            .on_click(move |_, w, cx| choose(i, w, cx)),
                    );
                }
                menu
            });
        v_flex()
            .mt(px(16.))
            .min_w_0()
            .child(label_row(label, aside))
            .child(popover)
    }
    fn team_options(&self) -> Vec<String> {
        self.status
            .teams
            .iter()
            .map(|t| {
                let port = t
                    .port
                    .as_u64()
                    .map(|p| format!(":{p}"))
                    .unwrap_or_default();
                let used = if t.used_by.iter().any(|n| n != &self.local) {
                    "（本机其他项目在用）"
                } else {
                    ""
                };
                format!("{} · {}{port}{used}", t.label, t.host)
            })
            .chain(std::iter::once("新的数据库连接…".to_owned()))
            .collect()
    }
    fn project_options(&self) -> Vec<(String, Option<String>)> {
        let mut options: Vec<_> = self
            .projects
            .iter()
            .flatten()
            .map(|p| (format!("{}（团队里已有 · v{}）", p.id, p.version), Some(p.id.clone())))
            .collect();
        options.push(match self.projects {
            None => (format!("{}（团队里没有就作为新项目加入）", self.local), None),
            Some(_) => ("作为新项目加入团队".into(), None),
        });
        options
    }
    fn project_label(&self) -> String {
        let chosen = match &self.project {
            Some(choice) => choice.clone(),
            None if self.projects.iter().flatten().any(|p| p.id == self.local) => Some(self.local.clone()),
            None if self.projects.as_ref().is_some_and(|p| !p.is_empty()) => {
                return "选择团队里的项目".into();
            }
            None => None,
        };
        self.project_options()
            .into_iter()
            .find(|(_, id)| *id == chosen)
            .map(|(label, _)| label)
            .unwrap_or_else(|| format!("{}（之前对应的项目）", chosen.unwrap_or_default()))
    }
    fn choose(&mut self, slot: usize, i: usize, w: &mut Window, cx: &mut Context<Self>) {
        self.error = None;
        if slot == 0 {
            let team = (i < self.status.teams.len()).then_some(i);
            if team != self.team {
                self.team = team;
                self.checked = None;
                self.projects = None;
                if !self.status.bound() {
                    self.project = None;
                }
                if team.is_some() {
                    self.check(false, w, cx);
                }
            }
        } else if let Some((_, id)) = self.project_options().get(i) {
            self.project = Some(id.clone());
        }
        self.picker[slot].focus(w, cx);
        cx.notify();
    }
    fn step_choice(&mut self, slot: usize, step: isize, w: &mut Window, cx: &mut Context<Self>) {
        let (len, now) = if slot == 0 {
            let len = self.status.teams.len() + 1;
            (len, self.team.unwrap_or(len - 1))
        } else {
            let options = self.project_options();
            let label = self.project_label();
            (options.len(), options.iter().position(|(l, _)| *l == label).unwrap_or(0))
        };
        let next = (now as isize + step).clamp(0, len as isize - 1) as usize;
        if next != now {
            self.choose(slot, next, w, cx);
        }
    }
    fn button(&self, id: &'static str, label: impl Into<SharedString>, style: u8, focus: &FocusHandle) -> Button {
        // 0 plain, 1 primary, 2 destructive.
        Button::new(id)
            .outline()
            .track_focus(focus)
            .label(label)
            .when(style == 1, |b| {
                b.bg(color(theme::ACCENT))
                    .border_color(color(theme::ACCENT))
                    .text_color(color(theme::ACCENT_INK))
            })
            .when(style == 2, |b| {
                b.bg(theme::alpha(theme::RED, 0.14))
                    .border_color(theme::alpha(theme::RED, 0.4))
                    .text_color(color(theme::RED))
            })
    }
    fn foot(&self, ok: String, destroy: bool, cx: &mut Context<Self>) -> Div {
        let ready = self.ready(cx);
        h_flex()
            .mt(px(18.))
            .gap(px(8.))
            .justify_end()
            .child(
                self.button("tl-team-cancel", "取消", 0, &self.cancel)
                    .on_click(cx.listener(|d, _, w, cx| d.cancel(w, cx))),
            )
            .child(
                self.button("tl-team-ok", ok, if destroy { 2 } else { 1 }, &self.ok)
                    .disabled(!ready)
                    .on_click(cx.listener(|d, _, w, cx| d.submit(w, cx))),
            )
    }
    fn failure(&self) -> Option<Div> {
        self.error.clone().map(|e| sub(e).text_color(color(theme::RED)))
    }
}

fn label_row(label: &str, aside: Option<&str>) -> Div {
    h_flex()
        .mb(px(6.))
        .gap(px(6.))
        .text_size(px(12.5))
        .text_color(color(theme::MUTED))
        .child(label.to_owned())
        .when_some(aside, |row, aside| {
            row.child(div().text_color(color(theme::FAINT)).child(aside.to_owned()))
        })
}
fn title(icon: Lucide, text: String) -> Div {
    h_flex()
        .gap(px(8.))
        .text_size(px(15.))
        .font_weight(FontWeight::SEMIBOLD)
        .child(Icon::new(icon).size(px(16.)))
        .child(text)
}
fn list(id: &'static str) -> impl IntoElement + Styled + gpui_kit::ParentElement {
    v_flex()
        .id(id)
        .test_support()
        .mt(px(12.))
        .px(px(12.))
        .py(px(2.))
        .border_1()
        .border_color(color(theme::LINE))
        .rounded(px(10.))
        .text_size(px(13.))
}
fn list_row(i: usize, height: f32) -> Div {
    h_flex()
        .min_h(px(height))
        .min_w_0()
        .gap(px(8.))
        .when(i > 0, |r| r.border_t_1().border_color(color(theme::LINE_SOFT)))
}
fn note(text: impl Into<SharedString>) -> Div {
    div()
        .flex_none()
        .text_size(px(12.))
        .text_color(color(theme::FAINT))
        .child(text.into())
}

impl Render for TeamDialog {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let mut body = v_flex().w_full().min_w_0();
        match self.kind.clone() {
            Kind::Connect => {
                let new = self.team.is_none();
                let teams = self.team_options();
                let current = teams[self.team.unwrap_or(teams.len() - 1)].clone();
                let options: Vec<_> = self.project_options().into_iter().map(|(l, _)| l).collect();
                let project = self.project_label();
                body = body
                    .child(title(Lucide::Users, "连接团队".into()))
                    .child(sub(format!(
                        "把 {} 连到团队。连接后同事发布的用例在「用例」里直接能运行，其他项目不受影响。",
                        self.local
                    )))
                    .child(self.picker(0, "团队", None, current, teams, w, cx));
                if new {
                    body = body
                        .child(
                            h_flex()
                                .gap(px(10.))
                                .child(self.field(0, "MySQL 地址", None, w, cx).flex_grow(3.))
                                .child(self.field(1, "端口", None, w, cx)),
                        )
                        .child(
                            h_flex()
                                .gap(px(10.))
                                .child(self.field(2, "MySQL 用户", None, w, cx))
                                .child(self.field(3, "MySQL 密码", None, w, cx)),
                        );
                }
                body = body
                    .child(self.picker(1, "团队里的项目", Some("之后按这个对应，不再靠文件夹同名"), project, options, w, cx))
                    .child(
                        h_flex()
                            .gap(px(10.))
                            .child(self.field(4, "账号", None, w, cx))
                            .child(self.field(5, "密码", None, w, cx)),
                    )
                    .child(
                        div()
                            .mt(px(12.))
                            .text_size(px(12.))
                            .line_height(px(18.))
                            .text_color(color(theme::FAINT))
                            .child("账号由管理员在「成员管理」里创建。连的是空库时会先建团队，这次登录的账号成为管理员。"),
                    )
                    .children(self.failure())
                    .child(self.foot(if self.busy { "连接中…".into() } else { "连接".into() }, false, cx));
            }
            Kind::Publish => {
                let s = self.status.clone();
                let behind = s.newer().map(|h| h.version);
                let next = behind.unwrap_or(s.version) + 1;
                let lead = match behind {
                    Some(v) => format!("团队已有 v{v}，会先合并再发布为 v{next}。"),
                    None => format!("将发布为 v{next}。"),
                };
                let mut files = list("tl-team-files");
                for (i, f) in s.changes.iter().enumerate() {
                    files = files.child(
                        list_row(i, 34.)
                            .gap(px(10.))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .font_family(theme::mono(cx))
                                    .text_size(px(12.5))
                                    .child(f.path.clone()),
                            )
                            .child(note(match f.kind.as_str() {
                                "new" => "新文件",
                                "deleted" => "删除",
                                _ => "修改",
                            }))
                            .when(f.add > 0 || f.kind == "new", |r| {
                                r.child(div().text_color(color(theme::GREEN)).child(format!("+{}", f.add)))
                            })
                            .when(f.del > 0, |r| {
                                r.child(div().text_color(color(theme::RED)).child(format!("−{}", f.del)))
                            }),
                    );
                }
                body = body
                    .child(title(Lucide::Users, "发布到团队".into()))
                    .child(sub(format!("发布后同事在「用例」里就能运行。{lead}发布前确认文件里没有密码和密钥。")))
                    .when(!s.changes.is_empty(), |b| b.child(files))
                    .child(self.field(0, "说明", Some("选填，同事在新版本提示里能看到"), w, cx))
                    .children(self.failure())
                    .child(self.foot(if self.busy { "发布中…".into() } else { format!("发布 v{next}") }, false, cx));
            }
            Kind::Members => {
                let team = self.status.team.clone().unwrap_or_default();
                let used = if team.used_by.is_empty() {
                    self.local.clone()
                } else {
                    team.used_by.join("、")
                };
                let mut rows = list("tl-team-members");
                match self.members.clone() {
                    None => {
                        rows = rows.child(
                            list_row(0, 44.)
                                .text_color(color(theme::MUTED))
                                .child(if self.busy { "正在读取…" } else { "读取失败" }),
                        )
                    }
                    Some(members) => {
                        for (i, m) in members.iter().enumerate() {
                            let me = Some(&m.name) == self.status.actor.as_ref();
                            let text = match (m.admin, me, m.first_login.as_deref()) {
                                (true, true, _) => "管理员 · 你".to_owned(),
                                (true, false, _) => "管理员".to_owned(),
                                (false, true, _) => "你".to_owned(),
                                (_, _, Some(at)) => {
                                    let day = chrono::DateTime::parse_from_rfc3339(at)
                                        .map(|t| t.with_timezone(&chrono::Local).format("%m-%d").to_string())
                                        .unwrap_or_default();
                                    format!("{day} 首次登录")
                                }
                                _ => "还没登录过".to_owned(),
                            };
                            let (reset, remove) = (m.name.clone(), m.name.clone());
                            rows = rows.child(
                                list_row(i, 44.)
                                    .child(
                                        h_flex()
                                            .flex_1()
                                            .min_w_0()
                                            .gap(px(8.))
                                            .child(div().min_w_0().truncate().child(m.name.clone()))
                                            .child(note(text)),
                                    )
                                    .when(!m.admin && !me, |r| {
                                        r.child(
                                            small(SharedString::from(format!("tl-team-reset-{}", i)), "重置密码", false)
                                                .aria_label(format!("重置 {} 的密码", m.name))
                                                .on_click(cx.listener(move |d, _, w, cx| {
                                                    d.replace(Kind::Member(Some(reset.clone())), w, cx)
                                                })),
                                        )
                                        .child(
                                            small(SharedString::from(format!("tl-team-remove-{}", i)), "移除", false)
                                                .aria_label(format!("移除 {}", m.name))
                                                .on_click(cx.listener(move |d, _, w, cx| {
                                                    d.replace(Kind::Confirm(Confirm::Remove(remove.clone())), w, cx)
                                                })),
                                        )
                                    }),
                            );
                        }
                    }
                }
                let db = if team.database.is_empty() {
                    String::new()
                } else {
                    format!(" · 库 {}", team.database)
                };
                body = body
                    .child(title(Lucide::Users, format!("成员管理 · {}", team.label)))
                    .child(sub(format!(
                        "{}{db} · 用于 {used}。成员用你开的账号，在自己项目的「测试」页点「连接团队」登录。",
                        team.host
                    )))
                    .child(rows)
                    .children(self.failure())
                    .child(
                        h_flex()
                            .mt(px(18.))
                            .gap(px(8.))
                            .child(
                                self.button("tl-team-add", "创建成员", 0, &self.ok)
                                    .icon(Icon::new(Lucide::Plus).size(px(13.)))
                                    .on_click(cx.listener(|d, _, w, cx| d.replace(Kind::Member(None), w, cx))),
                            )
                            .child(div().flex_1())
                            .child(
                                self.button("tl-team-done", "完成", 0, &self.cancel)
                                    .on_click(cx.listener(|d, _, w, cx| d.cancel(w, cx))),
                            ),
                    );
            }
            Kind::Member(name) => {
                let reset = name.is_some();
                body = body
                    .child(title(
                        Lucide::Users,
                        match &name {
                            Some(n) => format!("重置 {n} 的密码"),
                            None => "创建成员".into(),
                        },
                    ))
                    .child(sub(format!(
                        "{}把账号和初始密码告诉对方，对方在项目的「测试」页点「连接团队」登录。",
                        if reset { "重置后旧密码立即失效。" } else { "" }
                    )));
                if !reset {
                    body = body.child(self.field(0, "账号", None, w, cx));
                }
                body = body
                    .child(self.field(usize::from(!reset), "初始密码", Some("已随机生成，可以改"), w, cx))
                    .children(self.failure())
                    .child(self.foot(if reset { "重置密码".into() } else { "创建".into() }, false, cx));
            }
            Kind::Projects => {
                let current = self.target.project.to_string_lossy().into_owned();
                let can_forget = self.target.source.forget.is_some();
                let mut rows = list("tl-projects");
                match self.listing.clone() {
                    None => {
                        rows = rows.child(
                            list_row(0, 44.)
                                .text_color(color(theme::MUTED))
                                .child(if self.busy { "正在读取…" } else { "读取失败" }),
                        )
                    }
                    Some(listing) if listing.is_empty() => {
                        rows = rows.child(list_row(0, 44.).text_color(color(theme::MUTED)).child("还没有记住的项目"))
                    }
                    Some(listing) => {
                        for (i, p) in listing.iter().enumerate() {
                            let here = p.root == current;
                            let item = p.clone();
                            rows = rows.child(
                                list_row(i, 44.)
                                    .child(
                                        h_flex()
                                            .flex_1()
                                            .min_w_0()
                                            .gap(px(8.))
                                            .child(div().flex_none().child(p.name.clone()))
                                            .child(note(p.summary()).flex_shrink(1.).min_w_0().truncate()),
                                    )
                                    .when(here, |r| r.child(note("当前")))
                                    .when(!here && can_forget, |r| {
                                        r.child(
                                            small(SharedString::from(format!("tl-project-forget-{}", i)), "忘记", false)
                                                .aria_label(format!("忘记 {}", p.name))
                                                .on_click(cx.listener(move |d, _, w, cx| {
                                                    d.replace(Kind::Confirm(Confirm::Forget(item.clone())), w, cx)
                                                })),
                                        )
                                    }),
                            );
                        }
                    }
                }
                body = body
                    .child(title(Lucide::Folder, "管理项目".into()))
                    .child(sub(format!(
                        "{} 记住的项目。在哪个项目里发起对话，就测哪个项目，新项目第一次用时自动加入。",
                        self.target.name
                    )))
                    .child(rows)
                    .children(self.failure())
                    .child(
                        h_flex().mt(px(18.)).justify_end().child(
                            self.button("tl-projects-done", "完成", 0, &self.cancel)
                                .on_click(cx.listener(|d, _, w, cx| d.cancel(w, cx))),
                        ),
                    );
            }
            Kind::Confirm(confirm) => {
                let (head, text, label, icon) = match &confirm {
                    Confirm::Unbind(title, body) => (title.clone(), body.clone(), "改回只在本机", Lucide::Users),
                    Confirm::Remove(name) => (
                        format!("移除 {name}？"),
                        format!("{name} 的账号立即失效，所有连这个团队的项目都登录不了。已发布的用例和报告保留。"),
                        "移除",
                        Lucide::Users,
                    ),
                    Confirm::Forget(p) => (
                        format!("忘记 {}？", p.name),
                        p.forget.clone().unwrap_or_else(|| {
                            format!(
                                "{} 不再沿用 {} 的设置，下次在这个项目里使用时重新识别。",
                                self.target.name, p.name
                            )
                        }),
                        "忘记",
                        Lucide::Shield,
                    ),
                };
                body = body
                    .child(title(icon, head))
                    .child(sub(text))
                    .children(self.failure())
                    .child(self.foot(label.into(), true, cx));
            }
        }
        body
    }
}
