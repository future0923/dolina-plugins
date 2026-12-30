//! Only the read probes used by the synthetic Android fixture.
//! No device, subprocess or network access.
use std::{env, fs::OpenOptions, io::Write, process::ExitCode};

fn main() -> ExitCode {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let args = args.iter().map(String::as_str).collect::<Vec<_>>();
    let Some(command) = args.strip_prefix(&["-s", env!("TESTLAB_QA_SERIAL"), "shell"]) else {
        return ExitCode::FAILURE;
    };
    let app = env!("TESTLAB_QA_APP");
    let log = env!("TESTLAB_QA_LOG");
    match command {
        ["dumpsys", "activity", "activities"] => {
            println!("topResumedActivity=ActivityRecord{{1 u0 {app}/.Main t1}}")
        }
        ["dumpsys", "connectivity"] => println!("Active default network: 101"),
        ["ps", "-A", "-o", "PID,UID,NAME"] => {
            println!("PID UID NAME\n42 10000 {app}")
        }
        ["cat", "/proc/42/stat"] if env::var_os("TESTLAB_QA_NO_STAT").is_some() => {
            return ExitCode::FAILURE;
        }
        ["cat", "/proc/42/stat"] => println!("42 (fixture) S {}65000 99", "0 ".repeat(18)),
        _ => return ExitCode::FAILURE,
    }
    if !log.is_empty() {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log)
            .unwrap();
        writeln!(file, "{}", command.join(" ")).unwrap();
    }
    ExitCode::SUCCESS
}
