//! One writer per canonical project. The executor is our child. It has a
//! read-only connection, and a private pipe for a fixed set of mutations.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use rusqlite::{
    Connection, Transaction, TransactionBehavior, params_from_iter, types::Value as Sql,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env,
    error::Error,
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
};
use testlab_storage::handoff::{Handoff, require_writable};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const LIMIT: u64 = 8 * 1024 * 1024;
const COMMANDS: &str = include_str!("../../../../packages/plugin/dist/writes.json");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    generation: u64,
    op: String,
    values: Vec<Value>,
}
fn parameter(value: Value) -> Result<Sql> {
    Ok(match value {
        Value::Number(n) => Sql::Integer(n.as_i64().ok_or("non-integer parameter")?),
        Value::String(t) => Sql::Text(t),
        Value::Null => Sql::Null,
        Value::Object(m) if m.len() == 1 && m.contains_key("blob") => {
            let bytes = STANDARD.decode(m["blob"].as_str().ok_or("invalid blob")?)?;
            if bytes.len() > 2 * 1024 * 1024 {
                return Err("attachment too large".into());
            }
            Sql::Blob(bytes)
        }
        _ => return Err("unsupported parameter".into()),
    })
}
fn apply(
    db: &Connection,
    commands: &HashMap<String, String>,
    generation: u64,
    line: &[u8],
) -> Result<usize> {
    let req: Request = serde_json::from_slice(line)?;
    if generation != req.generation {
        return Err("stale writer".into());
    }
    let sql = commands.get(&req.op).ok_or("unknown operation")?;
    let values = req
        .values
        .into_iter()
        .map(parameter)
        .collect::<Result<Vec<_>>>()?;
    // Keep the header check and a standalone mutation under the same write
    // lock. Explicit transactions retain the protocol's begin/commit boundary.
    let standalone =
        db.is_autocommit() && !matches!(req.op.as_str(), "begin" | "commit" | "rollback");
    let tx = standalone
        .then(|| Transaction::new_unchecked(db, TransactionBehavior::Immediate))
        .transpose()?;
    if req.op != "rollback" {
        require_writable(db)?;
    }
    let changes = db.prepare_cached(sql)?.execute(params_from_iter(values))?;
    if let Some(tx) = tx {
        tx.commit()?;
    }
    Ok(changes)
}
fn handshake(generation: u64) -> Value {
    json!({
        "generation":generation, "protocol":2,
        "writesSha256": format!("{:x}", Sha256::digest(COMMANDS.as_bytes())),
    })
}

fn serve(
    db: &Connection,
    generation: u64,
    mut input: impl BufRead,
    mut output: impl Write,
) -> Result<()> {
    let commands: HashMap<String, String> = serde_json::from_str(COMMANDS)?;
    // Verify both ends before accepting even the first mutation. An old
    // executor that sends a command instead of the acknowledgement fails closed.
    let hello = handshake(generation);
    writeln!(output, "{hello}")?;
    output.flush()?;
    let mut line = Vec::new();
    let length = input.by_ref().take(513).read_until(b'\n', &mut line)?;
    if length > 512
        || line.last() != Some(&b'\n')
        || serde_json::from_slice::<Value>(&line)? != hello
    {
        return Err("incompatible executor protocol or operation table".into());
    }
    writeln!(output, "{}", json!({"ready": true}))?;
    output.flush()?;
    loop {
        line.clear();
        let len = input
            .by_ref()
            .take(LIMIT + 1)
            .read_until(b'\n', &mut line)?;
        if len == 0 {
            return Ok(());
        }
        if len as u64 > LIMIT || line.last() != Some(&b'\n') {
            return Err("invalid command frame".into());
        }
        let mut result = match apply(db, &commands, generation, &line) {
            Ok(changes) => json!({"changes":changes}),
            Err(_) => json!({"error":"Test Lab 数据写入失败"}),
        };
        result["inTransaction"] = json!(!db.is_autocommit());
        writeln!(output, "{result}")?;
        output.flush()?;
    }
}
fn main() -> Result<()> {
    let mut args = env::args_os().skip(1).map(PathBuf::from);
    let dir = args.next().ok_or("missing data path")?;
    let node = args.next().ok_or("missing node executable")?;
    let server = args.next().ok_or("missing executor")?;
    if args.next().is_some() || !node.is_absolute() || !server.is_absolute() {
        return Err("invalid executor paths".into());
    }
    let root = env::current_dir()?;
    let mut writer = Handoff::open(&root, &dir)?.writer()?;
    let mut child = Command::new(node)
        .arg(server)
        .arg("--native-writer")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let generation = writer.generation();
    let result = serve(
        writer.connection(),
        generation,
        BufReader::new(child.stdout.take().unwrap()),
        child.stdin.take().unwrap(),
    );
    if result.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    result?;
    if !status.success() {
        return Err("executor exited unexpectedly".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_command_before_version_generation_and_operations_match() {
        let db = Connection::open_in_memory().unwrap();
        let begin = json!({"generation":3,"op":"begin","values":[]});
        for (field, bad) in [
            ("protocol", json!(1)),
            ("generation", json!(4)),
            ("writesSha256", json!("old")),
        ] {
            let mut ack = handshake(3);
            ack[field] = bad;
            let input = format!("{ack}\n{begin}\n");
            assert!(serve(&db, 3, input.as_bytes(), Vec::new()).is_err());
            assert!(db.is_autocommit());
        }
        let input = format!("{begin}\n");
        assert!(serve(&db, 3, input.as_bytes(), Vec::new()).is_err());
        assert!(db.is_autocommit());
        let input = format!("{}\n{begin}\n", handshake(3));
        let mut out = Vec::new();
        serve(&db, 3, input.as_bytes(), &mut out).unwrap();
        assert!(!db.is_autocommit());
        let output = String::from_utf8(out).unwrap();
        assert_eq!(output.lines().nth(1), Some(r#"{"ready":true}"#));
    }

    #[test]
    fn recheck_sqlite_markers_before_mutations_and_never_block_rollback() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE runtime_options(name TEXT PRIMARY KEY, value INTEGER)")
            .unwrap();
        let commands = serde_json::from_str(COMMANDS).unwrap();
        let call = |op: &str, values: Value| {
            let request = json!({"generation":3,"op":op,"values":values});
            apply(&db, &commands, 3, request.to_string().as_bytes())
        };
        call("background", json!([1])).unwrap();
        for pragma in ["PRAGMA user_version=9", "PRAGMA application_id=55"] {
            db.execute_batch(pragma).unwrap();
            assert!(call("background", json!([0])).is_err());
            assert!(call("begin", json!([])).is_err());
            assert!(db.is_autocommit());
            db.execute_batch("PRAGMA user_version=0; PRAGMA application_id=0")
                .unwrap();

            call("begin", json!([])).unwrap();
            call("background", json!([0])).unwrap();
            db.execute_batch(pragma).unwrap();
            assert!(call("commit", json!([])).is_err());
            assert!(!db.is_autocommit());
            call("rollback", json!([])).unwrap();
            assert!(db.is_autocommit());
            require_writable(&db).unwrap();
            let enabled: i64 = db
                .query_row("SELECT value FROM runtime_options", [], |r| r.get(0))
                .unwrap();
            assert_eq!(enabled, 1);
        }
    }

    #[test]
    fn protocol_rejects_sql_and_other_generations() {
        let db = Connection::open_in_memory().unwrap();
        let cmds = serde_json::from_str(COMMANDS).unwrap();
        for raw in [
            br#"{"generation":3,"op":"COMMIT","values":[]}"#.as_slice(),
            br#"{"generation":2,"op":"begin","values":[]}"#,
        ] {
            assert!(apply(&db, &cmds, 3, raw).is_err());
        }
        assert!(db.is_autocommit());
        apply(
            &db,
            &cmds,
            3,
            br#"{"generation":3,"op":"begin","values":[]}"#,
        )
        .unwrap();
        assert!(!db.is_autocommit());
        apply(
            &db,
            &cmds,
            3,
            br#"{"generation":3,"op":"rollback","values":[]}"#,
        )
        .unwrap();
        assert!(db.is_autocommit());
    }
}
