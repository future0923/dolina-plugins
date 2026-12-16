//! Explicit per-project migration utility. No implicit data or project base.
use std::{env, path::Path, process::ExitCode};
use testlab_storage::handoff::{Handoff, HandoffError};

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args = env::args_os().skip(1).collect::<Vec<_>>();
    let [operation, project, dir] = args.as_slice() else {
        return Err("usage: testlab-handoff <status|audit|drain|verify|activate|rollback> <project> <hashed-data-dir>".into());
    };
    let transfer = Handoff::open(Path::new(project), Path::new(dir))?;
    let status = match operation.to_str() {
        Some("audit") => {
            let status = transfer.status()?;
            let inventory = transfer.audit()?;
            if status != transfer.status()? {
                return Err("writer phase changed during inspection".into());
            }
            println!(
                "{}",
                serde_json::json!({"phase":status.phase,"generation":status.generation,"inventory":inventory})
            );
            return Ok(());
        }
        Some("status") => transfer.status(),
        Some("drain") => transfer.drain(),
        Some("verify") => transfer.verify(),
        Some("activate") => transfer.activate(),
        Some("rollback") => transfer.rollback(),
        _ => return Err("unknown operation".into()),
    }?;
    println!("{}", serde_json::to_string(&status)?);
    Ok(())
}
fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            if matches!(e.downcast_ref::<HandoffError>(), Some(HandoffError::Busy)) {
                ExitCode::from(75) // EX_TEMPFAIL, contention only
            } else {
                ExitCode::FAILURE
            }
        }
    }
}
