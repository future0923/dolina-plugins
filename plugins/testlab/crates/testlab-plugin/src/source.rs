//! Inventory and pinning for the conversation's project. No checkout, build or device side effects.
use dolina_plugin_sdk::project::{
    Git, ProjectRoot, Projects, ReadError, Repository, ResolvedRevision, Revision,
};

#[derive(Debug)]
pub struct Source {
    pub root: ProjectRoot,
    pub repository: Result<Repository, ReadError>,
}

/// A non-Git test directory or a missing mobile checkout must not hide the other roots.
pub async fn inventory(projects: &dyn Projects, git: &dyn Git) -> Result<Vec<Source>, ReadError> {
    let roots = projects.roots().await?;
    let mut sources = Vec::with_capacity(roots.len());
    for root in roots {
        let repository = git.inspect(&root.id).await;
        if let Err(e @ (ReadError::Revoked | ReadError::NoProject | ReadError::OutsideScope)) =
            repository
        {
            return Err(e);
        }
        sources.push(Source { root, repository });
    }
    Ok(sources)
}

#[derive(Debug)]
pub struct Selection<'a> {
    pub role: &'a str,
    pub repository: &'a Repository,
    pub revision: Revision,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pin {
    pub role: String,
    pub revision: Revision,
    pub resolved: ResolvedRevision,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PinError {
    MissingRole,
    DuplicateRole(String),
    RepositoryChanged(String),
    Resolution { role: String, error: ReadError },
}

/// Every requested role must have an explicit policy. A missing ref never silently
/// switches to HEAD. One repository+policy is resolved only once per batch.
pub async fn pin(git: &dyn Git, selections: &[Selection<'_>]) -> Result<Vec<Pin>, PinError> {
    if selections.is_empty() {
        return Err(PinError::MissingRole);
    }
    let mut pins: Vec<Pin> = Vec::with_capacity(selections.len());
    for selection in selections {
        let role = selection.role.trim();
        if role.is_empty() {
            return Err(PinError::MissingRole);
        }
        if pins.iter().any(|p| p.role == role) {
            return Err(PinError::DuplicateRole(role.into()));
        }
        let repository = selection.repository;
        let resolved = if let Some(existing) = pins
            .iter()
            .find(|p| p.resolved.root_id == repository.root_id && p.revision == selection.revision)
        {
            existing.resolved.clone()
        } else {
            git.resolve(&repository.root_id, selection.revision.clone())
                .await
                .map_err(|error| PinError::Resolution {
                    role: role.into(),
                    error,
                })?
        };
        if resolved.root_id != repository.root_id
            || resolved.repository_id != repository.repository_id
        {
            return Err(PinError::RepositoryChanged(role.into()));
        }
        pins.push(Pin {
            role: role.into(),
            revision: selection.revision.clone(),
            resolved,
        });
    }
    Ok(pins)
}
