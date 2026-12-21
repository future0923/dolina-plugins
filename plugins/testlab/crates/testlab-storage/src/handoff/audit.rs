//! Only the separate checkpoint is replayed through ReportReader. The
//! source stays in a read transaction so that SQLite includes WAL frames.
use super::{
    HandoffError::{self, Active, Changed, Invalid},
    Result,
};
use crate::{Filter, ReportReader};
use rusqlite::{Connection, types::ValueRef};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Serialize, PartialEq)]
pub struct Inventory {
    key_digests: BTreeMap<String, String>,
    recent_reports: Vec<ReportSample>,
    digest: String,
    rows: BTreeMap<String, usize>,
    event_watermarks: BTreeMap<String, u64>,
    artifacts: BTreeMap<String, Artifact>,
}

#[derive(Serialize, PartialEq)]
struct ReportSample {
    run: String,
    state: String,
    started: String,
    ended: String,
    outcomes: BTreeMap<String, usize>,
}

#[derive(Serialize, PartialEq)]
struct Artifact {
    status: &'static str,
    sha256: Option<String>,
}

fn field(hash: &mut Sha256, value: ValueRef<'_>) {
    // Include type and variable field lengths. NULL, empty BLOBs and
    // empty strings must never be interchangeable.
    match value {
        ValueRef::Null => hash.update([0]),
        ValueRef::Integer(n) => {
            hash.update([1]);
            hash.update(n.to_be_bytes())
        }
        ValueRef::Real(v) => {
            hash.update([2]);
            hash.update(v.to_bits().to_be_bytes())
        }
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => {
            hash.update([if matches!(value, ValueRef::Text(_)) {
                3
            } else {
                4
            }]);
            hash.update((bytes.len() as u64).to_be_bytes());
            hash.update(bytes);
        }
    }
}

fn artifacts(db: &Connection, now: i64) -> Result<BTreeMap<String, Artifact>> {
    // Purged attachments have a real row with NULL bytes. A dangling
    // event is a different failure and is never turned into a purged row.
    let dangling: bool = db.query_row(
        "SELECT EXISTS (
        SELECT 1 FROM events e LEFT JOIN artifacts a
        ON a.id=coalesce(json_extract(e.body,'$.blobId'),json_extract(e.body,'$.artifactId')) AND a.run=e.run
        WHERE json_extract(e.body,'$.kind')='artifact' AND (
            a.id IS NULL OR json_extract(e.body,'$.contentType') IS NOT a.mime OR
            (a.bytes IS NOT NULL AND json_extract(e.body,'$.bytes') IS NOT NULL
            AND json_extract(e.body,'$.bytes') != length(a.bytes))))",
        [],
        |r| r.get(0),
    )?;
    if dangling {
        return Err(Invalid("missing or mismatched attachment"));
    }
    let mut result = BTreeMap::new();
    let mut stmt = db.prepare("SELECT id,mime,bytes,expires FROM artifacts")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let mime: String = r.get(1)?;
        let artifact = match r.get_ref(2)? {
            ValueRef::Null => Artifact {
                status: "purged",
                sha256: None,
            },
            ValueRef::Blob(bytes) => {
                let valid = match mime.as_str() {
                    "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                    "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
                    "text/plain" => std::str::from_utf8(bytes).is_ok(),
                    _ => false,
                };
                if !valid || bytes.is_empty() {
                    return Err(Invalid("damaged attachment"));
                }
                Artifact {
                    status: if r.get::<_, i64>(3)? <= now {
                        "expired"
                    } else {
                        "available"
                    },
                    sha256: Some(format!("{:x}", Sha256::digest(bytes))),
                }
            }
            _ => return Err(Invalid("damaged attachment")),
        };
        result.insert(r.get(0)?, artifact);
    }
    Ok(result)
}

// Legacy INSERT INTO ... VALUES uses column position. Do not start the
// writer on an older or rearranged schema, even if its reports still read.
pub(super) fn schema(db: &Connection) -> Result<()> {
    let mut shape = db.prepare("SELECT name,pk FROM pragma_table_xinfo(?1) ORDER BY cid")?;
    for (table, columns, primary) in [
        ("runs", "id request params state owner started ended", "id"),
        ("events", "run seq at body", "run seq"),
        ("artifacts", "id run mime bytes expires", "id"),
        ("diagnoses", "id run body", "id"),
        (
            "rule_snapshots",
            "run rule digest source changed",
            "run rule",
        ),
        ("plan_origins", "run plan", "run"),
        ("run_origins", "run conversation", "run"),
        ("platform_sources", "platform directory", "platform"),
        ("source_binding", "id repository", "id"),
        ("project_info", "id root name dirs", "id"),
        ("project_summary", "id body", "id"),
        ("runtime_options", "name value", "name"),
        ("explorations", "id body", "id"),
        ("devices", "key model managed preview captured build", "key"),
    ] {
        let mut rows = shape.query([table])?;
        for column in columns.split_ascii_whitespace() {
            let key = primary
                .split_ascii_whitespace()
                .position(|name| name == column)
                .map_or(0, |i| i + 1);
            let row = rows.next()?.ok_or(Invalid(table))?;
            if row.get::<_, String>(0)? != column || row.get::<_, usize>(1)? != key {
                return Err(Invalid(table));
            }
        }
        if rows.next()?.is_some() {
            return Err(Invalid(table));
        }
    }
    // Preparing the upsert checks that request is uniquely constrained.
    // It is never executed, including on the legacy connection.
    db.prepare("INSERT INTO runs(id,request) VALUES(?,?) ON CONFLICT(request) DO NOTHING")
        .map_err(|_| Invalid("runs.request must be unique"))?;
    Ok(())
}

fn scan(db: &Connection, now: i64) -> Result<Inventory> {
    schema(db)?;
    if db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? != "ok"
        || db.prepare("PRAGMA foreign_key_check")?.exists([])?
    {
        return Err(Invalid("integrity check failed"));
    }
    if db
        .prepare(
            "SELECT 1 FROM runs WHERE ended IS NULL OR state NOT IN
        ('passed','failed','cancelled','interrupted','error') LIMIT 1",
        )?
        .exists([])?
    {
        return Err(Active);
    }
    if db
        .prepare(
            "SELECT 1 FROM events e LEFT JOIN runs r ON e.run=r.id
        WHERE r.id IS NULL OR NOT json_valid(e.body) LIMIT 1",
        )?
        .exists([])?
    {
        return Err(Invalid("orphan or malformed event"));
    }
    let mut hash = Sha256::new();
    let mut counts = BTreeMap::new();
    let mut keys = BTreeMap::new();
    for pragma in ["PRAGMA user_version", "PRAGMA application_id"] {
        let value: i64 = db.query_row(pragma, [], |r| r.get(0))?;
        field(&mut hash, ValueRef::Integer(value));
    }
    let mut schema = db.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name")?;
    let mut definitions = schema.query([])?;
    while let Some(row) = definitions.next()? {
        for i in 0..3 {
            field(&mut hash, row.get_ref(i)?);
        }
        let table: String = row.get(1)?;
        if row.get::<_, String>(0)? != "table" {
            continue;
        }
        if table == "explorations"
            && db
                .prepare(
                    "SELECT 1 FROM explorations WHERE
            coalesce(json_extract(body,'$.state'),'') NOT IN ('ended','interrupted') LIMIT 1",
                )?
                .exists([])?
        {
            return Err(Active);
        }
        // The digest includes every business key, value, and legacy rowid,
        // not just counts. Sparse event sequences after log purging are valid.
        let mut key_hash = Sha256::new();
        // SELECT below prepends the rowid in column 0.
        let mut key_cols = db
            .prepare("SELECT cid+1 FROM pragma_table_info(?1) WHERE pk>0 ORDER BY pk")?
            .query_map([&table], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<usize>>>()?;
        if key_cols.is_empty() {
            key_cols.push(0)
        }
        let escaped = table.replace('"', "\"\"");
        let mut stmt = db.prepare(&format!("SELECT rowid,* FROM \"{escaped}\" ORDER BY rowid"))?;
        let columns = stmt.column_count();
        let mut rows = stmt.query([])?;
        let mut count = 0;
        while let Some(r) = rows.next()? {
            for i in 0..columns {
                field(&mut hash, r.get_ref(i)?);
            }
            for &i in &key_cols {
                field(&mut key_hash, r.get_ref(i)?);
            }
            count += 1;
        }
        keys.insert(table.clone(), format!("{:x}", key_hash.finalize()));
        counts.insert(table, count);
    }
    let mut watermarks = db.prepare("SELECT run,max(seq) FROM events GROUP BY run")?;
    let event_watermarks = watermarks
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut recent =
        db.prepare("SELECT id,state,started,ended FROM runs ORDER BY rowid DESC LIMIT 14")?;
    let mut cases = db.prepare(
        "SELECT json_extract(body,'$.outcome'),count(*) FROM events
         WHERE run=?1 AND json_extract(body,'$.kind')='case.end' GROUP BY 1",
    )?;
    let recent_reports = recent
        .query_map([], |r| {
            let run: String = r.get(0)?;
            let outcomes = cases
                .query_map([&run], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?;
            Ok(ReportSample {
                run,
                state: r.get(1)?,
                started: r.get(2)?,
                ended: r.get(3)?,
                outcomes,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Inventory {
        key_digests: keys,
        recent_reports,
        digest: format!("{:x}", hash.finalize()),
        rows: counts,
        event_watermarks,
        artifacts: artifacts(db, now)?,
    })
}

fn timestamp() -> Result<i64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|t| t.as_millis().try_into().ok())
        .ok_or(Invalid("invalid clock"))
}

pub(super) fn inspect(db: &Connection) -> Result<Inventory> {
    let tx = db.unchecked_transaction()?;
    scan(&tx, timestamp()?)
}

fn replay(file: &Path, project: &Path, expected: &Inventory, now: i64) -> Result<()> {
    let reader = ReportReader::open_checked(file, project, true)?;
    if &scan(&reader.db, now)? != expected {
        return Err(Changed);
    }
    reader.dashboard(Filter::All, None, 14)?;
    Ok(())
}

pub(super) fn backup(
    db: &Connection,
    project: &Path,
    dir: &Path,
) -> Result<(String, String, String)> {
    let tx = db.unchecked_transaction()?;
    super::require_writable(&tx)?;
    let now = timestamp()?;
    let audit = scan(&tx, now)?;
    let tmp = tempfile::Builder::new()
        .prefix("checkpoint-")
        .suffix(".sqlite")
        .tempfile_in(dir)?;
    tx.backup("main", tmp.path(), None)?;
    tx.commit()?;
    tmp.as_file().sync_all()?;
    replay(tmp.path(), project, &audit, now)?;
    let (_, path) = tmp.keep().map_err(|e| HandoffError::File(e.error))?;
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(Invalid("checkpoint path"))?;
    let json = serde_json::to_string(&audit).map_err(|_| Invalid("inventory"))?;
    Ok((name.to_owned(), audit.digest, json))
}

pub(super) fn validate(db: &Connection, file: &Path, project: &Path, hash: &str) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    super::require_writable(&tx)?;
    let now = timestamp()?;
    let audit = scan(&tx, now)?;
    if audit.digest != hash {
        return Err(Changed);
    }
    replay(file, project, &audit, now)
}
