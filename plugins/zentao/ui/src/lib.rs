//! ZenTao's trusted GPUI layout. Account inputs, transport, preview actions,
//! keyboard routing and approval gestures remain with Dolina.
use gpui_kit::{
    AnyElement, Div, FontWeight, IntoElement, ParentElement as _, SharedString, Styled,
    component::{h_flex, v_flex},
    div,
    prelude::FluentBuilder as _,
    px, relative,
};
use dolina_gpui::{
    task::{
        Columns, Connection, Contribution, Detail, Entry, FormLayout, Header, Layout, Screenshots,
    },
    theme::{self, alpha, color},
};

pub const LAYOUT: Contribution = Contribution {
    adapter: dolina_zentao::ADAPTER,
    layout: &ZenTao,
};

struct ZenTao;

impl Layout for ZenTao {
    fn surface(&self) -> gpui_kit::Hsla {
        color(if theme::is_dark() {
            theme::LANE
        } else {
            theme::MAIN
        })
    }

    fn header(&self, header: Header<'_>) -> AnyElement {
        let mode = if header.writable {
            "确认后写回"
        } else {
            "仅查询"
        };
        h_flex()
            .min_w_0()
            .flex_wrap()
            .items_start()
            .gap(px(12.))
            .child(
                v_flex()
                    .flex_1()
                    .min_w(px(220.))
                    .gap(px(5.))
                    .child(
                        note(format!("插件「{}」 · {mode}", header.plugin))
                            .text_color(color(theme::FAINT)),
                    )
                    .child(
                        div()
                            .text_size(px(22.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(header.title.to_owned()),
                    )
                    .child(
                        h_flex()
                            .gap(px(6.))
                            .when(header.connected, |row| {
                                row.child(div().size(px(7.)).rounded_full().bg(color(
                                    if header.offline {
                                        theme::ORANGE
                                    } else {
                                        theme::GREEN
                                    },
                                )))
                            })
                            .child(header.subtitle),
                    ),
            )
            .when(!header.actions.is_empty(), |head| {
                head.child(h_flex().gap(px(8.)).children(header.actions))
            })
            .into_any_element()
    }

    fn field_placeholder(&self, id: &str, default: String) -> String {
        match id {
            "account" | "secret" => String::new(),
            _ => default,
        }
    }

    fn field_help(&self, id: &str, default: String) -> String {
        if id == "url" {
            "浏览器里打开禅道的地址，带不带 /zentao/ 都行。".into()
        } else {
            default
        }
    }

    fn connection(&self, form: Connection<'_>) -> FormLayout {
        let title = if form.editing {
            "连接设置".to_owned()
        } else {
            format!("连接{}", form.title)
        };
        FormLayout {
            intro: vec![
                v_flex()
                    .gap(px(6.))
                    .mb(px(4.))
                    .child(
                        div()
                            .text_size(px(16.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(title),
                    )
                    .child(
                        note(connection_hint(&form))
                            .text_size(px(13.))
                            .line_height(relative(1.55)),
                    )
                    .into_any_element(),
            ],
            order: ["url", "account", "secret"]
                .into_iter()
                .filter(|id| form.field_ids.contains(id))
                .map(str::to_owned)
                .collect(),
        }
    }

    fn columns(&self, columns: Columns) -> AnyElement {
        if columns.narrow {
            return if columns.showing_detail {
                columns.detail
            } else {
                columns.list
            };
        }
        h_flex()
            .items_start()
            .gap(px(16.))
            .child(
                div()
                    .flex_none()
                    .w(px(list_width(columns.width)))
                    .child(columns.list),
            )
            .child(div().flex_1().min_w_0().child(columns.detail))
            .into_any_element()
    }

    fn row(&self, entry: Entry<'_>) -> Vec<AnyElement> {
        let mut metadata = h_flex()
            .min_w_0()
            .gap(px(6.))
            .child(kind_tag(&entry))
            .child(number(&entry));
        if !entry.severity.is_empty() {
            metadata = metadata.child(
                note(entry.severity.to_owned())
                    .flex_none()
                    .when(matches!(entry.severity, "致命" | "严重"), |item| {
                        item.text_color(color(theme::RED))
                    }),
            );
        }
        let mut suffix = String::new();
        if !entry.updated.is_empty() {
            suffix = format!("· {}", entry.updated);
        }
        if entry.outside_inbox {
            suffix.push_str(" · 不在你的待办里");
        }
        vec![
            h_flex()
                .gap(px(12.))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_size(px(13.5))
                        .font_weight(FontWeight::MEDIUM)
                        .child(entry.title.to_owned()),
                )
                .child(pill(&entry))
                .into_any_element(),
            metadata.child(note(suffix).truncate()).into_any_element(),
        ]
    }

    fn detail(&self, item: Detail<'_>) -> Vec<AnyElement> {
        let entry = item.entry;
        let project = if item.in_project {
            "在当前项目"
        } else {
            ""
        };
        let attachment = if item.screenshots.is_some() {
            "和附件里的图片"
        } else {
            ""
        };
        let mut body = vec![
            v_flex()
                .gap(px(8.))
                .child(
                    h_flex()
                        .gap(px(8.))
                        .flex_wrap()
                        .child(kind_tag(&entry))
                        .child(number(&entry))
                        .child(pill(&entry))
                        .when(!entry.updated.is_empty(), |row| {
                            row.child(
                                note(format!("{} 更新", entry.updated))
                                    .text_color(color(theme::FAINT)),
                            )
                        }),
                )
                .child(
                    div()
                        .text_size(px(17.))
                        .line_height(relative(1.4))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(entry.title.to_owned()),
                )
                .into_any_element(),
            v_flex()
                .mt(px(2.))
                .gap(px(8.))
                .child(item.actions)
                .child(
                    note(format!(
                        "{project}新建对话，附上这条的详情{attachment}，你确认后再发送。"
                    ))
                    .text_color(color(theme::FAINT))
                    .line_height(relative(1.5)),
                )
                .into_any_element(),
        ];
        if item.cached {
            body.push(note("暂时无法更新详情，显示已缓存的内容。").into_any_element());
        }
        if let Some((_, value)) = item.fields.iter().find(|(label, _)| label == "关闭信息") {
            body.push(
                note(format!("已关闭 · {value}"))
                    .text_size(px(12.5))
                    .rounded(px(8.))
                    .px(px(12.))
                    .py(px(9.))
                    .bg(color(theme::HOVER))
                    .into_any_element(),
            );
        }
        let fields = detail_fields(entry.kind, item.fields);
        if !fields.is_empty() {
            body.push(
                div()
                    .grid()
                    .grid_cols(field_columns(item.width, item.narrow))
                    .mt(px(4.))
                    .mb(px(4.))
                    .py(px(12.))
                    .gap_x(px(18.))
                    .gap_y(px(10.))
                    .border_y_1()
                    .border_color(color(theme::LINE_SOFT))
                    .children(fields.into_iter().map(|(label, value)| {
                        v_flex()
                            .min_w_0()
                            .gap(px(3.))
                            .child(
                                note(label.clone())
                                    .text_size(px(11.5))
                                    .text_color(color(theme::FAINT)),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .text_size(px(13.))
                                    .text_color(color(theme::TEXT_2))
                                    .child(value.clone()),
                            )
                    }))
                    .into_any_element(),
            );
        }
        body.extend(item.sections.iter().map(|(label, value)| {
            v_flex()
                .mt(px(2.))
                .gap(px(6.))
                .child(note(label.clone()).font_weight(FontWeight::MEDIUM))
                .child(
                    div()
                        .text_size(px(13.))
                        .text_color(color(theme::TEXT_2))
                        .line_height(relative(1.6))
                        .child(value.clone()),
                )
                .into_any_element()
        }));
        if let Some(images) = item.screenshots {
            body.push(screenshots(images));
        }
        if !item.history.is_empty() {
            body.push(
                v_flex()
                    .mt(px(2.))
                    .gap(px(4.))
                    .child(note("最近动态").font_weight(FontWeight::MEDIUM).mb(px(2.)))
                    .children(
                        item.history
                            .iter()
                            .map(|event| note(event.clone()).text_size(px(12.5))),
                    )
                    .into_any_element(),
            );
        }
        body
    }
}

fn connection_hint(form: &Connection<'_>) -> String {
    if form.editing {
        return "改了地址、账号或密码会重新登录。所有项目共用这个连接。".into();
    }
    let storage = if form.keychain {
        "；密码存在系统钥匙串，只交给禅道插件。"
    } else {
        "。"
    };
    format!(
        "填你登录{}网页用的地址、账号和密码。所有项目共用这个连接{storage}",
        form.title
    )
}

/// Only order fields returned by the source. Keep custom fields and their
/// relative order, and never fill absent values with prototype data.
fn detail_fields<'a>(kind: &str, fields: &'a [(String, String)]) -> Vec<&'a (String, String)> {
    let order = match kind {
        "bug" => &[
            "产品",
            "模块",
            "严重程度",
            "优先级",
            "Bug 类型",
            "影响版本",
            "指派给",
            "创建",
        ][..],
        "task" => &[
            "所属执行",
            "模块",
            "任务类型",
            "优先级",
            "工时",
            "截止",
            "指派给",
            "创建",
        ][..],
        "story" => &[
            "产品",
            "模块",
            "来源",
            "阶段",
            "优先级",
            "预计",
            "指派给",
            "创建",
        ][..],
        _ => &[],
    };
    let mut fields = fields
        .iter()
        .filter(|(label, _)| label != "关闭信息")
        .collect::<Vec<_>>();
    fields.sort_by_key(|(label, _)| {
        order
            .iter()
            .position(|key| key == label)
            .unwrap_or(usize::MAX)
    });
    fields
}

fn screenshots(images: Screenshots<'_>) -> AnyElement {
    v_flex()
        .gap(px(6.))
        .child(note(format!("附件 {}", images.count)).font_weight(FontWeight::MEDIUM))
        .when(images.loading.is_none() && images.missing, |body| {
            body.child(note(format!(
                "部分截图不可用，可在{}原事项中查看。",
                images.provider
            )))
        })
        .when_some(images.loading, |body, spinner| {
            body.child(
                h_flex()
                    .gap(px(8.))
                    .child(spinner)
                    .child(note("正在读取截图…")),
            )
        })
        .child(h_flex().gap(px(8.)).flex_wrap().children(images.thumbnails))
        .into_any_element()
}

fn note(text: impl Into<SharedString>) -> Div {
    div()
        .min_w_0()
        .text_size(px(12.))
        .text_color(color(theme::MUTED))
        .child(text.into())
}

fn number(entry: &Entry<'_>) -> Div {
    note(entry.id.to_owned())
        .flex_none()
        .font_family(entry.mono.clone())
        .font_weight(FontWeight::MEDIUM)
        .text_size(px(11.5))
        .text_color(color(theme::FAINT))
}

fn pill(entry: &Entry<'_>) -> Div {
    let (tone, bg) = match entry.status {
        "已关闭" | "已取消" | "草稿" => (theme::MUTED, color(theme::HOVER)),
        "已解决" | "已完成" => (theme::GREEN, alpha(theme::GREEN, 0.11)),
        "激活" if entry.kind == "story" => (theme::MUTED, color(theme::HOVER)),
        _ => (theme::ACCENT_TEXT, alpha(theme::ACCENT, 0.12)),
    };
    h_flex()
        .gap(px(5.))
        .px(px(8.))
        .h(px(20.))
        .flex_none()
        .rounded(px(10.))
        .bg(bg)
        .child(div().size(px(6.)).rounded_full().bg(color(tone)))
        .text_size(px(11.5))
        .text_color(color(tone))
        .child(entry.status.to_owned())
}

// m4t-split uses .9fr / 1.25fr with a 16px gutter. The detail grid has
// two 20px insets, a 1px border, 18px gutters and a 130px minimum track.
fn list_width(width: f32) -> f32 {
    ((width - 16.) * 0.9 / 2.15).max(300.)
}

fn field_columns(width: f32, narrow: bool) -> u16 {
    let panel = if narrow {
        width
    } else {
        width - list_width(width) - 16.
    };
    ((panel - 42. + 18.) / 148.).floor().max(1.) as u16
}

fn kind_tag(entry: &Entry<'_>) -> Div {
    let tone = match entry.kind {
        "bug" => theme::RED,
        "story" => theme::GREEN,
        _ => theme::BLUE,
    };
    div()
        .flex_none()
        .line_height(px(17.))
        .px(px(5.))
        .rounded(px(4.))
        .bg(alpha(tone, 0.11))
        .text_color(color(tone))
        .text_size(px(11.))
        .child(entry.kind_label.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keychain_copy_requires_an_enabled_system_keychain() {
        let mut form = Connection {
            title: "禅道",
            editing: false,
            field_ids: &[],
            keychain: false,
        };
        assert!(!connection_hint(&form).contains("钥匙串"));
        form.keychain = true;
        assert!(connection_hint(&form).contains("系统钥匙串"));
        form.editing = true;
        assert!(!connection_hint(&form).contains("钥匙串"));
    }

    #[test]
    fn native_order_keeps_server_fields_and_skips_the_closure_banner() {
        let fields = ["截止", "创建", "工时", "关闭信息", "模块", "团队", "回归"]
            .map(|s| (s.to_owned(), "v".into()));
        let ordered = detail_fields("task", &fields);
        assert_eq!(
            ordered.iter().map(|kv| kv.0.as_str()).collect::<Vec<_>>(),
            ["模块", "工时", "截止", "创建", "团队", "回归"]
        );
    }

    #[test]
    fn prototype_grid_respects_the_panel_insets_and_column_gutter() {
        assert_eq!(list_width(721.), 300.);
        assert_eq!(field_columns(1040., false), 3);
        assert_eq!(field_columns(721., false), 2);
        assert_eq!(field_columns(520., true), 3);
        assert_eq!(field_columns(468., true), 3);
        assert_eq!(field_columns(467., true), 2);
        assert_eq!(field_columns(260., true), 1);
    }
}
