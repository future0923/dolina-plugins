use super::*;
use dashboard::{button, elapsed, platform_label};
use std::collections::BTreeMap;

pub(super) fn selection(page: &Page) -> Option<(&Report, &Case, &Attempt, &Step)> {
    let r = page.report.as_ref()?;
    let c = r.cases.get(page.case)?;
    let a = c.attempts.get(page.attempt)?;
    Some((r, c, a, a.steps.get(page.step?)?))
}
pub(super) fn initial_tab(page: &Page) -> usize {
    selection(page).map_or(0, |(_, _, _, step)| step.initial_tab())
}
pub(super) fn reference(page: &Page, target: &Target) -> Option<File> {
    let (report, case, attempt, step) = selection(page)?;
    Some(
        ChatStep::capture(report, case, page.attempt, attempt, step, target, None).attachment(None),
    )
}

pub(super) fn image_reference(
    page: &Page,
    target: &Target,
    step: &Step,
    id: &str,
    name: &str,
) -> Option<File> {
    let (report, case, attempt, _) = selection(page)?;
    let reference = ChatStep::capture(report, case, page.attempt, attempt, step, target, None);
    Some(reference.attachment(Some(vec![json!({"id":id,"name":name,"purged":false})])))
}

pub(super) struct ChatStep {
    pub(super) link: ReportLink,
    pub(super) source: Option<uuid::Uuid>,
    data: Value,
    images: Vec<(String, String, bool)>,
}

impl ChatStep {
    fn capture(
        report: &Report,
        case: &Case,
        index: usize,
        attempt: &Attempt,
        step: &Step,
        target: &Target,
        baseline: Option<bool>,
    ) -> Self {
        let checks = step_checks(attempt, step);
        let summary = checks
            .first()
            .map(|e| {
                format!(
                    "期望 {} · 实际 {}",
                    value(&e["expected"]),
                    value(&e["actual"])
                )
            })
            .unwrap_or_else(|| status(step_state(step)).0.into());
        let link = ReportLink {
            plugin: target.plugin.clone(),
            project: target.project.clone(),
            run: report.run.run_id.clone(),
            case: case.id.clone(),
            attempt: index,
            step: step.step_id.clone(),
            title: format!(
                "{} · {} · {}",
                platform_label(&report.platforms, &case.project),
                case.title,
                step.label()
            ),
            summary,
        };
        let mut data = json!({"ref":format!("{}://{}/case/{}/step/{}",target.scheme(),link.run,link.case,link.step),
            "attempt":index,"file":case.file,"line":case.line,"title":link.title,"summary":link.summary,
            "project":case.project,"result":step_state(step),"checks":checks,"error":step.error.as_deref().map(plain_error)});
        if let Some(baseline) = baseline {
            data["comparisonRole"] = json!(if baseline { "baseline" } else { "current" });
        }
        let images = artifacts::step_images(attempt, step)
            .into_iter()
            .map(|image| (image.id.clone(), image.name.clone(), image.purged))
            .collect();
        Self {
            link,
            data,
            images,
            source: report.source_conversation,
        }
    }

    pub(super) fn from_comparison(
        report: &Report,
        case_id: &str,
        step_id: &str,
        baseline: bool,
        target: &Target,
    ) -> Option<Self> {
        let case = report.cases.iter().find(|c| c.id == case_id)?;
        let (index, attempt) = case.attempts.iter().enumerate().next_back()?;
        let step = attempt.steps.iter().find(|s| s.step_id == step_id)?;
        Some(Self::capture(
            report,
            case,
            index,
            attempt,
            step,
            target,
            Some(baseline),
        ))
    }

    fn attachment(&self, screenshots: Option<Vec<Value>>) -> File {
        let mut data = self.data.clone();
        if let Some(images) = screenshots {
            data["screenshots"] = json!(images);
        }
        File::Reference {
            resource: serde_json::to_value(&self.link).unwrap(),
            text: data.to_string(),
        }
    }
}

pub(super) fn comparison_files(
    target: &Target,
    steps: &[ChatStep; 2],
) -> Result<Vec<File>, String> {
    let mut files = Vec::new();
    for step in steps {
        let mut screenshots = Vec::new();
        for (id, name, purged) in &step.images {
            let name = format!(
                "{} · {} · {}",
                step.data["project"].as_str().unwrap_or(""),
                step.link.run.chars().take(8).collect::<String>(),
                name
            );
            let image = if *purged {
                None
            } else {
                let method = target
                    .source
                    .artifact
                    .as_ref()
                    .ok_or("插件未提供附件读取工具")?;
                let data = target.read_tool(method, &json!({"runId":step.link.run,"id":id}))?;
                artifacts::image_attachment(data, name.clone())?
            };
            screenshots.push(json!({"id": id, "name": name, "purged": image.is_none()}));
            if let Some(image) = image {
                files.push(image);
            }
        }
        files.push(step.attachment(Some(screenshots)));
    }
    Ok(files)
}
fn step_state(step: &Step) -> &'static str {
    if step.skipped {
        "skipped"
    } else if step.error.is_some() {
        "failed"
    } else if step.duration_ms.is_some() {
        "passed"
    } else {
        "running"
    }
}
fn dot(state: &str) -> gpui_kit::Div {
    let dot = div().size(px(8.)).flex_none().rounded_full();
    match state {
        "skipped" | "definition" => dot.border_1().border_color(color(theme::FAINT)),
        "failed" => dot.bg(color(theme::RED)).shadow(vec![BoxShadow {
            inset: false,
            color: alpha(theme::RED, 0.16),
            offset: gpui_kit::point(px(0.), px(0.)),
            blur_radius: px(0.),
            spread_radius: px(3.),
        }]),
        _ => dot.bg(color(status(state).1)),
    }
}
fn chevron(progress: f32) -> Icon {
    Icon::new(Lucide::ChevronRight)
        .size(px(12.))
        .text_color(color(theme::FAINT))
        .rotate(gpui_kit::radians(progress * std::f32::consts::FRAC_PI_2))
}
pub(super) struct TreeFold {
    from: f32,
    to: f32,
    changed: Instant,
}
impl TreeFold {
    fn fraction(&self) -> f32 {
        let t = (self.changed.elapsed().as_secs_f32() / 0.24).min(1.);
        self.from + (self.to - self.from) * theme::ease(t, [0.2, 0.8, 0.2, 1.])
    }
}
pub(super) fn toggle_fold(folds: &mut HashMap<String, TreeFold>, key: String, open: bool) {
    let to = if open { 1. } else { 0. };
    let from = folds.get(&key).map_or(1. - to, TreeFold::fraction);
    folds.insert(
        key,
        TreeFold {
            from,
            to,
            changed: Instant::now(),
        },
    );
}
fn fold_fraction(page: &Page, key: &str, open: bool, window: &mut Window, cx: &App) -> f32 {
    if !cx.reduce_motion()
        && let Some(fold) = page.tree_folds.get(key)
        && fold.changed.elapsed() < Duration::from_millis(240)
    {
        window.request_animation_frame();
        return fold.fraction();
    }
    if open { 1. } else { 0. }
}
fn clipped(body: gpui_kit::Div, height: f32, fraction: f32) -> AnyElement {
    if fraction >= 1. {
        return body.into_any_element();
    }
    div()
        .h(px(height * fraction))
        .overflow_hidden()
        .child(body.flex_none())
        .into_any_element()
}
fn tree_row(
    el: gpui_kit::Stateful<gpui_kit::Div>,
    choice: Select,
    expanded: Option<bool>,
    focus: &FocusHandle,
    parent: Option<FocusHandle>,
    order: Option<&Rc<std::cell::RefCell<Vec<FocusHandle>>>>,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let Some(order) = order else {
        return el.into_any_element();
    };
    let index = order.borrow().len();
    order.borrow_mut().push(focus.clone());
    let order = order.clone();
    let el = el.track_focus(focus);
    let toggle = choice.clone();
    trigger(
        el.on_key_down(cx.listener(move |ws, e: &gpui_kit::KeyDownEvent, w, cx| {
            match e.keystroke.key.as_str() {
                "up" | "down" => {
                    let offset = if e.keystroke.key == "up" { -1 } else { 1 };
                    if let Some(next) = index
                        .checked_add_signed(offset)
                        .and_then(|i| order.borrow().get(i).cloned())
                    {
                        w.focus(&next, cx);
                    }
                }
                "left" if expanded == Some(true) => ws.test_report_select(toggle.clone(), w, cx),
                "left" if parent.is_some() => w.focus(parent.as_ref().unwrap(), cx),
                "right" if expanded == Some(false) => ws.test_report_select(toggle.clone(), w, cx),
                _ => return,
            }
            cx.stop_propagation();
        })),
        choice,
        cx,
    )
}
struct Steps<'a> {
    key: &'a str,
    cases: &'a [Case],
    platforms: &'a dashboard::Platforms,
    environment: &'a str,
    definition: bool,
}

impl Steps<'_> {
    fn dot(&self, step: &Step) -> gpui_kit::Div {
        dot(if self.definition {
            "definition"
        } else {
            step_state(step)
        })
    }

    fn selected(&self, page: &Page) -> Option<(&Case, &Attempt, &Step)> {
        let case = self.cases.get(page.case)?;
        let attempt = case.attempts.get(page.attempt)?;
        Some((case, attempt, attempt.steps.get(page.step?)?))
    }
}

// Pending rows have no recording, evidence or focus target. As soon as a
// real step owns a cell it is represented by that step in the tree.
fn pending_row(project: &str, index: usize, title: &str, last: bool) -> impl IntoElement {
    h_flex()
        .id(format!("tl-pending-{project}-{index}"))
        .test_support()
        .h(px(30.))
        .flex_none()
        .relative()
        .pl(px(38.))
        .pr(px(12.))
        .gap(px(9.))
        .child(
            div()
                .absolute()
                .top_0()
                .bottom(relative(if last { 0.5 } else { 0. }))
                .left(px(17.))
                .w(px(1.))
                .bg(color(theme::LINE)),
        )
        .child(
            div()
                .absolute()
                .top(relative(0.5))
                .left(px(17.))
                .w(px(13.))
                .h(px(1.))
                .bg(color(theme::LINE)),
        )
        .child(dot("definition"))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_size(px(12.5))
                .text_color(color(theme::MUTED))
                .child(if title.is_empty() {
                    format!("第 {} 步", index + 1)
                } else {
                    title.to_owned()
                }),
        )
}

fn plan_count(checks: bool, total: usize) -> String {
    if checks {
        format!("{total} 个核对项")
    } else {
        format!("{total} 步")
    }
}

fn tree(
    page: &Page,
    data: &Steps,
    compact: bool,
    window: &mut Window,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let order = Rc::new(std::cell::RefCell::new(Vec::new()));
    let frame = frame().bg(color(theme::LANE)).child(
        h_flex()
            .flex_wrap()
            .px(px(12.))
            .py(px(10.))
            .gap(px(3.))
            .border_b_1()
            .border_color(color(theme::LINE_SOFT))
            .when(data.definition, |row| row.child(detail("测试步骤")))
            .when(!data.definition, |row| {
                row.child(
                    h_flex()
                        .gap(px(2.))
                        .p(px(3.))
                        .rounded(px(9.))
                        .border_1()
                        .border_color(color(theme::LINE_SOFT))
                        .bg(color(theme::FIELD))
                        .children([(false, "全部"), (true, "只看失败")].into_iter().map(
                            |(failed, label)| {
                                let active = failed == page.failed_only;
                                trigger(
                                    h_flex()
                                        .id(format!("tl-filter-{failed}"))
                                        .aria_selected(active)
                                        .h(px(24.))
                                        .px(px(9.))
                                        .rounded(px(6.))
                                        .text_size(px(12.))
                                        .text_color(color(if active {
                                            theme::TEXT
                                        } else {
                                            theme::MUTED
                                        }))
                                        .when(active, |el| el.bg(color(theme::RAISED)).shadow_sm())
                                        .child(label),
                                    Select::FailedOnly(failed),
                                    cx,
                                )
                            },
                        )),
                )
            })
            .child(div().flex_1())
            .child(detail("↑↓ 移动 · ←→ 收起展开").text_size(px(11.))),
    );
    let mut el = v_flex()
        .id("tl-tree-body")
        .pt(px(4.))
        .pb(px(8.))
        .when(!compact, |body| {
            let scroll = page.tree_scroll.clone();
            body.max_h((window.viewport_size().height - px(220.)).max(px(90.)))
                .track_scroll(&scroll)
                .overflow_y_scroll()
                .on_scroll(move |_, _, cx| {
                    // Keep a wheel or trackpad gesture in the tree even at its
                    // edges. Short trees still let the report scroll normally.
                    if scroll.max_offset().y > px(0.) {
                        cx.stop_propagation();
                    }
                })
        });
    let mut groups = BTreeMap::<&str, Vec<(usize, &Case)>>::new();
    for (i, c) in data.cases.iter().enumerate() {
        groups.entry(&c.project).or_default().push((i, c));
    }
    let mut groups: Vec<_> = groups.into_iter().collect();
    if data.definition {
        groups.sort_by_key(|(_, cases)| cases[0].0);
    } else {
        groups.sort_by_key(|(name, _)| dashboard::platform_rank(data.platforms, name));
    }
    for (platform, cases) in groups {
        let open = page.groups.contains(platform);
        let group_key = format!("group-{platform}");
        let group_amount = fold_fraction(page, &group_key, open, window, cx);
        let group_focus = window
            .use_keyed_state(format!("tl-{}-{group_key}", data.key), cx, |_, cx| {
                cx.focus_handle()
            })
            .read(cx)
            .clone();
        let bad = cases
            .iter()
            .filter(|(_, c)| c.result.as_deref() == Some("failed"))
            .count();
        let count = if data.definition {
            format!(
                "{} 步",
                cases
                    .iter()
                    .map(|(_, c)| c.attempts.first().map_or(0, |a| a.steps.len()))
                    .sum::<usize>()
            )
        } else if cases.len() == 1 && !cases[0].1.step_plan.is_empty() {
            let case = cases[0].1;
            plan_count(
                case.step_plan_kind.as_deref() == Some("checks"),
                case.step_plan.len(),
            )
        } else if bad > 0 {
            format!("{} 失败 · {} 项", bad, cases.len())
        } else {
            format!("{} 项", cases.len())
        };
        el = el.child(tree_row(
            h_flex()
                .id(format!("tl-grp-{platform}"))
                .flex_none()
                .aria_expanded(open)
                .px(px(12.))
                .pt(px(9.))
                .pb(px(6.))
                .gap(px(8.))
                .child(chevron(group_amount))
                .child(
                    div()
                        .text_size(px(12.))
                        .font_weight(FontWeight::MEDIUM)
                        .child(platform_label(data.platforms, platform).to_owned()),
                )
                .child(
                    detail(
                        cases
                            .iter()
                            .find_map(|(_, c)| c.device_label.clone())
                            .unwrap_or_else(|| {
                                if dashboard::platform_uses_device(data.platforms, platform) {
                                    String::new()
                                } else {
                                    data.environment.to_owned()
                                }
                            }),
                    )
                    .text_color(color(theme::FAINT))
                    .text_size(px(11.5))
                    .flex_1()
                    .min_w_0()
                    .truncate(),
                )
                .child(
                    detail(count)
                        .font_family(theme::mono(cx))
                        .text_size(px(11.5))
                        .text_color(color(if bad > 0 { theme::RED } else { theme::FAINT })),
                ),
            Select::Group(platform.into()),
            Some(open),
            &group_focus,
            None,
            Some(&order),
            cx,
        ));
        if group_amount == 0. {
            continue;
        }
        let mut group_rows = v_flex();
        let mut group_height = 0.;
        if page.failed_only && bad == 0 {
            group_rows = group_rows.child(detail("这个平台没有失败").px(px(16.)).h(px(22.)));
            group_height += 22.;
        }
        for (i, c) in cases {
            let state = if data.definition {
                "definition"
            } else {
                c.result.as_deref().unwrap_or("running")
            };
            if page.failed_only && state != "failed" {
                continue;
            }
            let expanded = page.expanded_cases.contains(&i);
            let case_key = format!("case-{i}");
            let case_amount = fold_fraction(page, &case_key, expanded, window, cx);
            let case_focus = window
                .use_keyed_state(format!("tl-{}-{case_key}", data.key), cx, |_, cx| {
                    cx.focus_handle()
                })
                .read(cx)
                .clone();
            let attempt = if i == page.case {
                c.attempts.get(page.attempt)
            } else {
                c.attempts.last()
            };
            group_rows = group_rows.child(tree_row(
                h_flex()
                    .id(format!("tl-case-{i}"))
                    .h(px(34.))
                    .flex_none()
                    .aria_expanded(expanded)
                    .px(px(14.))
                    .py(px(7.))
                    .gap(px(8.))
                    .child(chevron(case_amount))
                    .child(dot(state))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(13.))
                            .child(c.title.clone()),
                    )
                    .when_some(attempt.and_then(|a| a.duration_ms), |r, ms| {
                        r.child(
                            detail(elapsed(ms as i64))
                                .text_size(px(11.))
                                .font_family(theme::mono(cx))
                                .text_color(color(theme::FAINT)),
                        )
                    }),
                Select::Case(i),
                Some(expanded),
                &case_focus,
                Some(group_focus.clone()),
                open.then_some(&order),
                cx,
            ));
            group_height += 34.;
            let mut steps = v_flex();
            let mut steps_height = 0.;
            let Some(a) = attempt.filter(|_| case_amount > 0.) else {
                continue;
            };
            let pending: Vec<_> = c
                .step_plan
                .iter()
                .enumerate()
                .filter(|(_, cell)| cell.state == StepState::Pending && cell.step_id.is_none())
                .filter(|_| {
                    (i != page.case || page.attempt + 1 == c.attempts.len()) && !page.failed_only
                })
                .collect();
            let mut visible = a
                .steps
                .iter()
                .enumerate()
                .filter(|(j, step)| (page.case == i && page.step == Some(*j)) || step.in_tree())
                .peekable();
            while let Some((j, s)) = visible.next() {
                let indent = 18. * ancestors(a, s).filter(|p| p.in_tree()).count().min(4) as f32;
                let selected = page.case == i && page.step == Some(j);
                let last = visible.peek().is_none() && pending.is_empty();
                let step_focus = page
                    .step_focus
                    .as_ref()
                    .filter(|_| selected)
                    .cloned()
                    .unwrap_or_else(|| {
                        window
                            .use_keyed_state(format!("tl-{}-s-{i}-{j}", data.key), cx, |_, cx| {
                                cx.focus_handle()
                            })
                            .read(cx)
                            .clone()
                    });
                steps_height += 30.;
                steps = steps.child(tree_row(
                    h_flex()
                        .id(format!("tl-step-{i}-{j}"))
                        .h(px(30.))
                        .flex_none()
                        .aria_selected(selected)
                        .relative()
                        .pl(px(38. + indent))
                        .pr(px(12.))
                        .py(px(6.))
                        .gap(px(9.))
                        .when(selected, |el| {
                            el.bg(alpha(theme::ACCENT, 0.09)).child(
                                div()
                                    .absolute()
                                    .top_0()
                                    .bottom_0()
                                    .left_0()
                                    .w(px(2.))
                                    .bg(color(theme::ACCENT)),
                            )
                        })
                        .child(
                            div()
                                .absolute()
                                .top_0()
                                .bottom(if last { relative(0.5) } else { relative(0.) })
                                .left(px(17. + indent))
                                .w(px(1.))
                                .bg(color(theme::LINE)),
                        )
                        .child(
                            div()
                                .absolute()
                                .top(relative(0.5))
                                .left(px(17. + indent))
                                .w(px(13.))
                                .h(px(1.))
                                .bg(color(theme::LINE)),
                        )
                        .child(data.dot(s))
                        .child(
                            h_flex()
                                .flex_1()
                                .min_w_0()
                                .overflow_hidden()
                                .gap(px(6.))
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(px(12.5))
                                        .text_color(color(if selected {
                                            theme::TEXT
                                        } else if s.skipped {
                                            theme::FAINT
                                        } else {
                                            theme::MUTED
                                        }))
                                        .child(s.label().to_owned()),
                                )
                                .when_some(
                                    s.evidence.iter().find_map(|record| {
                                        record.data["rule"]
                                            .as_str()
                                            .or(record.data["summary"].as_str())
                                    }),
                                    |el, hint| {
                                        el.child(
                                            detail(hint.to_owned())
                                                .min_w_0()
                                                .truncate()
                                                .text_size(px(11.5))
                                                .text_color(color(theme::FAINT)),
                                        )
                                    },
                                ),
                        )
                        .child(
                            detail(if s.skipped {
                                "跳过".to_owned()
                            } else {
                                s.duration_ms
                                    .map(|ms| elapsed(ms as i64))
                                    .unwrap_or_default()
                            })
                            .font_family(theme::mono(cx))
                            .text_size(px(11.))
                            .text_color(color(theme::FAINT)),
                        ),
                    Select::Step(i, j, step_focus.clone(), compact),
                    None,
                    &step_focus,
                    Some(case_focus.clone()),
                    (open && expanded).then_some(&order),
                    cx,
                ));
            }
            for (n, (index, cell)) in pending.iter().enumerate() {
                steps_height += 30.;
                steps = steps.child(pending_row(
                    platform,
                    *index,
                    &cell.title,
                    n + 1 == pending.len(),
                ));
            }
            group_height += steps_height * case_amount;
            group_rows = group_rows.child(clipped(steps, steps_height, case_amount));
        }
        el = el.child(clipped(group_rows, group_height, group_amount));
    }
    if !data.definition
        && !page.failed_only
        && let Some(report) = page.report.as_deref()
    {
        let mut waiting: Vec<_> = report.step_plans_by_project.iter().collect();
        waiting.sort_by_key(|(name, _)| dashboard::platform_rank(data.platforms, name));
        for (project, plan) in waiting {
            let checks = report
                .step_plan_kinds_by_project
                .get(project)
                .is_some_and(|k| k == "checks");
            el = el.child(
                h_flex()
                    .justify_between()
                    .px(px(12.))
                    .h(px(34.))
                    .flex_none()
                    .child(detail(platform_label(data.platforms, project).to_owned()))
                    .child(detail(plan_count(checks, plan.len()))),
            );
            for (index, cell) in plan.iter().enumerate() {
                el = el.child(pending_row(
                    project,
                    index,
                    &cell.title,
                    index + 1 == plan.len(),
                ));
            }
        }
    }
    frame.child(el).into_any_element()
}
pub(super) fn notice(icon: Lucide, text: &str) -> AnyElement {
    h_flex()
        .p(px(14.))
        .gap(px(8.))
        .rounded(px(10.))
        .border_1()
        .border_color(color(theme::LINE_SOFT))
        .child(
            Icon::new(icon)
                .size(px(15.))
                .text_color(color(theme::MUTED)),
        )
        .child(detail(text.to_owned()))
        .into_any_element()
}
pub(super) fn step_checks<'a>(a: &'a Attempt, s: &'a Step) -> Vec<&'a Value> {
    let mut records: Vec<_> = s
        .evidence
        .iter()
        .filter(|r| r.kind == "check")
        .map(|r| &r.data)
        .collect();
    if records.is_empty() && !s.step_id.is_empty() {
        records.extend(
            a.steps
                .iter()
                .filter(|child| child.parent_id.as_deref() == Some(&s.step_id))
                .flat_map(|child| &child.evidence)
                .filter(|r| r.kind == "check")
                .map(|r| &r.data),
        );
    }
    records
}
// StyledText uses UTF-8 byte offsets. Compare characters so the highlighted
// span never splits a currency symbol or non-ASCII label.
fn changed_part(text: &str, peer: &str) -> Option<std::ops::Range<usize>> {
    let prefix: usize = text
        .chars()
        .zip(peer.chars())
        .take_while(|(a, b)| a == b)
        .map(|(ch, _)| ch.len_utf8())
        .sum();
    let suffix: usize = text[prefix..]
        .chars()
        .rev()
        .zip(peer[prefix..].chars().rev())
        .take_while(|(a, b)| a == b)
        .map(|(ch, _)| ch.len_utf8())
        .sum();
    (prefix + suffix < text.len()).then_some(prefix..text.len() - suffix)
}

#[test]
fn highlights_only_differing_text_at_character_boundaries() {
    for (text, other, expected) in [
        ("-¥10.00", "-¥9.00", Some("10")),
        ("-¥9.00", "-¥10.00", Some("9")),
        ("已付款", "已退款", Some("付")),
        ("已付款", "已付款", None),
        ("a", "ab", None),
        ("", "0", None),
    ] {
        assert_eq!(changed_part(text, other).map(|r| &text[r]), expected);
    }
}

// The large value panels are for individual results. Structured records
// use the report's check table, including their original field names.
fn scalar_check(record: &Value) -> bool {
    ["expected", "actual"]
        .iter()
        .all(|&key| !matches!(record[key], Value::Array(_) | Value::Object(_)))
}

#[test]
fn structured_values_are_not_rendered_as_headline_numbers() {
    assert!(scalar_check(&json!({"expected":10, "actual":9})));
    assert!(!scalar_check(&json!({"expected":[1,2], "actual":[1,2]})));
    assert!(!scalar_check(&json!({"expected":1, "actual":{"amount":1}})));
}

// Keep field boundaries in the narrow monospaced cells, including commas
// inside quoted values. Do not change the underlying data used by references.
fn table_value(v: &Value) -> String {
    match v {
        Value::Array(_) | Value::Object(_) => {
            serde_json::to_string_pretty(v).unwrap_or_else(|_| value(v))
        }
        _ => value(v),
    }
}

#[test]
fn table_values_preserve_types_and_keep_amounts_on_separate_lines() {
    let amounts = json!(["¥50.00", "¥10.00", "¥40.00"]);
    let text = table_value(&amounts);
    assert_eq!(text.lines().count(), 5);
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), amounts);
    let fields = json!({"items":"a,b","amount":10,"paid":true});
    assert_eq!(
        serde_json::from_str::<Value>(&table_value(&fields)).unwrap(),
        fields
    );
    assert_eq!(table_value(&json!("¥10.00")), "¥10.00");
}

// Device actions and screenshot notices are observations too, but carry no
// comparison value. A recorded JSON null, in contrast, is a real value.
fn observation_values<'a>(
    step: &'a Step,
    fallback: &'a [Value],
) -> impl Iterator<Item = (&'a str, &'a Value)> {
    step.evidence
        .iter()
        .filter(|record| record.kind == "observe")
        .map(|record| &record.data)
        .chain(fallback)
        .filter_map(|data| Some((data["label"].as_str().unwrap_or("证据"), data.get("value")?)))
}

#[test]
fn comparison_distinguishes_action_metadata_from_recorded_values() {
    let mut step: Step = serde_json::from_value(json!({
        "stepId":"1","title":"操作","evidence":[
            {"kind":"observe","data":{"kind":"device","label":"点击","durationMs":56,"failed":false}},
            {"kind":"observe","data":{"kind":"screenshot","label":"截图未保存","reason":"sensitive"}},
            {"kind":"check","data":{"label":"核对","expected":null,"actual":null,"value":1}}
        ]
    })).unwrap();
    assert!(observation_values(&step, &[]).next().is_none());
    let observations = [
        json!({"kind":"device","label":"等待元素","durationMs":10}),
        json!({"label":"空值","value":null}),
        json!({"label":"数量","value":0}),
        json!({"label":"开关","value":false}),
        json!({"label":"文本","value":""}),
    ];
    let rows = |s: &Step, legacy: &[Value]| {
        observation_values(s, legacy)
            .map(|(label, v)| format!("{label}={}", value(v)))
            .collect::<Vec<_>>()
    };
    let expected = ["空值=null", "数量=0", "开关=false", "文本="];
    step.evidence.clear();
    assert_eq!(rows(&step, &observations), expected);
    step.evidence
        .extend(observations.into_iter().map(|data| Record {
            kind: "observe".into(),
            data,
        }));
    assert_eq!(rows(&step, &[]), expected);
}

struct StepClock(u64);

impl Render for StepClock {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        detail(format!("{}s", now_ms().saturating_sub(self.0) / 1000))
            .text_size(px(12.))
            .font_family(theme::mono(cx))
            .flex_none()
    }
}

fn progress(s: &Step, w: &mut Window, cx: &mut Context<Dashboard>) -> AnyElement {
    let prompt = s
        .title
        .strip_prefix("人工操作 · ")
        .map(str::to_owned)
        .unwrap_or_else(|| format!("正在执行 · {}", s.label()));
    h_flex()
        .id("tl-step-progress")
        .test_support()
        .gap(px(9.))
        .px(px(14.))
        .py(px(12.))
        .rounded(px(10.))
        .border_1()
        .border_color(color(theme::LINE_SOFT))
        .child(dot("running"))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .text_size(px(13.))
                .text_color(color(theme::TEXT_2))
                .child(prompt),
        )
        .when_some(s.at_ms, |row, at| {
            let clock = w.use_keyed_state(format!("tl-step-clock-{at}"), cx, |_, cx| {
                cx.spawn(async move |clock, cx| {
                    loop {
                        cx.background_executor().timer(Duration::from_secs(1)).await;
                        if clock.update(cx, |_, cx| cx.notify()).is_err() {
                            break;
                        }
                    }
                })
                .detach();
                StepClock(at)
            });
            row.child(clock)
        })
        .into_any_element()
}

fn checks(
    a: &Attempt,
    s: &Step,
    comparison: bool,
    narrow: bool,
    live: bool,
    window: &mut Window,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let mut body = v_flex().gap(px(12.));
    let mut records = step_checks(a, s);
    // The enclosing business step shows its children's checks in the same table from every entry point.
    let table_only =
        comparison || (!records.is_empty() && !s.evidence.iter().any(|r| r.kind == "check"));
    let fallback = if a.steps.iter().all(|s| s.evidence.is_empty()) {
        records.extend(a.checks.iter());
        a.observations.as_slice()
    } else {
        &[]
    };
    let mut observations = observation_values(s, fallback).peekable();
    if let Some(v) = records
        .iter()
        .find(|v| v["expected"] != v["actual"])
        .or(records.first())
    {
        let panels_visible = !table_only && scalar_check(v);
        if panels_visible {
            if let Some(rule) = v["rule"].as_str() {
                body = body.child(detail(format!(
                    "{rule}   {}",
                    v["label"].as_str().unwrap_or("")
                )));
            }
            if let Ok(change) =
                serde_json::from_value::<dashboard::RuleChange>(v["ruleChange"].clone())
            {
                body = body.child(h_flex().child(dashboard::change_badge(&change)));
            }
            let mut panels = h_flex().items_stretch().gap(px(10.));
            let mismatch = v["expected"] != v["actual"];
            for (key, other, label) in [
                ("expected", "actual", "期望 · 来自规则"),
                ("actual", "expected", "实际 · 测试结果"),
            ] {
                let bad = key == "actual" && mismatch;
                let tone = if bad { theme::RED } else { theme::GREEN };
                let mut text = value(&v[key]);
                let range = changed_part(&text, &value(&v[other]));
                if let Some(unit) = v["unit"].as_str().filter(|u| !u.is_empty()) {
                    text.push(' ');
                    text.push_str(unit);
                }
                let ink = gpui_kit::HighlightStyle {
                    color: Some(color(tone)),
                    background_color: Some(alpha(tone, if bad { 0.20 } else { 0.16 })),
                    ..Default::default()
                };
                let panel = v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(6.))
                    .px(px(14.))
                    .pt(px(12.))
                    .pb(px(14.))
                    .rounded(px(10.))
                    .border_1()
                    .border_color(color(theme::LINE_SOFT))
                    .bg(color(theme::FIELD))
                    .when(bad, |p| {
                        p.border_color(alpha(theme::RED, 0.35))
                            .bg(gpui_kit::linear_gradient(
                                180.,
                                gpui_kit::linear_color_stop(
                                    color(theme::FIELD).blend(alpha(theme::RED, 0.08)),
                                    0.,
                                ),
                                gpui_kit::linear_color_stop(color(theme::FIELD), 0.8),
                            ))
                    })
                    .child(
                        h_flex()
                            .gap(px(6.))
                            .text_size(px(11.5))
                            .text_color(color(if bad { theme::RED } else { theme::FAINT }))
                            .child(
                                Icon::new(if bad { Lucide::X } else { Lucide::Check })
                                    .size(px(12.)),
                            )
                            .child(label),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .font_family(theme::mono(cx))
                            .text_size(px(if narrow { 22. } else { 28. }))
                            .font_weight(FontWeight::MEDIUM)
                            .child(
                                gpui_kit::StyledText::new(text)
                                    .with_highlights(range.map(|span| (span, ink))),
                            ),
                    );
                panels = panels.child(panel);
            }
            body = body.child(panels);
        }
        let value_cell = |v: &Value| {
            detail(table_value(v))
                .font_family(theme::mono(cx))
                .min_w_0()
                .flex_1()
        };
        let show_expected = !table_only || !narrow;
        let mut table = frame()
            .rounded(px(10.))
            .border_color(color(theme::LINE_SOFT))
            .child(
                h_flex()
                    .bg(color(theme::FIELD))
                    .px(px(12.))
                    .py(px(6.))
                    .gap(px(10.))
                    .child(div().w(px(16.)))
                    .child(detail("核对项").flex_1().text_color(color(theme::FAINT)))
                    .when(show_expected, |row| row.child(detail("期望").flex_1()))
                    .child(detail("实际").flex_1()),
            );
        for v in records {
            let ok = v["expected"] == v["actual"];
            table = table.child(
                h_flex()
                    .gap(px(10.))
                    .px(px(12.))
                    .py(px(8.))
                    .border_t_1()
                    .border_color(color(theme::LINE_SOFT))
                    .child(
                        Icon::new(if ok { Lucide::Check } else { Lucide::X })
                            .size(px(14.))
                            .text_color(color(if ok { theme::GREEN } else { theme::RED })),
                    )
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .child(detail(v["label"].as_str().unwrap_or("核对项").to_owned()))
                            .when(!panels_visible, |col| {
                                col.when_some(v["rule"].as_str(), |col, rule| {
                                    col.child(
                                        detail(rule.to_owned())
                                            .text_size(px(11.))
                                            .text_color(color(theme::FAINT)),
                                    )
                                })
                            }),
                    )
                    .when(show_expected, |row| row.child(value_cell(&v["expected"])))
                    .child(
                        value_cell(&v["actual"]).when(!ok, |el| el.text_color(color(theme::RED))),
                    ),
            );
        }
        body = body.child(table);
    } else if observations.peek().is_none() && s.state(live) == StepState::Running {
        body = body.child(progress(s, window, cx));
    } else if observations.peek().is_none() && s.error.is_none() {
        body = body.child(notice(Lucide::CircleCheck, "这一步没有核对项"));
    }
    for (label, observed) in observations {
        body = body.child(
            v_flex()
                .gap(px(4.))
                .child(detail(label.to_owned()))
                .child(detail(value(observed))),
        );
    }
    body.into_any_element()
}
fn http_address(data: &Value) -> String {
    let protocol = match data["scheme"].as_str() {
        Some("https") => "HTTPS · ",
        Some("http") => "HTTP · ",
        _ => "",
    };
    format!(
        "{protocol}{}{}",
        data["host"].as_str().unwrap_or_default(),
        data["path"].as_str().unwrap_or_default()
    )
}

fn run_requests(report: &Report) -> Vec<&Value> {
    let mut all = report
        .cases
        .iter()
        .flat_map(|c| &c.attempts)
        .flat_map(|a| &a.steps)
        .flat_map(|s| &s.evidence)
        .filter(|r| r.kind == "http")
        .map(|r| &r.data)
        .collect::<Vec<_>>();
    all.extend(report.network["unmatched"].as_array().into_iter().flatten());
    all.sort_by_key(|r| r["at"].as_u64().unwrap_or_default());
    all
}
fn matches_request(data: &Value, q: &str, filter: &str) -> bool {
    let status = data["status"].as_u64().unwrap_or_default();
    let method = data["method"].as_str().unwrap_or_default();
    let selected = match filter {
        "" => true,
        "error" => status == 0 || status >= 400,
        _ => method == filter,
    };
    selected
        && (q.is_empty()
            || format!(
                "{method} {} {status} {}",
                http_address(data),
                data["traceId"].as_str().unwrap_or_default()
            )
            .to_lowercase()
            .contains(q))
}
fn http_records(
    report: &Report,
    step: &Step,
    page: &Page,
    narrow: bool,
    w: &mut Window,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    use gpui_kit::component::{
        button::Button,
        input::Input,
        menu::{DropdownMenu as _, PopupMenuItem},
    };
    let mut records = if page.http_all {
        run_requests(report)
    } else {
        step.evidence
            .iter()
            .filter(|r| r.kind == "http")
            .map(|r| &r.data)
            .collect()
    };
    let total = records.len();
    let mut choices = vec![
        ("".to_owned(), "全部请求".to_owned()),
        ("error".to_owned(), "仅异常".to_owned()),
    ];
    for data in &records {
        if let Some(m) = data["method"].as_str()
            && !choices.iter().any(|(k, _)| k == m)
        {
            choices.push((m.to_owned(), m.to_owned()));
        }
    }
    let filter = page.http_filter.clone();
    let selected = choices
        .iter()
        .find(|(k, _)| *k == filter)
        .map(|(_, label)| label.clone())
        .unwrap_or_else(|| filter.clone());
    let q = page
        .http_query
        .as_ref()
        .map(|q| q.read(cx).value().trim().to_lowercase())
        .unwrap_or_default();
    records.retain(|data| matches_request(data, &q, &filter));
    let scope = if page.http_all {
        "本次运行"
    } else {
        "当前步骤"
    };
    let owner = cx.weak_entity();
    let dropdown = Button::new("tl-http-filter")
        .accessibility_label(format!("筛选接口 {selected}"))
        .outline()
        .h(px(32.))
        .rounded(px(8.))
        .child(
            h_flex()
                .gap(px(8.))
                .text_size(px(12.5))
                .child(selected)
                .child(Icon::new(Lucide::ChevronDown).size(px(14.))),
        )
        .dropdown_menu(move |mut menu, _, _| {
            for (key, label) in &choices {
                let owner = owner.clone();
                let key = key.clone();
                menu = menu.item(
                    PopupMenuItem::new(label.clone())
                        .checked(key == filter)
                        .on_click(move |_, w, cx| {
                            let _ = owner.update(cx, |ws, cx| {
                                ws.test_report_select(Select::HttpFilter(key.clone()), w, cx)
                            });
                        }),
                );
            }
            menu.min_w(px(136.))
        });
    let mut panel = v_flex()
        .gap(px(12.))
        .child(
            h_flex()
                .flex_wrap()
                .justify_between()
                .child(trigger(
                    h_flex()
                        .id("tl-http-scope")
                        .aria_label(if page.http_all {
                            "返回当前步骤"
                        } else {
                            "查看本次运行"
                        })
                        .rounded(px(4.))
                        .text_size(px(12.5))
                        .text_color(color(theme::ACCENT_TEXT))
                        .child(if page.http_all {
                            "返回当前步骤"
                        } else {
                            "查看本次运行"
                        }),
                    Select::HttpScope,
                    cx,
                ))
                .child(detail(format!("{scope} · {} / {total} 条", records.len()))),
        )
        .child(
            h_flex()
                .flex_wrap()
                .gap(px(8.))
                .when_some(page.http_query.as_ref(), |row, query| {
                    row.child(
                        div().flex_1().min_w(px(150.)).child(
                            Styled::h(Input::new(query), px(32.))
                                .w_full()
                                .text_size(px(12.5))
                                .rounded(px(8.))
                                .aria_label("搜索接口")
                                .prefix(Icon::new(Lucide::Search).size(px(14.))),
                        ),
                    )
                })
                .child(dropdown),
        );
    let device = report.network.is_object() || records.iter().any(|r| r["source"] == "device");
    if records.is_empty() {
        panel = panel
            .child(notice(
                Lucide::Search,
                if total == 0 {
                    "此步骤未发现请求"
                } else {
                    "没有匹配的请求"
                },
            ))
            .when(total > 0, |p| {
                p.child(trigger(
                    h_flex()
                        .id("tl-http-reset")
                        .aria_label("清除筛选")
                        .text_color(color(theme::ACCENT_TEXT))
                        .child("清除筛选"),
                    Select::HttpReset,
                    cx,
                ))
            });
    }
    let mut rows = frame()
        .rounded(px(10.))
        .border_color(color(theme::LINE_SOFT));
    let mono = theme::mono(cx);
    for (i, data) in records.iter().enumerate() {
        let open = page.http_open == Some(i);
        let id = format!("tl-http-{}-{i}", step.step_id);
        let trace = data["traceId"].as_str().unwrap_or("");
        let method = data["method"].as_str().unwrap_or("");
        let method_color = match method {
            "POST" => theme::GREEN,
            "PUT" => theme::ACCENT_TEXT,
            "DELETE" => theme::RED,
            _ => theme::BLUE,
        };
        let duration = data["durationMs"]
            .as_u64()
            .map(|ms| format!("{ms} ms"))
            .unwrap_or_default();
        let status = data["status"].as_u64().unwrap_or_default();
        let code = if status == 0 {
            "—".to_string()
        } else {
            status.to_string()
        };
        let turn = w.use_keyed_state(format!("{id}-turn"), cx, |_, _| {
            Cell::new((open, None::<Instant>))
        });
        let (previous, since) = turn.read(cx).get();
        let since = if open != previous {
            let now = Instant::now();
            turn.read(cx).set((open, Some(now)));
            Some(now)
        } else {
            since
        };
        let angle = if !cx.reduce_motion()
            && let Some(at) = since
            && at.elapsed() < Duration::from_millis(200)
        {
            w.request_animation_frame();
            let t = theme::ease(
                (at.elapsed().as_secs_f32() / 0.2).min(1.),
                [0.2, 0.8, 0.2, 1.],
            );
            if open { t } else { 1. - t }
        } else if open {
            1.
        } else {
            0.
        };
        let row = h_flex()
            .id(id.clone())
            .aria_expanded(open)
            .aria_label(format!("{method} {} {code}", http_address(data)))
            .when(i > 0, |row| {
                row.border_t_1().border_color(color(theme::LINE_SOFT))
            })
            .when(open, |row| row.bg(color(theme::HOVER)))
            .px(px(12.))
            .py(px(8.))
            .gap(px(10.))
            .font_family(mono.clone())
            .child(
                detail(method.to_owned())
                    .text_color(color(method_color))
                    .font_weight(FontWeight::MEDIUM)
                    .w(px(if narrow { 40. } else { 44. }))
                    .flex_none(),
            )
            .child(
                detail(http_address(data))
                    .text_color(color(theme::TEXT_2))
                    .flex_1()
                    .truncate(),
            )
            .child(
                detail(code.clone())
                    .w(px(if narrow { 36. } else { 40. }))
                    .flex_none()
                    .text_color(color(if status >= 400 {
                        theme::RED
                    } else if status == 0 {
                        theme::FAINT
                    } else {
                        theme::GREEN
                    })),
            )
            .when(!narrow, |row| {
                row.child(
                    detail(duration.clone())
                        .text_color(color(theme::FAINT))
                        .text_right()
                        .w(px(56.))
                        .flex_none()
                        .truncate(),
                )
                .child(
                    detail(trace.to_owned())
                        .text_color(color(theme::FAINT))
                        .text_right()
                        .w(px(84.))
                        .flex_none()
                        .truncate(),
                )
            })
            .child(chevron(angle));
        rows = rows.child(trigger(row, Select::Http(i), cx));
        if !open {
            continue;
        }
        let mut bodies = div()
            .flex()
            .w_full()
            .gap(px(1.))
            .bg(color(theme::LINE_SOFT))
            .border_t_1()
            .border_color(color(theme::LINE_SOFT))
            .when(narrow, |el| el.flex_col());
        for (title, key, meta) in [
            ("请求参数".to_owned(), "request", String::new()),
            (format!("响应内容 · {code}"), "response", duration),
        ] {
            let json = serde_json::to_string_pretty(&data[key]).unwrap_or_default();
            let heading = h_flex()
                .justify_between()
                .gap(px(6.))
                .child(
                    detail(title)
                        .flex_none()
                        .text_size(px(11.))
                        .text_color(color(theme::FAINT)),
                )
                .child(
                    detail(meta)
                        .flex_1()
                        .text_right()
                        .text_size(px(11.))
                        .text_color(color(theme::FAINT))
                        .truncate(),
                );
            bodies = bodies.child(
                v_flex()
                    .min_w_0()
                    .when(!narrow, |col| col.flex_1())
                    .bg(color(theme::FIELD))
                    .px(px(12.))
                    .pt(px(9.))
                    .pb(px(10.))
                    .gap(px(5.))
                    .child(heading)
                    .child(
                        div()
                            .id(format!("{id}-{key}"))
                            .test_support()
                            .overflow_x_scroll()
                            .child(
                                detail(json)
                                    .whitespace_nowrap()
                                    .text_size(px(11.5))
                                    .line_height(px(19.))
                                    .font_family(mono.clone())
                                    .text_color(color(theme::TEXT_2)),
                            ),
                    ),
            );
        }
        let url = match data["scheme"].as_str() {
            Some(scheme @ ("https" | "http")) => format!(
                "{scheme}://{}{}",
                data["host"].as_str().unwrap_or_default(),
                data["path"].as_str().unwrap_or_default()
            ),
            _ => http_address(data),
        };
        let headers = |key: &str, with_trace: bool| {
            let mut values = vec![];
            if let Some(media) = data[key].as_str() {
                values.push(format!("Content-Type　{media}"));
            }
            if with_trace && !trace.is_empty() {
                values.push(format!("X-Trace-Id　{trace}"));
            }
            if values.is_empty() {
                "无可展示字段".to_owned()
            } else {
                values.join("\n")
            }
        };
        let mut info = v_flex()
            .border_t_1()
            .border_color(color(theme::LINE))
            .py(px(10.))
            .px(px(12.))
            .line_height(px(21.));
        for (label, text) in [
            ("请求地址", url),
            ("请求头", headers("requestType", false)),
            ("响应头", headers("responseType", true)),
        ] {
            info = info.child(
                h_flex()
                    .items_start()
                    .child(detail(label).w(px(74.)).flex_none())
                    .child(
                        detail(text)
                            .font_family(mono.clone())
                            .flex_1()
                            .text_color(color(theme::TEXT_2)),
                    ),
            );
        }
        let bodies = v_flex().child(info).child(bodies);
        rows = if cx.reduce_motion() {
            rows.child(bodies)
        } else {
            rows.child(
                bodies.with_animation(
                    format!("{id}-body"),
                    Animation::new(Duration::from_millis(180))
                        .with_easing(|t| theme::ease(t, [0., 0., 0.58, 1.])),
                    |el, t| el.opacity(t),
                ),
            )
        };
    }
    panel
        .when(!records.is_empty(), |p| p.child(rows))
        .when(device, |p| {
            p.child(
                h_flex()
                    .gap(px(8.))
                    .child(
                        Icon::new(Lucide::Shield)
                            .size(px(15.))
                            .text_color(color(theme::MUTED)),
                    )
                    .child(detail(if report.network["truncated"] == true {
                        "设备代理 · 仅展示脱敏字段 · 已达 500 条上限"
                    } else {
                        "设备代理 · 按时间关联 · 仅展示脱敏字段"
                    })),
            )
        })
        .into_any_element()
}

const TREE_WIDTH: f32 = 350.;
const SPLIT_GAP: f32 = 16.;
const PANEL_PADDING: f32 = 18.;
pub(super) const SINGLE_COLUMN: f32 = 760.;

fn stack_screenshot(width: f32) -> bool {
    // The wide layout still has to fit the preview, its gap, and a readable
    // value next to the fixed 72 px metadata label in the evidence column.
    let available = width - TREE_WIDTH - SPLIT_GAP - 2. * (PANEL_PADDING + 1.);
    let preview = 220. + 2. * (22. + 1.);
    let metadata = 72. + 10. + 150.;
    available < preview + 20. + metadata
}

#[test]
fn screenshot_metadata_fits_the_evidence_column() {
    assert!(stack_screenshot(754.));
    assert!(stack_screenshot(SINGLE_COLUMN + 1.));
    assert!(stack_screenshot(921.));
    assert!(!stack_screenshot(922.));
    assert!(!stack_screenshot(1100.));
}

// Only walk backwards so a malformed parent link cannot form a cycle.
fn ancestors<'a>(a: &'a Attempt, s: &'a Step) -> impl Iterator<Item = &'a Step> {
    let mut prior = a.steps.as_slice();
    let mut parent = s.parent_id.as_deref();
    std::iter::from_fn(move || {
        let key = parent?;
        let index = prior.iter().position(|p| p.step_id == key)?;
        let current = &prior[index];
        prior = &prior[..index];
        parent = current.parent_id.as_deref();
        Some(current)
    })
}
fn step_log(s: &Step) -> AnyElement {
    let title = match step_state(s) {
        "passed" => "步骤通过",
        "failed" => "步骤失败",
        "skipped" => "跳过",
        _ => "运行中",
    };
    let time = s
        .duration_ms
        .map(|n| format!(" · {}", elapsed(n as i64)))
        .unwrap_or_default();
    let mut rows = v_flex()
        .gap(px(7.))
        .child(detail(format!("{title}{time}")))
        .child(detail(s.label().to_owned()));
    for item in s
        .evidence
        .iter()
        .filter(|e| e.kind == "observe" && e.data["kind"] == "device")
    {
        let d = &item.data;
        rows = rows.child(detail(format!(
            "{} · {}{}",
            d["label"].as_str().unwrap_or("设备操作"),
            elapsed(d["durationMs"].as_i64().unwrap_or(0)),
            if d["failed"] == true {
                " · 未完成"
            } else {
                ""
            }
        )));
    }
    if let Some(error) = s.error.as_deref() {
        rows = rows.child(detail(plain_error(error)).text_color(color(theme::RED)));
    }
    frame().p(px(14.)).child(rows).into_any_element()
}
fn panel(
    page: &Page,
    data: &Steps,
    width: f32,
    window: &mut Window,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let narrow = width <= SINGLE_COLUMN;
    let Some((c, a, s)) = data.selected(page) else {
        if let Some(report) = page.report.as_deref().filter(|r| {
            !data.definition && matches!(r.run.state.as_str(), "running" | "queued" | "building")
        }) {
            return notice(
                Lucide::Clock,
                report.phase_title.as_deref().unwrap_or("正在准备运行…"),
            );
        }
        return notice(Lucide::List, "尚无步骤记录");
    };
    let mut head = v_flex()
        .id("tl-evidence-start")
        .anchor_scroll(page.evidence_anchor.clone())
        .px(px(18.))
        .pt(px(16.))
        .gap(px(7.));
    if narrow {
        head = head.child(h_flex().child(button(
            "tl-steps-back",
            "全部步骤",
            Lucide::ChevronLeft,
            false,
            true,
            Select::Steps,
            cx,
        )));
    }
    head = head
        .child(
            h_flex()
                .flex_wrap()
                .gap(px(8.))
                .child(data.dot(s))
                .child(detail(format!(
                    "{} · {}",
                    platform_label(data.platforms, &c.project),
                    c.title
                )))
                .when_some(s.duration_ms, |e, ms| {
                    e.child(detail(format!("· {}", elapsed(ms as i64))))
                })
                .child(div().flex_1())
                .when(!c.file.is_empty(), |row| {
                    let name = Path::new(&c.file)
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy();
                    row.child(trigger(
                        h_flex()
                            .id("tl-source")
                            .gap(px(5.))
                            .rounded(px(5.))
                            .child(Icon::new(Lucide::Braces).size(px(13.)))
                            .child(
                                detail(if data.definition {
                                    name.into_owned()
                                } else {
                                    format!("{name}:{}", c.line)
                                })
                                .font_family(theme::mono(cx))
                                .text_size(px(11.5)),
                            ),
                        Select::OpenSource,
                        cx,
                    ))
                }),
        )
        .child(
            div()
                .id("tl-step-heading")
                .when_some(page.evidence_heading.as_ref(), |h, focus| {
                    h.track_focus(focus)
                })
                .text_size(px(16.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(s.label().to_owned()),
        );
    let mismatch = s
        .evidence
        .iter()
        .filter(|record| record.kind == "check" && record.data["actual"] != record.data["expected"])
        .count();
    let http_step = std::iter::once(s)
        .chain(ancestors(a, s))
        .find(|step| step.evidence.iter().any(|r| r.kind == "http"))
        .unwrap_or(s);
    let requests = http_step
        .evidence
        .iter()
        .filter(|record| record.kind == "http")
        .count();
    if step_state(s) == "failed" {
        let reason = if mismatch > 0 {
            let label = s
                .evidence
                .iter()
                .find(|r| r.kind == "check" && r.data["actual"] != r.data["expected"])
                .and_then(|r| r.data["label"].as_str())
                .unwrap_or("核对项");
            let skipped = a
                .steps
                .iter()
                .skip_while(|candidate| candidate.step_id != s.step_id)
                .filter(|step| step.skipped)
                .count();
            let mut why = format!("{label}和规则不一致");
            if skipped > 0 {
                why.push_str(&format!("，后面 {skipped} 步没有执行"));
            }
            if a.steps
                .iter()
                .skip_while(|candidate| candidate.step_id != s.step_id)
                .any(|step| {
                    matches!(step.title.as_str(), "清理数据" | "清理测试数据")
                        && step_state(step) == "passed"
                })
            {
                why.push_str("，清理照常完成");
            }
            why.push('。');
            why
        } else {
            s.error
                .as_deref()
                .map(plain_error)
                .unwrap_or_default()
                .lines()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("")
                .chars()
                .take(240)
                .collect()
        };
        if !reason.is_empty() {
            head = head.child(detail(reason).text_size(px(12.5)));
        }
    }
    if c.attempts.len() > 1 {
        head = head.child(
            h_flex()
                .flex_wrap()
                .children((0..c.attempts.len()).map(|i| {
                    pill(
                        format!("tl-attempt-{i}"),
                        format!("第 {} 次", i + 1),
                        page.attempt == i,
                        Select::Attempt(i),
                        cx,
                    )
                })),
        );
    }
    let mut tabs = h_flex()
        .px(px(18.))
        .mt(px(12.))
        .gap(px(4.))
        .border_b_1()
        .border_color(color(theme::LINE_SOFT));
    let labels: &[&str] = if data.definition {
        &["操作", "预期结果"]
    } else {
        &["对比", "截图", "接口", "日志"]
    };
    let count = labels.len();
    for (i, &label) in labels.iter().enumerate() {
        let selected = i == page.evidence_tab;
        tabs = tabs.child(
            h_flex()
                .id(format!("tl-ev-{i}"))
                .test_support()
                .role(Role::Tab)
                .track_focus(&page.evidence_focus[i])
                .tab_index(if selected { 0 } else { -1 })
                .aria_selected(selected)
                .h(px(34.))
                .px(px(8.))
                .text_size(px(12.5))
                .cursor_pointer()
                .hover(|el| el.bg(color(theme::HOVER)))
                .focus_visible(|el| el.border_1().border_color(color(theme::ACCENT_TEXT)))
                .when(selected, |el| {
                    el.border_b_2().border_color(color(theme::ACCENT))
                })
                .child(label)
                .when(i == 0 && mismatch > 0, |el| {
                    el.child(
                        detail(format!("{mismatch} 项不符"))
                            .ml(px(5.))
                            .text_color(color(theme::FAINT))
                            .text_size(px(11.5)),
                    )
                })
                .when(i == 2 && requests > 0, |el| {
                    el.child(
                        detail(requests.to_string())
                            .ml(px(5.))
                            .text_color(color(theme::FAINT))
                            .text_size(px(11.5)),
                    )
                })
                .on_click(cx.listener(move |ws, _, w, cx| {
                    ws.test_report_select(Select::Evidence(i), w, cx)
                }))
                .on_key_down(cx.listener(move |ws, e: &gpui_kit::KeyDownEvent, w, cx| {
                    let next = match e.keystroke.key.as_str() {
                        "left" => (i + count - 1) % count,
                        "right" => (i + 1) % count,
                        "home" => 0,
                        "end" => count - 1,
                        _ => return,
                    };
                    cx.stop_propagation();
                    ws.test_report_select(Select::Evidence(next), w, cx)
                })),
        );
    }
    let content = if let Some(report) = page.report.as_deref().filter(|_| !data.definition) {
        match page.evidence_tab {
            0 => checks(
                a,
                s,
                page.comparison_parent.is_some(),
                narrow,
                report.run.state == "running"
                    && c.result.is_none()
                    && page.attempt + 1 == c.attempts.len(),
                window,
                cx,
            ),
            1 => {
                let inherited = !s.artifacts.iter().any(|im| im.is_image())
                    && !artifacts::step_images(a, s).is_empty();
                v_flex()
                    .gap(px(10.))
                    .when(inherited, |el| el.child(detail("所属步骤截图")))
                    .child(artifacts::view(page, stack_screenshot(width), window, cx))
                    .into_any_element()
            }
            2 if requests > 0
                || report.network["total"].as_u64().unwrap_or_default() > 0
                || !run_requests(report).is_empty() =>
            {
                http_records(report, http_step, page, narrow, window, cx)
            }
            2 => {
                let calls = a
                    .steps
                    .iter()
                    .filter(|call| {
                        call.parent_id.as_deref() == Some(s.step_id.as_str())
                            && call.semantic.as_deref().map_or_else(
                                || {
                                    call.category.as_deref() == Some("pw:api")
                                        && matches!(
                                            call.title.as_str(),
                                            "GET"
                                                | "POST"
                                                | "PUT"
                                                | "PATCH"
                                                | "DELETE"
                                                | "HEAD"
                                                | "OPTIONS"
                                        )
                                },
                                |kind| kind == "http",
                            )
                    })
                    .collect::<Vec<_>>();
                if calls.is_empty() {
                    notice(
                        Lucide::Server,
                        match report.network["state"]
                            .as_str()
                            .filter(|_| report.network["platform"] == c.project)
                        {
                            Some("waiting") => "代理待连接，尚未确认设备流量",
                            Some("disconnected") => "代理已断开，记录可能不完整",
                            Some("tls_error") => "HTTPS 无法解析，请检查测试证书",
                            Some(_) => "此步骤未发现请求",
                            None => "未开启网络采集",
                        },
                    )
                } else {
                    frame()
                        .children(calls.into_iter().map(|call| {
                            h_flex()
                                .justify_between()
                                .p(px(10.))
                                .child(detail(call.title.clone()))
                                .child(detail(
                                    call.duration_ms
                                        .map(|ms| elapsed(ms as i64))
                                        .unwrap_or_default(),
                                ))
                        }))
                        .into_any_element()
                }
            }
            _ if s.artifacts.iter().any(|a| a.content_type == "text/plain") => v_flex()
                .gap(px(10.))
                .child(step_log(s))
                .child(artifacts::view(page, stack_screenshot(width), window, cx))
                .into_any_element(),
            _ => step_log(s),
        }
    } else if page.evidence_tab == 0 {
        notice(Lucide::FileText, &definition::action(s))
    } else {
        notice(
            Lucide::Target,
            definition::expected(s).unwrap_or("这一步没有核对项"),
        )
    };
    let content = v_flex().px(px(PANEL_PADDING)).py(px(16.)).child(content);
    let content = if cx.reduce_motion() {
        content.into_any_element()
    } else {
        content
            .with_animation(
                format!("tl-panel-{}-{}-{}", c.id, s.step_id, page.evidence_tab),
                Animation::new(Duration::from_millis(200))
                    .with_easing(|t| theme::ease(t, [0.2, 0.8, 0.2, 1.])),
                |el, t| el.relative().top(px(4. * (1. - t))).opacity(t),
            )
            .into_any_element()
    };
    frame()
        .bg(color(theme::LANE))
        .child(head)
        .child(tabs)
        .child(content)
        .child(
            h_flex()
                .flex_wrap()
                .px(px(18.))
                .py(px(12.))
                .gap(px(10.))
                .border_t_1()
                .border_color(color(theme::LINE_SOFT))
                .child(button(
                    "tl-ask",
                    "问 Agent 这一步",
                    Lucide::MessageSquare,
                    true,
                    true,
                    Select::Ask,
                    cx,
                ))
                .child(
                    detail(format!(
                        "附上这一步的引用，放进{}的输入框，你确认后再发送",
                        page.report
                            .as_ref()
                            .and_then(|r| r.source_title.as_ref())
                            .map_or_else(|| "新对话".into(), |title| format!("对话「{title}」"))
                    ))
                    .text_color(color(theme::FAINT))
                    .text_size(px(11.5)),
                ),
        )
        .into_any_element()
}
pub(super) fn open_diagnoses(open: &mut OpenPage, w: &mut Window, cx: &mut Context<Dashboard>) {
    use gpui_kit::component::dialog::DialogEntrance;
    let Some(page) = open.reports.as_mut() else {
        return;
    };
    let Some(report) = page.report.as_ref().filter(|r| !r.diagnoses.is_empty()) else {
        return;
    };
    let run = report.run.run_id.clone();
    let slot = open.slot.clone();
    let focus = cx.focus_handle();
    page.diagnosis_panel = Some(focus.clone());
    page.pending_diagnosis = None;
    let panel = focus.clone();
    let owner = cx.weak_entity();
    w.open_dialog(cx, move |dialog, w, cx| {
        let cards = owner
            .update(cx, |ws, cx| {
                let open = ws
                    .plugin_surface
                    .open
                    .as_ref()
                    .filter(|o| Arc::ptr_eq(&o.slot, &slot))?;
                let state = open.reports.as_ref()?;
                let report = state.report.as_ref().filter(|r| r.run.run_id == run)?;
                let mut cards = v_flex()
                    .id("tl-diagnosis-list")
                    .max_h(w.viewport_size().height * 0.65)
                    .overflow_y_scroll()
                    .gap(px(12.))
                    .px(px(18.))
                    .pb(px(18.));
                for d in report.diagnoses.iter().rev() {
                    cards = cards.child(diagnosis(
                        d,
                        state,
                        open.target.source.delete_diagnosis.is_some(),
                        w,
                        cx,
                    ));
                }
                Some(cards)
            })
            .ok()
            .flatten();
        dialog
            .centered()
            .width(px(620.).min(w.viewport_size().width - px(32.)))
            .entrance(DialogEntrance::Fade)
            .rounded(px(16.))
            .p_0()
            .bg(color(theme::DIALOG))
            .on_ok(|_, _, _| false)
            .child(
                v_flex()
                    .id("tl-diagnosis-panel")
                    .test_support()
                    .track_focus(&panel)
                    .on_key_down(dismiss_panel)
                    .gap(px(12.))
                    .child(
                        h_flex()
                            .px(px(18.))
                            .pt(px(18.))
                            .gap(px(8.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(Icon::new(Lucide::Bot).size(px(16.)))
                            .child("Agent 诊断"),
                    )
                    .children(cards),
            )
    });
    w.focus(&focus, cx);
}

pub(super) fn delete_diagnosis(
    open: &mut OpenPage,
    id: String,
    w: &mut Window,
    cx: &mut Context<Dashboard>,
) {
    let Some(page) = open.reports.as_mut() else {
        return;
    };
    let Some(report) = page.report.as_ref() else {
        return;
    };
    if page.deleting_diagnosis
        || page.pending_diagnosis.as_ref() != Some(&id)
        || !report.diagnoses.iter().any(|d| d.id == id)
    {
        return;
    }
    let Some(method) = open.target.source.delete_diagnosis.clone() else {
        return;
    };
    let run = report.run.run_id.clone();
    let slot = open.slot.clone();
    let target = open.target.clone();
    let args = json!({"runId":run,"id":id});
    page.deleting_diagnosis = true;
    if let Some(focus) = &page.diagnosis_panel {
        w.focus(focus, cx);
    }
    cx.spawn_in(w, async move |ws, cx| {
        let result = cx
            .background_spawn(async move { target.call(&method, args) })
            .await;
        let _ = ws.update_in(cx, |ws, w, cx| {
            let Some(page) = ws
                .plugin_surface
                .open
                .as_mut()
                .filter(|o| Arc::ptr_eq(&slot, &o.slot))
                .and_then(|o| o.reports.as_mut())
            else {
                return;
            };
            page.deleting_diagnosis = false;
            let Some(report) = page.report.as_ref().filter(|r| r.run.run_id == run) else {
                return;
            };
            page.pending_diagnosis = None;
            if let Err(e) = result {
                w.push_notification(e, cx);
            } else if report.diagnoses.iter().all(|d| d.id == id)
                && page
                    .diagnosis_panel
                    .as_ref()
                    .is_some_and(|p| p.contains_focused(w, cx))
            {
                w.close_dialog(cx);
            }
            if page.requested.as_ref() == Some(&run) {
                ws.load_test_reports(Some(run), w, cx);
            }
            cx.notify();
        });
    })
    .detach();
}

fn diagnosis(
    d: &Diagnosis,
    page: &Page,
    can_delete: bool,
    window: &Window,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let confirming = page.pending_diagnosis.as_ref() == Some(&d.id);
    let mut header = h_flex()
        .flex_wrap()
        .gap(px(8.))
        .text_size(px(12.5))
        .font_weight(FontWeight::MEDIUM)
        .child(format!(
            "{}{} 保存",
            d.agent
                .as_ref()
                .map(|s| format!("{s} · "))
                .unwrap_or_default(),
            d.at.with_timezone(&chrono::Local).format("%H:%M")
        ));
    if let (Some(id), Some(_)) = (d.source_conversation, &d.source_title) {
        header = header.child(trigger(
            h_flex()
                .id(format!("tl-diagnosis-{}", d.id))
                .child(detail("在对话里看").underline()),
            Select::DiagnosisChat(id),
            cx,
        ));
    }
    let mut lines = d.verified.clone();
    lines.extend(d.inferred.iter().map(|line| format!("推测：{line}")));
    lines.extend(d.missing.iter().map(|line| format!("缺少证据：{line}")));
    let content = lines.join(" ");
    let mut text = String::new();
    let mut runs = Vec::new();
    let mut rest = content.as_str();
    let style = window.text_style();
    let mut add = |s: &str, code: bool| {
        if s.is_empty() {
            return;
        }
        let mut font = style.font();
        if code {
            font.family = theme::mono(cx);
        }
        text.push_str(s);
        runs.push(gpui_kit::TextRun {
            len: s.len(),
            font,
            color: color(theme::TEXT_2),
            background_color: None,
            underline: None,
            strikethrough: None,
        });
    };
    while let Some((before, after)) = rest.split_once('`') {
        let Some((code, tail)) = after.split_once('`') else {
            break;
        };
        add(before, false);
        add(code, true);
        rest = tail;
    }
    add(rest, false);
    let card = h_flex()
        .items_start()
        .gap(px(12.))
        .px(px(16.))
        .py(px(12.))
        .rounded(px(12.))
        .border_1()
        .border_color(gpui_kit::rgba(0x8fa3bf40))
        .bg(gpui_kit::rgba(0x8fa3bf0f))
        .flex_none()
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(3.))
                .child(header)
                .child(
                    div()
                        .text_size(px(13.))
                        .line_height(px(20.8))
                        .child(gpui_kit::StyledText::new(text).with_runs(runs)),
                )
                .when(confirming, |col| {
                    col.child(
                        h_flex()
                            .flex_wrap()
                            .mt(px(7.))
                            .gap(px(8.))
                            .child(
                                detail("删除这条诊断？原对话和报告会保留。")
                                    .flex_1()
                                    .min_w(px(150.)),
                            )
                            .when(!page.deleting_diagnosis, |row| {
                                row.child(trigger(
                                    h_flex()
                                        .id("tl-diag-cancel")
                                        .aria_label("取消")
                                        .px(px(10.))
                                        .h(px(26.))
                                        .rounded(px(7.))
                                        .border_1()
                                        .border_color(color(theme::LINE))
                                        .text_size(px(12.))
                                        .child("取消"),
                                    Select::DiagnosisConfirm(None),
                                    cx,
                                ))
                                .child(trigger(
                                    h_flex()
                                        .id("tl-diag-delete")
                                        .aria_label("删除")
                                        .px(px(10.))
                                        .h(px(26.))
                                        .rounded(px(7.))
                                        .border_1()
                                        .border_color(alpha(theme::RED, 0.4))
                                        .bg(alpha(theme::RED, 0.14))
                                        .text_color(color(theme::RED))
                                        .text_size(px(12.))
                                        .child("删除"),
                                    Select::DiagnosisDelete(d.id.clone()),
                                    cx,
                                ))
                            })
                            .when(page.deleting_diagnosis, |row| row.child(detail("删除中…"))),
                    )
                }),
        )
        .when(can_delete && !confirming, |card| {
            card.child(trigger(
                h_flex()
                    .id(format!("tl-diag-ask-{}", d.id))
                    .aria_label(format!(
                        "删除 {} 的诊断",
                        d.at.with_timezone(&chrono::Local).format("%H:%M")
                    ))
                    .size(px(28.))
                    .justify_center()
                    .rounded(px(7.))
                    .text_color(color(theme::MUTED))
                    .child(Icon::new(Lucide::Trash).size(px(14.))),
                Select::DiagnosisConfirm(Some(d.id.clone())),
                cx,
            ))
        });
    if cx.reduce_motion() {
        card.into_any_element()
    } else {
        card.with_animation(
            format!("tl-diagnosis-fade-{}", d.id),
            Animation::new(Duration::from_millis(250)),
            |card, t| card.opacity(theme::ease(t, [0., 0., 0.58, 1.])),
        )
        .into_any_element()
    }
}

pub(super) fn split(
    page: &Page,
    width: f32,
    window: &mut Window,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let data = if let Some(saved) = &page.definition {
        if page.step.is_none() {
            return notice(Lucide::List, "这条用例没有提供步骤明细");
        }
        Steps {
            key: &saved.key,
            cases: &saved.cases,
            platforms: &saved.platforms,
            environment: "",
            definition: true,
        }
    } else if let Some(report) = page
        .report
        .as_deref()
        .filter(|r| !r.cases.is_empty() || !r.step_plans_by_project.is_empty())
    {
        Steps {
            key: &report.run.run_id,
            cases: &report.cases,
            platforms: &report.platforms,
            environment: &report.run.environment,
            definition: false,
        }
    } else {
        return notice(Lucide::List, "这次运行尚无用例结果");
    };
    if width <= SINGLE_COLUMN {
        return if page.picked {
            panel(page, &data, width, window, cx)
        } else {
            tree(page, &data, true, window, cx)
        };
    }
    h_flex()
        .items_start()
        .gap(px(SPLIT_GAP))
        .child(
            div()
                .w(px(TREE_WIDTH))
                .flex_none()
                .child(tree(page, &data, false, window, cx)),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .child(panel(page, &data, width, window, cx)),
        )
        .into_any_element()
}

#[test]
fn protocol_comes_only_from_recorded_evidence() {
    assert_eq!(
        http_address(&json!({"scheme":"https","host":"demo.test","path":"/api"})),
        "HTTPS · demo.test/api"
    );
    assert_eq!(
        http_address(&json!({"scheme":"http","path":"/api"})),
        "HTTP · /api"
    );
    assert_eq!(
        http_address(&json!({"host":"demo.test","path":"/api"})),
        "demo.test/api"
    );
}

#[test]
fn request_filters_use_visible_metadata_only() {
    let row = json!({"scheme":"https","method":"POST","host":"api.demo.test","path":"/orders","traceId":"abcdef","status":503,"response":{"count":1122}});
    assert!(matches_request(&row, "/orders", "error"));
    assert!(matches_request(&row, "abcdef", "POST"));
    assert!(matches_request(&row, "503", ""));
    assert!(!matches_request(&row, "1122", ""));
    assert!(!matches_request(&row, "", "GET"));
    assert!(!matches_request(&json!({"status":200}), "", "error"));
    assert!(matches_request(&json!({"status":0}), "", "error"));
}
