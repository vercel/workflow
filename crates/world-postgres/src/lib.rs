//! PostgreSQL adapter for the shipping SDK event log.
mod cbor;
mod queue;
mod resume;
mod start;
mod write;

use anyhow::{Context, Result, ensure};
use postgres::{Client, Config, IsolationLevel, Row, Transaction, config::SslMode};
use postgres_native_tls::MakeTlsConnector;
pub use queue::JobResult;
pub use resume::PreparedResume;
pub use start::Start;
use workflow_sdk_payload::storage::SdkCodec;
use workflow_sdk_world::{Document, Run, Snapshot};
pub use workflow_sdk_world::{Reader, handoff};

/// A connection scoped to one application and deployment. No implicit
/// migrations, worker startup, ambient database URL or unscoped fallback.
pub struct PostgresWorld {
    db: Client,
    app: String,
    deployment: String,
    prefix: String,
}

impl PostgresWorld {
    pub fn connect(url: &str, app: &str, deployment: Option<&str>) -> Result<Self> {
        let mut config: Config = url.parse().context("invalid Postgres configuration")?;
        // Use verified TLS by default. Local sockets and test servers may
        // explicitly opt out using sslmode=disable.
        if config.get_ssl_mode() == SslMode::Prefer {
            config.ssl_mode(SslMode::Require);
        }
        let tls = MakeTlsConnector::new(native_tls::TlsConnector::new()?);
        Self::new(config.connect(tls)?, app, deployment)
    }

    pub fn new(db: Client, app: &str, deployment: Option<&str>) -> Result<Self> {
        ensure!(!app.is_empty(), "missing Postgres app prefix");
        let prefix = if let Some(id) = deployment {
            ensure!(
                !id.is_empty()
                    && id != "postgres"
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".-_@".contains(&b)),
                "invalid deployment ID"
            );
            format!("{app}{id}_")
        } else {
            app.to_owned()
        };
        ensure!(prefix.len() + 5 <= 128, "Postgres task name too long");
        Ok(Self {
            db,
            app: app.into(),
            deployment: deployment.unwrap_or("postgres").into(),
            prefix,
        })
    }
}

fn document(row: Row) -> Result<Document> {
    let kind: String = row.try_get("type")?;
    let (event_data, frame) = match row.try_get::<_, Option<&[u8]>>("payload_cbor")? {
        Some(bytes) => cbor::decode(&kind, bytes)?,
        None => (serde_json::Value::Null, None),
    };
    ensure!(
        !row.try_get::<_, bool>("legacy")?,
        "unsupported legacy JSON event"
    );
    Ok(Document {
        run_id: row.try_get("run_id")?,
        event_id: row.try_get("id")?,
        event_type: kind,
        correlation_id: row.try_get("correlation_id")?,
        spec_version: row.try_get::<_, i32>("spec_version")?.try_into()?,
        created_at: row.try_get::<_, i64>("ms")?.try_into()?,
        consumed_through: row
            .try_get::<_, Option<i32>>("consumed_through")?
            .map(u64::try_from)
            .transpose()?,
        event_data,
        frame,
    })
}

fn event_rows(tx: &mut Transaction<'_>, id: &str, after: &str, end: &str) -> Result<Vec<Row>> {
    Ok(tx.query(
        "SELECT run_id,id,type,correlation_id,spec_version,consumed_through,
         floor(extract(epoch from created_at)*1000)::bigint AS ms,
         payload_cbor,payload_cbor IS NULL AND payload IS NOT NULL AS legacy
         FROM workflow.workflow_events WHERE run_id=$1 AND id>$2 AND id<=$3 ORDER BY id",
        &[&id, &after, &end],
    )?)
}

impl Reader for PostgresWorld {
    fn snapshot(&mut self, id: &str, through: Option<u64>, codec: &SdkCodec) -> Result<Snapshot> {
        // The log has no physical counter: its last primary key *is* the
        // cursor. Pin it and the independent in-band count to one snapshot.
        let mut tx = self
            .db
            .build_transaction()
            .isolation_level(IsolationLevel::RepeatableRead)
            .read_only(true)
            .start()?;
        // Migration 0005 stores the run version as varchar. Databases
        // provisioned from the Drizzle schema can have integer instead.
        let row = tx.query_opt(
            "SELECT r.name,r.status::text,r.spec_version::integer,s.seq_in_band,
                (SELECT id FROM workflow.workflow_events WHERE run_id=r.id ORDER BY id DESC LIMIT 1) AS tail
             FROM workflow.workflow_runs r JOIN workflow.workflow_event_slots s ON r.id=s.run_id
             WHERE r.id=$1 AND r.app_prefix=$2 AND r.deployment_id=$3 AND r.job_prefix=$4
             AND r.expired_at IS NULL AND r.start_hook_cbor IS NULL AND r.dynamic_workflow_code_cbor IS NULL",
            &[&id,&self.app,&self.deployment,&self.prefix],
        )?.context("Postgres SDK run not found in this deployment")?;
        let tail: &str = row.try_get("tail")?;
        let seq: u64 = tail
            .strip_prefix("evnt_")
            .context("expected slot-numbered events")?
            .parse()?;
        ensure!(tail == format!("evnt_{seq:026}"), "invalid event cursor");
        let run = Run {
            run_id: id.into(),
            workflow_name: row.try_get("name")?,
            deployment_id: self.deployment.clone(),
            spec_version: row.try_get::<_, i32>("spec_version")?.try_into()?,
            status: row.try_get("status")?,
            seq,
            seq_in_band: row.try_get::<_, i32>("seq_in_band")?.try_into()?,
        };
        let end = format!("evnt_{:026}", through.unwrap_or(seq));
        let rows = event_rows(&mut tx, id, "", &end)?;
        tx.commit()?;
        Snapshot::project(run, through, codec, rows.into_iter().map(document))
    }
}
