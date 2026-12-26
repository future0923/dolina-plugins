//! Read-only adapter for the shared step tree. The catalog supplies only
//! saved checks or declared steps. No run, result, history or attachment is needed here.
use super::*;

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Saved {
    steps: Vec<String>,
    checks: Vec<String>,
    by_project: HashMap<String, Vec<String>>,
    source: String,
    line: usize,
}

pub(super) struct Definition {
    pub key: String,
    pub title: String,
    pub cases: Vec<Case>,
    pub platforms: Vec<declaration::Platform>,
    pub scroll: ScrollHandle,
}

impl Saved {
    fn case(&self, title: &str, project: &str) -> Case {
        let mut seen = HashSet::new();
        let steps = self
            .checks
            .iter()
            .chain(self.by_project.get(project).into_iter().flatten())
            .filter(|check| seen.insert(check.as_str()))
            .map(|check| (check, "assertion"))
            .chain(self.steps.iter().map(|step| (step, "business")))
            .enumerate()
            .map(|(index, (title, kind))| Step {
                step_id: index.to_string(),
                title: title.clone(),
                semantic: Some(kind.to_owned()),
                ..Default::default()
            })
            .collect();
        Case {
            id: format!("definition-{project}"),
            title: title.to_owned(),
            file: self.source.clone(),
            line: self.line,
            project: project.to_owned(),
            attempts: vec![Attempt {
                steps,
                ..Default::default()
            }],
            ..Default::default()
        }
    }
}

impl Page {
    pub(super) fn open_definition(&mut self, key: String, platforms: &dashboard::Platforms) {
        let Some(item) = self
            .overview
            .catalog
            .iter()
            .flatten()
            .find(|item| item.catalog_key == key)
        else {
            return;
        };
        let cases: Vec<_> = item
            .projects
            .iter()
            .map(|project| item.definition.case(&item.title, project))
            .collect();
        self.case = cases
            .iter()
            .position(|c| !c.attempts[0].steps.is_empty())
            .unwrap_or(0);
        self.attempt = 0;
        self.step = cases
            .get(self.case)
            .and_then(|c| c.attempts[0].initial_step());
        self.groups = item.projects.iter().cloned().collect();
        self.expanded_cases = HashSet::from([self.case]);
        self.definition = Some(Definition {
            key,
            title: item.title.clone(),
            cases,
            platforms: platforms.to_vec(),
            scroll: ScrollHandle::new(),
        });
        self.failed_only = false;
        self.picked = false;
        self.tree_folds.clear();
        self.step_focus = None;
        self.evidence_tab = 0;
        self.tree_scroll = ScrollHandle::new();
    }
}

pub(super) fn action(step: &Step) -> String {
    if expected(step).is_some() {
        format!("核对「{}」", step.title)
    } else {
        step.title.clone()
    }
}

pub(super) fn expected(step: &Step) -> Option<&str> {
    (step.semantic.as_deref() == Some("assertion")).then_some(step.title.as_str())
}

impl Definition {
    pub(super) fn draft(&self, page: &Page) -> Option<Navigation> {
        let case = self.cases.get(page.case)?;
        let step = case.attempts.first()?.steps.get(page.step?)?;
        Some(Navigation::Draft {
            source: None,
            text: format!(
                "请帮我看看「{}」中 {} 的「{}」这一步。\n操作：{}\n预期结果：{}",
                case.title,
                dashboard::platform_label(&self.platforms, &case.project),
                step.title,
                action(step),
                expected(step).unwrap_or("未指定")
            ),
            files: vec![],
        })
    }

    pub(super) fn breadcrumb(&self, project: String, cx: &mut Context<Dashboard>) -> AnyElement {
        h_flex()
            .gap(px(8.))
            .child(dashboard::button(
                "tl-case-list",
                "用例",
                Lucide::ChevronLeft,
                false,
                true,
                Select::Back,
                cx,
            ))
            .child(detail("/"))
            .child(
                detail(project)
                    .font_family(theme::mono(cx))
                    .min_w_0()
                    .truncate(),
            )
            .child(detail("/"))
            .child(detail(self.title.clone()).min_w_0().truncate())
            .into_any_element()
    }
}
