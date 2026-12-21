use super::*;
use gpui_kit::component::{Sizable as _, button::ButtonVariants as _};
use gpui_kit::component::{button::Button, spinner::Spinner};

#[derive(PartialEq, Eq)]
enum Summary {
    Active(usize, String),
    Failed(Option<usize>, String),
}
struct Indicator {
    target: Target,
    summary: Option<Summary>,
    compact: bool,
}

pub(crate) fn status_indicator(
    target: Target,
    compact: bool,
    w: &mut Window,
    cx: &mut App,
) -> AnyElement {
    if !target.lists_runs() {
        return div().into_any_element();
    }
    let key = run_card::card_key(&target, "status", if compact { "compact" } else { "full" });
    w.use_keyed_state(key, cx, |_, cx| {
        let t = target.clone();
        cx.spawn(async move |indicator, cx| {
            let mut seen = None;
            let mut active = false;
            loop {
                let revision = t.state_revision(false);
                if !active && seen == Some(revision) {
                    cx.background_executor().timer(Duration::from_secs(1)).await;
                    if indicator.upgrade().is_none() {
                        break;
                    }
                    continue;
                }
                seen = Some(revision);
                let target = t.clone();
                let runs = cx
                    .background_spawn(async move { target.run_states(None) })
                    .await;
                let summary = runs.ok().and_then(|runs| {
                    let mut active = runs.iter().filter(|r| r.ended_at.is_none());
                    if let Some(first) = active.next() {
                        return Some(Summary::Active(1 + active.count(), first.run_id.clone()));
                    }
                    let latest = runs.first().filter(|r| {
                        r.state == "failed" && r.outcome.as_deref() != Some("blocked")
                    })?;
                    Some(Summary::Failed(latest.failed_cases, latest.run_id.clone()))
                });
                active = matches!(summary, Some(Summary::Active(..)));
                if indicator
                    .update(cx, |s: &mut Indicator, cx| {
                        if s.summary != summary {
                            s.summary = summary;
                            cx.notify();
                        }
                    })
                    .is_err()
                {
                    break;
                }
                cx.background_executor().timer(Duration::from_secs(2)).await;
                if indicator.upgrade().is_none() {
                    break;
                }
            }
        })
        .detach();
        Indicator {
            target,
            summary: None,
            compact,
        }
    })
    .into_any_element()
}
impl Render for Indicator {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let target = &self.target;
        let Some(summary) = &self.summary else {
            return div().into_any_element();
        };
        let active = matches!(summary, Summary::Active(..));
        let (label, badge, id) = match summary {
            Summary::Active(n, id) => (
                format!("{} · {n} 个运行中", target.source.title),
                n.to_string(),
                id.clone(),
            ),
            Summary::Failed(Some(n), id) if *n > 0 => (
                format!("{} · {n} 项失败", target.source.title),
                n.to_string(),
                id.clone(),
            ),
            Summary::Failed(_, id) => (
                format!("{} · 运行失败", target.source.title),
                "!".to_owned(),
                id.clone(),
            ),
        };
        let target = target.clone();
        let mark = if self.compact {
            Icon::new(target.icon).size(px(12.)).into_any_element()
        } else if active {
            Spinner::new().with_size(px(11.)).into_any_element()
        } else {
            div()
                .size(px(6.))
                .rounded_full()
                .bg(color(theme::RED))
                .into_any_element()
        };
        Button::new(SharedString::from(format!(
            "plugin-run-status-{}",
            target.plugin
        )))
        .ghost()
        .h(px(22.))
        .px(px(6.))
        .accessibility_label(label.clone())
        .tooltip(format!("{label} · 打开{}", target.source.title))
        .child(
            h_flex()
                .gap(px(5.))
                .text_size(px(12.))
                .child(mark)
                .child(if self.compact { badge } else { label }),
        )
        .on_click(move |_, w, cx| {
            let target = target.clone();
            let id = id.clone();
            target.open(Some(id), w, cx);
        })
        .into_any_element()
    }
}

impl Dashboard {
    pub(super) fn watch_idle_runs(
        &self,
        target: Target,
        generation: u64,
        known: Vec<(String, String)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !target.lists_runs() {
            return;
        }
        let mut seen = target.state_revision(false);
        cx.spawn_in(window, async move |ws, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(5)).await;
                let visible = ws
                    .read_with(cx, |ws, _| {
                        ws.plugin_surface
                            .open
                            .as_ref()
                            .is_some_and(|p| p.generation == generation)
                    })
                    .unwrap_or(false);
                if !visible {
                    break;
                }
                let revision = target.state_revision(false);
                if revision == seen {
                    continue;
                }
                seen = revision;
                let target = target.clone();
                let runs = cx
                    .background_spawn(async move { target.run_states(Some("regression")) })
                    .await;
                let Ok(runs) = runs else { break };
                if runs
                    .iter()
                    .map(|r| (&r.run_id, &r.state))
                    .ne(known.iter().map(|(id, s)| (id, s)))
                {
                    let _ = ws.update_in(cx, |ws, w, cx| {
                        if ws
                            .plugin_surface
                            .open
                            .as_ref()
                            .is_some_and(|o| o.generation == generation)
                        {
                            ws.load_test_reports(None, w, cx);
                        }
                    });
                    break;
                }
            }
        })
        .detach();
    }
}
