//! Rust adapter for the read-only dashboard. The installed legacy service remains the writer.
pub mod evidence;
pub mod source;

use dolina_plugin_sdk::{project::ReadError, storage::Storage};
use testlab_storage::ReportReader;
pub use testlab_storage::{
    Counts, Cursor, DashboardModel, Filter, PlatformSummary, Pulse, PulseBar, RunSummary,
};

pub const ID: &str = "testlab.mobile";
const REPORTS: &str = "runs.sqlite";

#[derive(Debug)]
pub enum DashboardError {
    Host(ReadError),
    Snapshot(testlab_storage::ReadError),
}

/// Load a bounded page from a staged snapshot. Opening the dashboard does not start Node,
/// install a dependency, contact a device or create an empty report database.
pub async fn dashboard(
    storage: &Storage,
    filter: Filter,
    cursor: Option<Cursor>,
    limit: usize,
) -> Result<DashboardModel, DashboardError> {
    storage
        .read_snapshot(REPORTS, move |snapshot, project| {
            ReportReader::open(snapshot, project)?.dashboard(filter, cursor.as_ref(), limit)
        })
        .await
        .map_err(DashboardError::Host)?
        .map_err(DashboardError::Snapshot)
}
