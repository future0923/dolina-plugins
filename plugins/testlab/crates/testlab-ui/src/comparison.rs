use super::dashboard::{elapsed, platform_label};
use super::*;

use std::collections::{BTreeMap, BTreeSet};

impl Dashboard {
    pub(super) fn choose_baseline(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self
            .plugin_surface
            .open
            .as_ref()
            .and_then(|o| o.reports.as_ref())
        else {
            return;
        };
        let Some(report) = &page.report else {
            return;
        };
        let mut lines = vec![Line::Caption("和哪次比".into())];
        for run in page
            .overview
            .runs
            .iter()
            .filter(|r| r.run_id != report.run.run_id && r.ended_at.is_some())
        {
            let id = run.run_id.clone();
            lines.push(Line::Item(
                MenuItem::new(
                    format!("{} {}", short(&id), run.title),
                    if page.comparing.as_ref() == Some(&id) {
                        Lucide::Check
                    } else {
                        Lucide::List
                    },
                    move |ws, w, cx| ws.load_baseline(id.clone(), w, cx),
                )
                .note(Some(dashboard::when(run))),
            ));
        }
        self.host.menu.open(
            lines,
            "更换基准运行",
            None,
            MenuPlace::Dropdown(page.baseline_anchor.bounds()),
            w,
            cx,
        );
    }
    pub(super) fn load_baseline(&mut self, id: String, w: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.plugin_surface.open.as_mut() else {
            return;
        };
        let target = &open.target;
        let Some(page) = open.reports.as_mut() else {
            return;
        };
        let Some(report) = &page.report else {
            return;
        };
        let current = report.run.run_id.clone();
        let slot = open.slot.clone();
        let target = target.clone();
        page.comparing = Some(id.clone());
        page.baseline = None;
        page.unchanged_expanded = false;
        page.comparison_error = None;
        cx.notify();
        cx.spawn_in(w, async move |ws, cx| {
            let requested = id.clone();
            let result = cx
                .background_spawn(async move { target.read(Some(&requested)) })
                .await;
            let _ = ws.update_in(cx, |ws, _, cx| {
                let Some(p) = ws
                    .plugin_surface
                    .open
                    .as_mut()
                    .filter(|o| Arc::ptr_eq(&slot, &o.slot))
                    .and_then(|o| o.reports.as_mut())
                else {
                    return;
                };
                if p.comparing.as_ref() != Some(&id) || p.requested.as_ref() != Some(&current) {
                    return;
                }
                match result {
                    Ok(Loaded::Report(r)) => p.baseline = Some(Arc::from(r)),
                    Err(e) => p.comparison_error = Some(e),
                    _ => return,
                }
                cx.notify();
            });
        })
        .detach();
    }
}
fn short(id: &str) -> String {
    id.chars().take(12).collect()
}
fn duration(c: &Case) -> Option<u64> {
    c.attempts.last()?.duration_ms
}
fn desc(c: Option<&Case>) -> String {
    c.map_or_else(
        || "—".into(),
        |c| status(c.result.as_deref().unwrap_or("running")).0.into(),
    )
}
// A Playwright case ID includes its project. For runs confined to opposite
// mobile platforms, use a shared source case only when it is unique on both sides.
fn compare_cases<'a>(
    platforms: &dashboard::Platforms,
    old: &'a [Case],
    new: &'a [Case],
) -> Vec<[Option<&'a Case>; 2]> {
    fn single_project(cases: &[Case]) -> Option<&str> {
        let project = cases.first()?.project.as_str();
        cases
            .iter()
            .all(|c| c.project == project)
            .then_some(project)
    }
    let opposite_devices = match (single_project(old), single_project(new)) {
        (Some(before), Some(after)) => {
            before != after
                && super::dashboard::platform_uses_device(platforms, before)
                && super::dashboard::platform_uses_device(platforms, after)
        }
        _ => false,
    };
    if opposite_devices {
        let explicit = old.iter().chain(new).all(|case| {
            case.logical_id
                .as_deref()
                .is_some_and(|id| !id.trim().is_empty())
        });
        let mut sources = BTreeMap::new();
        for (side, cases) in [old, new].into_iter().enumerate() {
            for case in cases {
                let key = if explicit {
                    ("logical", case.logical_id.as_deref().unwrap())
                } else {
                    (case.file.as_str(), case.title.as_str())
                };
                sources
                    .entry(key)
                    .or_insert_with(|| [Vec::new(), Vec::new()])[side]
                    .push(case);
            }
        }
        let mut pairs = Vec::new();
        for ((file, title), [before, after]) in sources {
            if let ([a], [b]) = (&before[..], &after[..])
                && !file.is_empty()
                && !title.is_empty()
                && (a.logical_id.is_none()
                    || b.logical_id.is_none()
                    || a.logical_id == b.logical_id)
            {
                pairs.push([Some(*a), Some(*b)]);
                continue;
            }
            pairs.extend(before.into_iter().map(|a| [Some(a), None]));
            pairs.extend(after.into_iter().map(|b| [None, Some(b)]));
        }
        return pairs;
    }
    let mut pairs = BTreeMap::new();
    for (side, cases) in [old, new].into_iter().enumerate() {
        for c in cases {
            pairs
                .entry((&c.project, &c.file, &c.title, &c.id))
                .or_insert([None, None])[side] = Some(c);
        }
    }
    pairs.into_values().collect()
}

fn check_values<'a>(
    platforms: &dashboard::Platforms,
    case: &'a Case,
) -> BTreeMap<(&'a str, &'a str), Option<&'a Value>> {
    let mut values = BTreeMap::new();
    if let Some(attempt) = case.attempts.last() {
        for check in &attempt.checks {
            if let (Some(rule), Some(label)) = (check["rule"].as_str(), check["label"].as_str()) {
                let name = label
                    .split_once(' ')
                    .filter(|(prefix, _)| *prefix == platform_label(platforms, &case.project))
                    .map_or(label, |(_, name)| name);
                // Repeated checks of the same rule and label cannot be paired by name alone.
                values
                    .entry((rule, name))
                    .and_modify(|v| *v = None)
                    .or_insert(Some(check));
            }
        }
    }
    values
}

struct Difference {
    label: String,
    amounts: [String; 2],
    steps: [Option<String>; 2],
}

fn check_step(case: &Case, check: &Value) -> Option<String> {
    let mut matches = case.attempts.last()?.steps.iter().filter(|step| {
        step.evidence
            .iter()
            .any(|record| record.kind == "check" && record.data == *check)
    });
    let step = matches.next()?;
    (matches.next().is_none() && !step.step_id.is_empty()).then(|| step.step_id.clone())
}

pub(super) fn time_id(run: &str, case: &str) -> String {
    format!("tl-time-{run}-{case}")
}

pub(super) fn time_target<'a>(case: &'a Case, peer: Option<&Case>) -> Option<&'a Step> {
    let attempt = case.attempts.last()?;
    let steps = &attempt.steps;
    let usable = |s: &&Step| !s.step_id.is_empty() && !s.skipped;
    if let Some(failure) = attempt
        .initial_step()
        .and_then(|i| steps.get(i))
        .filter(usable)
        .filter(|s| s.error.is_some())
    {
        return Some(failure);
    }

    let checked_parents: BTreeSet<_> = steps
        .iter()
        .filter(usable)
        .filter(|s| s.evidence.iter().any(|r| r.kind == "check"))
        .filter_map(|s| s.parent_id.as_deref())
        .collect();
    let section = steps.iter().filter(usable).find(|s| {
        checked_parents.contains(s.step_id.as_str()) && s.artifacts.iter().any(|a| a.is_image())
    });
    if section.is_some() && peer.and_then(|c| c.result.as_deref()) == Some("failed") {
        return section;
    }

    // Prefer a photographed assertion related to the case title. Ties keep recording order.
    let title: Vec<_> = case.title.chars().collect();
    let pairs: BTreeSet<_> = title.windows(2).map(|pair| (pair[0], pair[1])).collect();
    let mut best = None;
    let mut best_score = 0;
    for step in steps.iter().filter(usable) {
        let Some(score) = step
            .evidence
            .iter()
            .filter(|r| r.kind == "check")
            .map(|r| {
                let label = r.data["label"].as_str().unwrap_or(&step.title);
                label
                    .chars()
                    .zip(label.chars().skip(1))
                    .filter(|p| pairs.contains(p))
                    .count()
            })
            .max()
        else {
            continue;
        };
        if (best.is_none() || score > best_score)
            && !artifacts::step_images(attempt, step).is_empty()
        {
            best = Some(step);
            best_score = score;
        }
    }
    best.or(section)
        .or_else(|| {
            steps.iter().filter(usable).find(|s| {
                s.evidence.iter().any(|r| r.kind == "check")
                    || s.artifacts.iter().any(|a| a.is_image())
            })
        })
        .or_else(|| {
            attempt
                .initial_step()
                .and_then(|i| steps.get(i))
                .filter(usable)
        })
        .or_else(|| steps.iter().find(usable))
}

fn comparison_time(
    page: &Page,
    report: &Report,
    case: &Case,
    peer: &Case,
    label: &str,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let ms = duration(case);
    let text = format!(
        "{label} {}",
        ms.map(|n| elapsed(n as i64)).unwrap_or_else(|| "—".into())
    );
    let time = detail(text.clone()).font_family(theme::mono(cx));
    let Some(step) = ms.and_then(|_| time_target(case, Some(peer))) else {
        return time.into_any_element();
    };
    let run = &report.run.run_id;
    let id = time_id(run, &case.id);
    let focus = page.time_link_focus.as_ref().filter(|(key, _)| key == &id);
    let action = Select::ComparisonTime {
        run: run.clone(),
        case: case.id.clone(),
        step: step.step_id.clone(),
        peer_case: peer.id.clone(),
    };
    h_flex()
        .id(id)
        .tab_index(0)
        .role(Role::Button)
        .test_support()
        .when_some(focus, |b, (_, handle)| b.track_focus(handle))
        .aria_label(format!("{text}，查看{}", step.label()))
        .rounded(px(3.))
        .px(px(2.))
        .py(px(3.))
        .cursor_pointer()
        .hover(|b| b.bg(color(theme::HOVER)))
        .focus_visible(|b| b.border_1().border_color(color(theme::ACCENT_TEXT)))
        .child(time.underline())
        .on_click(cx.listener(move |ws, _, w, cx| ws.test_report_select(action.clone(), w, cx)))
        .into_any_element()
}

fn comparison_times(
    page: &Page,
    base: &Report,
    before: &Case,
    current: &Report,
    after: &Case,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    h_flex()
        .flex_wrap()
        .gap(px(4.))
        .child(comparison_time(page, base, before, after, "基准", cx))
        .child(detail("→"))
        .child(comparison_time(page, current, after, before, "本次", cx))
        .into_any_element()
}

fn assertion_difference(
    platforms: &dashboard::Platforms,
    old: &Case,
    new: &Case,
) -> Option<Difference> {
    let current = check_values(platforms, new);
    check_values(platforms, old)
        .into_iter()
        .find_map(|(key, before)| {
            let a = before?;
            let b = current.get(&key).copied().flatten()?;
            let expected = a.get("expected")?;
            let left = a.get("actual")?;
            let right = b.get("actual")?;
            if b.get("expected") != Some(expected)
                || a.get("unit") != b.get("unit")
                || left == right
            {
                return None;
            }
            let scalar = |v: &Value| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(_) | Value::Bool(_) => Some(v.to_string()),
                _ => None,
            };
            Some(Difference {
                label: format!("{} · {}", key.0, key.1),
                amounts: [scalar(left)?, scalar(right)?],
                steps: [check_step(old, a), check_step(new, b)],
            })
        })
}
fn group(old: Option<&Case>, new: Option<&Case>) -> usize {
    match (old, new) {
        (None, _) => 4,
        (_, None) => 5,
        (Some(a), Some(b)) => {
            let was = a.result.as_deref();
            let now = b.result.as_deref();
            if a.project != b.project {
                return if was == now { 3 } else { 6 };
            }
            if now == Some("failed") && was != now {
                0
            } else if was == Some("failed") && matches!(now, Some("passed" | "flaky")) {
                1
            } else if duration(a)
                .zip(duration(b))
                .is_some_and(|(a, b)| b.saturating_sub(a) >= 1000 && b as f64 >= 1.5 * a as f64)
            {
                2
            } else if was != now {
                6
            } else {
                3
            }
        }
    }
}
// GPUI also delivers Enter and Space as clicks for a focused tab stop.
fn unchanged_toggle(
    button: gpui_kit::Stateful<gpui_kit::Div>,
    focus: &FocusHandle,
    expanded: bool,
    cx: &mut Context<Dashboard>,
) -> AnyElement {
    let target = Select::ToggleUnchanged(focus.clone());
    button
        .track_focus(focus)
        .tab_index(0)
        .role(Role::Button)
        .test_support()
        .aria_expanded(expanded)
        .cursor_pointer()
        .hover(|el| el.bg(color(theme::HOVER)))
        .focus_visible(|el| el.border_1().border_color(color(theme::ACCENT_TEXT)))
        .on_click(cx.listener(move |ws, _, w, cx| ws.test_report_select(target.clone(), w, cx)))
        .into_any_element()
}

#[derive(Clone, Copy)]
struct InstalledSource<'a> {
    app: &'a str,
    revision: &'a str,
    commit: &'a str,
    repository: &'a str,
}
fn installed_source<'a>(run: &'a Run, platform: &str) -> Option<InstalledSource<'a>> {
    let source = run.source.as_ref()?;
    let build = source.builds.iter().find(|b| b.platform == platform)?;
    Some(InstalledSource {
        app: &source.app,
        repository: &build.repository,
        revision: if build.revision.is_empty() {
            &source.revision
        } else {
            &build.revision
        },
        commit: if build.commit.is_empty() {
            &source.commit
        } else {
            &build.commit
        },
    })
}

fn environment_diff(
    platforms: &dashboard::Platforms,
    base: &Run,
    current: &Run,
    cx: &App,
) -> AnyElement {
    let mut card = frame()
        .bg(color(theme::LANE))
        .px(px(16.))
        .py(px(14.))
        .child(
            detail("两次运行的环境差异")
                .mb(px(10.))
                .font_weight(FontWeight::MEDIUM),
        );
    let row = |label: &str, value: AnyElement, changed: bool, divider: bool| {
        h_flex()
            .items_start()
            .gap(px(10.))
            .py(px(8.))
            .when(divider, |el| {
                el.border_t_1().border_color(color(theme::LINE_SOFT))
            })
            .child(
                detail(label.to_owned())
                    .w(px(64.))
                    .flex_none()
                    .text_color(color(if changed {
                        theme::ACCENT_TEXT
                    } else {
                        theme::FAINT
                    })),
            )
            .child(value)
    };
    let mut has_build = false;
    let mut built: Vec<&str> = [base, current]
        .into_iter()
        .filter_map(|run| run.source.as_ref())
        .flat_map(|source| source.builds.iter().map(|build| build.platform.as_str()))
        .collect();
    built.sort_by_key(|platform| super::dashboard::platform_rank(platforms, platform));
    built.dedup();
    for platform in built {
        // The 64px label column fits 「构建」 only after a short platform name.
        let name = platform_label(platforms, platform);
        let label = if name.chars().count() <= 3 {
            format!("{name} 构建")
        } else {
            name
        };
        let label = label.as_str();
        let before = installed_source(base, platform);
        let after = installed_source(current, platform);
        if before.is_none() && after.is_none() {
            continue;
        }
        let build_label = |source: Option<InstalledSource<'_>>, run: &Run| match source {
            Some(source) => format!(
                "{} {}",
                source.revision,
                source.commit.chars().take(8).collect::<String>()
            ),
            None if !run.projects.iter().any(|p| p == platform) => "未运行".to_owned(),
            None => "未记录".to_owned(),
        };
        let value = h_flex()
            .min_w_0()
            .flex_1()
            .flex_wrap()
            .gap(px(4.))
            .font_family(theme::mono(cx))
            .text_size(px(11.5))
            .child(build_label(before, base))
            .child("→")
            .child(build_label(after, current));
        let changed = before.zip(after).is_some_and(|(a, b)| {
            a.commit != b.commit || a.app != b.app || a.repository != b.repository
        });
        card = card.child(row(label, value.into_any_element(), changed, has_build));
        has_build = true;
    }
    let env = detail(format!("{} → {}", base.environment, current.environment)).into_any_element();
    card.child(row(
        "运行环境",
        env,
        base.environment != current.environment,
        has_build,
    ))
    .into_any_element()
}

pub(super) fn view(page: &Page, r: &Report, width: f32, cx: &mut Context<Dashboard>) -> AnyElement {
    let mut el = v_flex().gap(px(16.)).child(
        h_flex()
            .gap(px(8.))
            .child(pill(
                "tl-back-report".into(),
                short(&r.run.run_id),
                false,
                Select::BackToReport,
                cx,
            ))
            .child(detail("/   对比")),
    );
    let Some(base) = &page.baseline else {
        return el
            .child(detail(
                page.comparison_error
                    .as_deref()
                    .unwrap_or("正在读取基准运行…")
                    .to_owned(),
            ))
            .into_any_element();
    };
    let platforms = &r.platforms;
    let pairs = compare_cases(platforms, &base.cases, &r.cases);
    let groups = [
        "新失败",
        "修复",
        "明显变慢",
        "不变",
        "新增用例",
        "移除用例",
        "状态变化",
    ];
    let mut counts = [0; 7];
    for [a, b] in pairs.iter() {
        counts[group(*a, *b)] += 1;
    }
    let mono = theme::mono(cx);
    let run_tile = |title: &'static str, report: &Report| {
        let id = &report.run.run_id;
        let description = page
            .overview
            .runs
            .iter()
            .find(|r| &r.run_id == id)
            .map(|r| format!("{} · {} {}", dashboard::when(r), short(id), r.title))
            .unwrap_or_else(|| short(id));
        v_flex()
            .min_w_0()
            .max_w_full()
            .gap(px(2.))
            .px(px(12.))
            .py(px(6.))
            .rounded(px(9.))
            .bg(color(theme::FIELD))
            .border_1()
            .border_color(color(theme::LINE_SOFT))
            .child(detail(title))
            .child(
                div()
                    .text_size(px(12.5))
                    .font_family(mono.clone())
                    .font_weight(FontWeight::MEDIUM)
                    .child(description),
            )
    };
    let unchanged_arrow = || {
        Icon::new(if page.unchanged_expanded {
            Lucide::ChevronUp
        } else {
            Lucide::ChevronDown
        })
        .size(px(12.))
    };
    let header = h_flex()
        .w_full()
        .min_w_0()
        .flex_wrap()
        .items_center()
        .gap(px(10.))
        .rounded(px(12.))
        .border_1()
        .border_color(color(theme::LINE))
        .bg(color(theme::LANE))
        .p(px(16.))
        .child(
            h_flex()
                .min_w_0()
                .max_w_full()
                .gap(px(10.))
                .child(trigger(
                    run_tile("基准", base)
                        .id("tl-choose-baseline")
                        .track_scroll(&page.baseline_anchor)
                        .aria_label("更换基准运行"),
                    Select::BaselineMenu,
                    cx,
                ))
                .child(
                    Icon::new(Lucide::ChevronRight)
                        .size(px(14.))
                        .text_color(color(theme::FAINT)),
                )
                .child(run_tile("这次", r)),
        )
        .child(
            h_flex().ml_auto().flex_wrap().gap(px(6.)).children(
                groups
                    .iter()
                    .zip(counts)
                    .enumerate()
                    .filter(|(i, (_, n))| *i < 4 || *n > 0)
                    .map(|(i, (g, n))| {
                        let tone = match i {
                            0 => theme::RED,
                            2 => theme::ACCENT_TEXT,
                            _ => theme::MUTED,
                        };
                        let label = format!("{g} {n}");
                        if i == 3
                            && n > 0
                            && let Some([focus, _]) = &page.unchanged_focus
                        {
                            let chip = h_flex()
                                .id("tl-unchanged-count")
                                .aria_label(label.clone())
                                .gap(px(4.))
                                .px(px(7.))
                                .rounded(px(5.))
                                .bg(alpha(tone, 0.1))
                                .text_color(color(tone))
                                .child(detail(label))
                                .child(unchanged_arrow());
                            return unchanged_toggle(chip, focus, page.unchanged_expanded, cx);
                        }
                        detail(label)
                            .text_color(color(tone))
                            .px(px(7.))
                            .rounded(px(5.))
                            .bg(alpha(tone, 0.1))
                            .into_any_element()
                    }),
            ),
        );
    el = el.child(header);
    let mut list = frame().bg(color(theme::LANE));
    for (i, g) in groups
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != 3 && counts[*i] > 0)
    {
        list = list.child(
            h_flex()
                .px(px(14.))
                .py(px(9.))
                .gap(px(8.))
                .bg(color(theme::FIELD))
                .child(
                    Icon::new(if i == 2 {
                        Lucide::Clock
                    } else if i == 0 {
                        Lucide::X
                    } else if i == 1 {
                        Lucide::Check
                    } else {
                        Lucide::List
                    })
                    .size(px(13.)),
                )
                .child(detail(*g)),
        );
        for [a, b] in pairs.iter().filter(|[a, b]| group(*a, *b) == i) {
            let Some(c) = b.or(*a) else {
                continue;
            };
            let cross = a.zip(*b).filter(|(a, b)| a.project != b.project);
            let evidence = cross.and_then(|(a, b)| assertion_difference(platforms, a, b));
            let mut heading = h_flex().w_full().flex_wrap().gap(px(12.)).child(
                h_flex()
                    .flex_1()
                    .min_w_0()
                    .flex_wrap()
                    .gap(px(7.))
                    .when(i != 1, |v| {
                        v.child(glyph(c.result.as_deref().unwrap_or("running")))
                    })
                    .child(div().min_w_0().child(c.title.clone()).text_size(px(13.)))
                    .when(cross.is_none(), |v| {
                        v.child(
                            detail(platform_label(platforms, &c.project))
                                .font_family(theme::mono(cx))
                                .text_size(px(11.5))
                                .text_color(color(theme::FAINT)),
                        )
                    }),
            );
            if let Some((left, right)) = cross {
                let result = |case: &Case| {
                    let (name, tone, _) = status(case.result.as_deref().unwrap_or("running"));
                    detail(format!(
                        "{} {name}",
                        platform_label(platforms, &case.project)
                    ))
                    .text_color(color(tone))
                };
                heading = heading
                    .child(result(left))
                    .child(detail("→"))
                    .child(result(right));
            } else if i == 2
                && let Some((before, after)) = a.and_then(duration).zip(b.and_then(duration))
            {
                heading = heading.child(
                    h_flex()
                        .gap(px(6.))
                        .child(
                            detail(format!("{:.1}s →", before as f64 / 1000.))
                                .font_family(theme::mono(cx)),
                        )
                        .child(
                            detail(format!("{:.1}s", after as f64 / 1000.))
                                .font_family(theme::mono(cx))
                                .text_color(color(theme::ACCENT_TEXT)),
                        ),
                );
            } else {
                heading = heading.child(
                    detail(format!("{} → {}", desc(*a), desc(*b)))
                        .font_family(theme::mono(cx))
                        .text_size(px(11.5))
                        .text_color(color(if i == 0 { theme::RED } else { theme::MUTED })),
                );
            }
            let id = format!("tl-difference-{}-{}", c.project, c.id);
            let row = v_flex()
                .px(px(14.))
                .py(px(11.))
                .gap(px(4.))
                .border_t_1()
                .border_color(color(theme::LINE_SOFT));
            if let (Some(diff), Some((left, right))) = (evidence, cross) {
                let select = |side: usize| {
                    let cases = [left, right];
                    let peer = 1 - side;
                    Select::ComparisonCase(
                        cases[side].id.clone(),
                        side == 0,
                        diff.steps[side].clone(),
                        diff.steps[peer]
                            .clone()
                            .map(|step| (cases[peer].id.clone(), step)),
                    )
                };
                let current = select(1);
                let mut amounts = h_flex().flex_wrap().gap(px(4.)).child(trigger(
                    h_flex().id(format!("{id}-check")).child(detail(diff.label)),
                    current.clone(),
                    cx,
                ));
                for (side, case) in [left, right].into_iter().enumerate() {
                    if side == 1 {
                        amounts = amounts.child(detail("→"));
                    }
                    let amount = &diff.amounts[side];
                    let target = select(side);
                    amounts = amounts.child(trigger(
                        h_flex()
                            .id(format!("{id}-amount-{side}"))
                            .aria_label(format!(
                                "{} {amount}，打开断言",
                                platform_label(platforms, &case.project)
                            ))
                            .child(detail(amount.clone())),
                        target,
                        cx,
                    ));
                }
                list = list.child(
                    row.child(trigger(heading.id(id), current, cx))
                        .child(amounts),
                );
            } else {
                let action = Select::ComparisonCase(c.id.clone(), b.is_none(), None, None);
                if let (Some(before), Some(after)) = (*a, *b) {
                    let action = if i == 1 {
                        time_target(after, Some(before)).map_or(action, |step| {
                            Select::ComparisonTime {
                                run: r.run.run_id.clone(),
                                case: after.id.clone(),
                                step: step.step_id.clone(),
                                peer_case: before.id.clone(),
                            }
                        })
                    } else {
                        action
                    };
                    let times = comparison_times(page, base, before, r, after, cx);
                    list = list.child(row.child(trigger(heading.id(id), action, cx)).child(times));
                } else {
                    list = list.child(trigger(row.id(id).child(heading), action, cx));
                }
            }
        }
    }
    if counts[3] > 0
        && let Some([_, focus]) = &page.unchanged_focus
    {
        let label = format!("不变 {} 项", counts[3]);
        let disclosure = h_flex()
            .id("tl-unchanged-disclosure")
            .w_full()
            .aria_label(label.clone())
            .gap(px(6.))
            .px(px(14.))
            .py(px(10.))
            .text_color(color(theme::FAINT))
            .child(unchanged_arrow())
            .child(detail(label));
        list = list.child(unchanged_toggle(
            disclosure,
            focus,
            page.unchanged_expanded,
            cx,
        ));
    }
    if page.unchanged_expanded {
        for [a, b] in pairs.iter().filter(|[a, b]| group(*a, *b) == 3) {
            let (Some(before), Some(after)) = (*a, *b) else {
                continue;
            };
            let platforms = if before.project == after.project {
                platform_label(platforms, &after.project).to_owned()
            } else {
                format!(
                    "{} → {}",
                    platform_label(platforms, &before.project),
                    platform_label(platforms, &after.project)
                )
            };
            let result = |case: &Case| {
                let (label, tone, _) = status(case.result.as_deref().unwrap_or("running"));
                detail(label).text_color(color(tone))
            };
            let times = comparison_times(page, base, before, r, after, cx);
            list = list.child(
                v_flex()
                    .px(px(14.))
                    .py(px(11.))
                    .gap(px(4.))
                    .border_t_1()
                    .border_color(color(theme::LINE_SOFT))
                    .child(
                        h_flex()
                            .w_full()
                            .flex_wrap()
                            .gap(px(6.))
                            .child(
                                h_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .flex_wrap()
                                    .gap(px(7.))
                                    .child(div().text_size(px(13.)).child(after.title.clone()))
                                    .child(detail(platforms)),
                            )
                            .child(
                                h_flex()
                                    .gap(px(6.))
                                    .child(result(before))
                                    .child(detail("→"))
                                    .child(result(after)),
                            ),
                    )
                    .child(times),
            );
        }
    }
    let env = environment_diff(platforms, &base.run, &r.run, cx);
    if width <= 900. {
        el.child(list).child(env).into_any_element()
    } else {
        el.child(
            h_flex()
                .items_start()
                .gap(px(16.))
                .child(div().flex_1().min_w_0().child(list))
                .child(div().flex_none().w(px((width - 16.) / 2.6)).child(env)),
        )
        .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn compare_only_attributes_a_commit_to_an_installed_platform() {
        let mut payload = json!({
            "runId": "baseline", "state": "error", "startedAt": "2026-12-12T00:00:00Z",
            "projects": ["ios","android"]
        });
        let older: Run = serde_json::from_value(payload.clone()).unwrap();
        assert!(installed_source(&older, "ios").is_none());
        payload["source"] = json!({"app":"shop","revision":"v1","commit":"0123456789","builds":[{"platform":"ios"}]});
        let partial: Run = serde_json::from_value(payload).unwrap();
        assert_eq!(
            installed_source(&partial, "ios").unwrap().commit,
            "0123456789"
        );
        assert!(installed_source(&partial, "android").is_none());
        let mixed = json!({
            "runId":"mixed","state":"passed","startedAt":"2026-12-12T00:00:00Z",
            "source":{"app":"suite","revision":"v1","commit":"abc","builds":[
                {"platform":"ios","commit":"abc","revision":"v1"},
                {"platform":"android","commit":"def","revision":"main"}
            ]}
        });
        let run: Run = serde_json::from_value(mixed).unwrap();
        let droid = installed_source(&run, "android").unwrap();
        assert_eq!((droid.revision, droid.commit), ("main", "def"));
        assert_eq!(installed_source(&run, "ios").unwrap().commit, "abc");
    }

    fn case(project: &str, id: &str, result: &str, actual: &str) -> Case {
        serde_json::from_value(json!({
            "caseId": id, "project": project, "result": result,
            "file": "coupon.spec.ts", "line": 10, "title": "首单券",
            "attempts": [{"steps": [], "observations": [], "checks": [{
                "rule": "COUPON-001", "label": format!("{} 结算优惠", platform_label(&[], project)),
                "expected": "¥10.00", "actual": actual
            }]}]
        }))
        .unwrap()
    }

    #[test]
    fn compares_opposite_platforms_without_claiming_a_fix() {
        let old = [case("ios", "i", "failed", "¥9.00")];
        let new = [case("android", "a", "passed", "¥10.00")];
        let pairs = compare_cases(&[], &old, &new);
        assert_eq!(pairs.len(), 1);
        let [Some(a), Some(b)] = pairs[0] else {
            panic!("expected a shared case")
        };
        assert_eq!(group(Some(a), Some(b)), 6);
        assert_eq!(group(Some(b), Some(a)), 6);
        let diff = assertion_difference(&[], a, b).unwrap();
        assert_eq!(diff.amounts, ["¥9.00", "¥10.00"]);
        assert_eq!(diff.label, "COUPON-001 · 结算优惠");
    }

    #[test]
    fn difference_links_each_amount_to_its_own_evidence_step() {
        let mut ios = case("ios", "i", "failed", "9");
        let mut android = case("android", "a", "passed", "10");
        for (c, id) in [(&mut ios, "left-check"), (&mut android, "right-check")] {
            let attempt = c.attempts.last_mut().unwrap();
            let check = &attempt.checks[0];
            attempt.steps = serde_json::from_value(json!([
                {"stepId": "other", "title": check["label"]},
                {"stepId": id, "title": check["label"], "evidence": [{"kind": "check", "data": check}]}
            ])).unwrap();
        }
        let diff = assertion_difference(&[], &ios, &android).unwrap();
        assert_eq!(diff.steps[0].as_deref(), Some("left-check"));
        assert_eq!(diff.steps[1].as_deref(), Some("right-check"));
    }

    #[test]
    fn times_resolve_to_each_attempts_own_evidence() {
        let mut before = case("api", "a", "failed", "0");
        let mut after = case("api", "a", "passed", "4");
        before.attempts[0].steps = serde_json::from_value(json!([
            {"stepId":"prepare","title":"prepare"},
            {"stepId":"fetch","title":"fetch stock","error":"request timed out"}
        ]))
        .unwrap();
        after.title = "inventory level".into();
        after.attempts[0].steps = serde_json::from_value(json!([
            {"stepId":"read","title":"read warehouse","artifacts":[{"id":"img","name":"warehouse","contentType":"image/png","bytes":30,"purged":false}]},
            {"stepId":"weight","parentId":"read","title":"weight","evidence":[{"kind":"check","data":{"label":"weight"}}]},
            {"stepId":"level","parentId":"read","title":"inventory","evidence":[{"kind":"check","data":{"label":"inventory"}}]}
        ])).unwrap();
        assert_eq!(time_target(&before, Some(&after)).unwrap().step_id, "fetch");
        assert_eq!(time_target(&after, Some(&before)).unwrap().step_id, "read");
        assert_eq!(time_target(&after, Some(&after)).unwrap().step_id, "level");
    }

    #[test]
    fn duplicate_logical_cases_are_not_paired_across_projects() {
        let old = [
            case("ios", "i1", "failed", "9"),
            case("ios", "i2", "passed", "10"),
        ];
        let new = [case("android", "a", "passed", "10")];
        let pairs = compare_cases(&[], &old, &new);
        assert_eq!(pairs.len(), 3);
        assert!(pairs.iter().all(|[a, b]| a.is_none() || b.is_none()));
    }

    #[test]
    fn same_platform_uses_the_recorded_case_id() {
        let old = [case("ios", "i", "failed", "9")];
        let new = [
            case("ios", "i", "passed", "10"),
            case("ios", "other", "passed", "10"),
        ];
        let pairs = compare_cases(&[], &old, &new);
        assert_eq!(pairs.len(), 2);
        assert_eq!(pairs.iter().filter(|[a, b]| group(*a, *b) == 1).count(), 1);
    }
}
