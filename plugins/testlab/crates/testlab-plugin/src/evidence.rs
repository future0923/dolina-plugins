//! A route contains only the locator. Never persist the attachment or trust a saved summary.
use dolina_plugin_sdk::{
    project::ReadError,
    references::{Kind, Reference, References},
};
use std::path::PathBuf;
use testlab_storage::ReportReader;
pub use testlab_storage::step::{Screenshot, StepDetail, StepError, StepKey};

const STEP: Kind = Kind {
    name: "step",
    version: 1,
};

#[derive(Debug)]
pub enum EvidenceError {
    Host(ReadError),
    Snapshot(testlab_storage::ReadError),
    Step(StepError),
}

/// Old chat attachments carry an absolute project path. Compare it to the host's
/// verified root without ever resolving a filesystem path from the attachment.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LegacyLink {
    plugin: String,
    project: PathBuf,
    run: String,
    case: String,
    attempt: u32,
    step: String,
    title: String,
    summary: String,
}

pub async fn open_legacy(
    refs: &References,
    old: LegacyLink,
) -> Result<(Reference, StepDetail), EvidenceError> {
    let LegacyLink {
        plugin,
        project,
        run,
        case,
        attempt,
        step,
        title,
        summary,
    } = old;
    if plugin != super::ID || !project.is_absolute() {
        return Err(EvidenceError::Host(ReadError::OutsideScope));
    }
    let key = StepKey {
        run,
        case,
        attempt,
        step,
    };
    let caption = format!("{title} · {summary}")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let link = reference(refs, &key, caption.chars().take(256).collect())
        .await
        .map_err(EvidenceError::Host)?;
    if link.owner != plugin {
        return Err(EvidenceError::Host(ReadError::OutsideScope));
    }
    let detail = refs
        .read_snapshot(&link, STEP, super::REPORTS, move |path, root, _| {
            if root != project {
                return Err(EvidenceError::Host(ReadError::OutsideScope));
            }
            ReportReader::open(path, root)
                .map_err(EvidenceError::Snapshot)?
                .step(&key)
                .map_err(EvidenceError::Step)
        })
        .await
        .map_err(EvidenceError::Host)??;
    Ok((link, detail))
}

fn validate(key: &StepKey) -> Result<(), ReadError> {
    if [&key.run, &key.case, &key.step]
        .iter()
        .any(|s| s.trim().is_empty() || s.chars().any(char::is_control))
    {
        return Err(ReadError::InvalidReference);
    }
    Ok(())
}

pub async fn reference(
    refs: &References,
    key: &StepKey,
    summary: String,
) -> Result<Reference, ReadError> {
    validate(key)?;
    let resource = serde_json::to_string(key).map_err(|_| ReadError::InvalidReference)?;
    refs.issue(STEP, resource, summary).await
}

fn locate(resource: &str) -> Result<StepKey, EvidenceError> {
    let key = serde_json::from_str(resource)
        .map_err(|_| EvidenceError::Host(ReadError::InvalidReference))?;
    validate(&key).map_err(EvidenceError::Host)?;
    Ok(key)
}

pub async fn open(refs: &References, link: &Reference) -> Result<StepDetail, EvidenceError> {
    refs.read_snapshot(link, STEP, super::REPORTS, |path, project, resource| {
        let key = locate(resource)?;
        let reports = ReportReader::open(path, project).map_err(EvidenceError::Snapshot)?;
        reports.step(&key).map_err(EvidenceError::Step)
    })
    .await
    .map_err(EvidenceError::Host)?
}

/// Resolve both links within one mount, read one snapshot, and preserve caller order.
/// Any missing side fails the comparison instead of substituting the other side.
pub async fn compare(
    refs: &References,
    baseline: &Reference,
    current: &Reference,
) -> Result<[StepDetail; 2], EvidenceError> {
    let left = locate(
        refs.resolve(baseline, STEP)
            .await
            .map_err(EvidenceError::Host)?,
    )?;
    refs.read_snapshot(
        current,
        STEP,
        super::REPORTS,
        move |path, project, resource| {
            let right = locate(resource)?;
            let reports = ReportReader::open(path, project).map_err(EvidenceError::Snapshot)?;
            Ok([
                reports.step(&left).map_err(EvidenceError::Step)?,
                reports.step(&right).map_err(EvidenceError::Step)?,
            ])
        },
    )
    .await
    .map_err(EvidenceError::Host)?
}
