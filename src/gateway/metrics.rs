//! Only typed metadata crosses the audit boundary. Never persist request or response bodies.
use super::{
    limits::{Estimate, Limits},
    *,
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

enum Write {
    Event(Box<Event>),
    Barrier(std::sync::mpsc::Sender<()>),
}

/// A slow chart or a failed insert must never hold a concurrency permit.
pub(super) struct Telemetry {
    queue: std::sync::mpsc::SyncSender<Write>,
    pub dropped: Arc<AtomicU64>,
}
impl Telemetry {
    pub fn start(path: &std::path::Path) -> Result<Self> {
        let db = Connection::open(path)?;
        let (queue, rx) = std::sync::mpsc::sync_channel(2048);
        let dropped = Arc::new(AtomicU64::new(0));
        let failed = dropped.clone();
        std::thread::Builder::new()
            .name("gateway-events".into())
            .spawn(move || {
                for write in rx {
                    match write {
                        Write::Event(e) => {
                            let insert = || -> Result<()> {
                                let tx = db.unchecked_transaction()?;
                                record(&tx, &e)?;
                                tx.commit()?;
                                Ok(())
                            };
                            if insert().is_err() {
                                failed.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                        Write::Barrier(ack) => {
                            let _ = ack.send(());
                        }
                    }
                }
            })?;
        Ok(Self { queue, dropped })
    }
    pub fn push(&self, event: Event) {
        if self.queue.try_send(Write::Event(Box::new(event))).is_err() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
    pub fn flush(&self) {
        let (ack, rx) = std::sync::mpsc::channel();
        if self.queue.try_send(Write::Barrier(ack)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_secs(2));
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct Event {
    // Admission and settlement share the ledger lock. Request latency also
    // includes pre-admission work and cannot reconstruct permit overlap.
    pub admitted_us: Option<i64>,
    pub released_us: Option<i64>,
    pub arrival_ms: i64,
    pub text_pricing: bool,
    pub parent_id: Option<String>,
    pub stage: String,
    pub id: String,
    pub ts: i64,
    pub client: String,
    pub user: String,
    pub source: String,
    pub route: String,
    pub protocol: String,
    pub target: String,
    pub revision: i64,
    pub status: u16,
    pub upstream_status: Option<u16>,
    pub reason: String,
    pub latency_ms: u64,
    pub first_byte_ms: Option<u64>,
    pub ttft_ms: Option<u64>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cost_usd: Option<f64>,
    pub warnings: Vec<String>,
    pub rejected: bool,
    pub attempts: u32,
    pub output_cap: u64,
    pub reserved_tokens: Option<u64>,
    pub reserved_micros: Option<u64>,
}
impl Event {
    pub fn tokens(&self) -> Option<u64> {
        self.input_tokens?.checked_add(self.output_tokens?)
    }
}

pub(super) fn init(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS gw_events(
        id TEXT PRIMARY KEY,ts INTEGER NOT NULL,route TEXT NOT NULL,client TEXT NOT NULL,source TEXT NOT NULL,data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS gw_time ON gw_events(ts);
        CREATE TABLE IF NOT EXISTS gw_hours(
        ts INTEGER NOT NULL,route TEXT NOT NULL,client TEXT NOT NULL,source TEXT NOT NULL,
        requests INTEGER,failures INTEGER,rejected INTEGER,tokens INTEGER,usage_count INTEGER,cost REAL,cost_count INTEGER,
        PRIMARY KEY(ts,route,client,source));")?;
    Ok(())
}

pub(super) fn prune(db: &Connection) -> Result<()> {
    let s = admin::settings(db)?;
    let now = now();
    let hour = now / HOUR * HOUR;
    db.execute(
        "DELETE FROM gw_events WHERE ts<?",
        [hour - s.retention_days * DAY],
    )?;
    db.execute(
        "DELETE FROM gw_hours WHERE ts<?",
        [hour - s.rollup_days * DAY],
    )?;
    db.execute("DELETE FROM gw_keys WHERE expires<=?", [now])?;
    limits::prune(db, now)?;
    Ok(())
}

pub(super) fn record(db: &Connection, e: &Event) -> Result<()> {
    db.execute(
        "INSERT INTO gw_events VALUES(?,?,?,?,?,?)",
        params![
            e.id,
            e.ts,
            e.route,
            e.client,
            e.source,
            serde_json::to_string(e)?
        ],
    )?;
    let tokens = e.tokens();
    db.execute(
        "INSERT INTO gw_hours VALUES(?,?,?,?,1,?,?,?,?,?,?)
        ON CONFLICT(ts,route,client,source) DO UPDATE SET
        requests=requests+1,failures=failures+excluded.failures,rejected=rejected+excluded.rejected,
        tokens=tokens+excluded.tokens,usage_count=usage_count+excluded.usage_count,
        cost=cost+excluded.cost,cost_count=cost_count+excluded.cost_count",
        params![
            e.ts / HOUR * HOUR,
            e.route,
            e.client,
            e.source,
            !e.rejected && e.status >= 400,
            e.rejected,
            tokens.unwrap_or(0),
            tokens.is_some(),
            e.cost_usd.unwrap_or(0.),
            e.cost_usd.is_some()
        ],
    )?;
    Ok(())
}

#[derive(Default, Serialize)]
struct Bucket {
    requests: u64,
    failures: u64,
    rejected: u64,
}
fn quantile(values: &[u64], p: usize) -> Option<u64> {
    values
        .get((values.len() * p).div_ceil(100).saturating_sub(1))
        .copied()
}
fn filter<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}

pub(super) fn status(db: &Connection, v: &Value) -> Result<Value> {
    let now = now();
    let minutes = v["minutes"].as_i64().unwrap_or(60).clamp(1, 730 * 1440);
    let start = now - 60_000 * minutes;
    let raw_start = now / HOUR * HOUR - admin::settings(db)?.retention_days * DAY;
    let route = filter(v, "route");
    let client = filter(v, "client");
    let source = filter(v, "source");
    let search = filter(v, "search").to_ascii_lowercase();
    let mut events = Vec::new();
    let mut total = Bucket::default();
    let interval = match minutes {
        0..=120 => 60_000,
        121..=1440 => 900_000,
        1441..=10080 => HOUR,
        _ => DAY,
    };
    let mut series = BTreeMap::<i64, Bucket>::new();
    let mut tokens = 0u64;
    let mut cost = 0.;
    let mut usage_count = 0u64;
    let mut cost_count = 0u64;
    let mut latency = Vec::new();
    let mut ttft = Vec::new();
    let mut summary_start = start;
    if start < raw_start && search.is_empty() {
        // Older metadata is retained only at hourly precision.
        summary_start = start / HOUR * HOUR;
        let mut stmt=db.prepare("SELECT ts,requests,failures,rejected,tokens,usage_count,cost,cost_count FROM gw_hours
            WHERE ts>=?1 AND ts<?2 AND (?3='' OR route=?3) AND (?4='' OR client=?4) AND (?5='' OR source=?5)")?;
        let mut rows = stmt.query(params![summary_start, raw_start, route, client, source])?;
        while let Some(row) = rows.next()? {
            let b = series
                .entry(row.get::<_, i64>(0)? / interval * interval)
                .or_default();
            b.requests += row.get::<_, u64>(1)?;
            b.failures += row.get::<_, u64>(2)?;
            b.rejected += row.get::<_, u64>(3)?;
            tokens += row.get::<_, u64>(4)?;
            usage_count += row.get::<_, u64>(5)?;
            cost += row.get::<_, f64>(6)?;
            cost_count += row.get::<_, u64>(7)?;
        }
    }
    let mut stmt = db.prepare(
        "SELECT data FROM gw_events WHERE ts>=?1 AND (?2='' OR route=?2)
        AND (?3='' OR client=?3) AND (?4='' OR source=?4) ORDER BY ts DESC,rowid DESC",
    )?;
    let mut rows = stmt.query(params![start.max(raw_start), route, client, source])?;
    while let Some(row) = rows.next()? {
        let e: Event = serde_json::from_str(&row.get::<_, String>(0)?)?;
        if !search.is_empty()
            && ![
                e.id.as_str(),
                e.parent_id.as_deref().unwrap_or_default(),
                &e.stage,
                &e.route,
                &e.client,
                &e.user,
                &e.reason,
                &e.target,
                &e.status.to_string(),
            ]
            .iter()
            .any(|s| s.to_ascii_lowercase().contains(&search))
        {
            continue;
        }
        let b = series.entry(e.ts / interval * interval).or_default();
        b.requests += 1;
        b.rejected += u64::from(e.rejected);
        b.failures += u64::from(!e.rejected && e.status >= 400);
        if let Some(n) = e.tokens() {
            tokens = tokens.saturating_add(n);
            usage_count += 1
        }
        if let Some(n) = e.cost_usd {
            cost += n;
            cost_count += 1
        }
        if !e.rejected {
            latency.push(e.latency_ms);
            if let Some(t) = e.ttft_ms {
                ttft.push(t)
            }
        }
        if events.len() < 200 {
            events.push(e)
        }
    }
    latency.sort_unstable();
    ttft.sort_unstable();
    let series: Vec<_> = series
        .into_iter()
        .map(|(ts, b)| {
            total.requests += b.requests;
            total.failures += b.failures;
            total.rejected += b.rejected;
            json!({"ts":ts,"requests":b.requests,"failures":b.failures,"rejected":b.rejected})
        })
        .collect();
    Ok(json!({"events":events,"series":series,"summary":{
        "requests":total.requests,"rejected":total.rejected,"failures":total.failures,
        "rpm":total.requests as f64*60000./(now-summary_start).max(1) as f64,
        "p50_ms":quantile(&latency,50),"p95_ms":quantile(&latency,95),"ttft_ms":quantile(&ttft,50),
        "latency_count":latency.len(),"ttft_count":ttft.len(),
        "tokens":(usage_count>0).then_some(tokens),"cost_usd":(cost_count>0).then_some(cost),
        "usage_count":usage_count,"cost_count":cost_count,"metadata_since":raw_start
    }}))
}

// Replay recent arrivals against an independent, empty ledger. Account for overlap.
pub(super) fn preview(db: &Connection, v: &Value) -> Result<Value> {
    let scope = filter(v, "scope");
    let name = filter(v, "name");
    ensure!(
        matches!(scope, "global" | "route" | "client" | "user"),
        "Invalid preview scope"
    );
    let policy: Limits = serde_json::from_value(v["limits"].clone()).context("Invalid limits")?;
    policy.validate()?;
    let scopes = vec![(format!("{scope}:{name}"), policy)];
    let mut replay = Connection::open_in_memory()?;
    limits::init(&replay)?;
    let mut stmt = db.prepare(
        "SELECT data FROM gw_events WHERE (?1!='route' OR route=?2) AND (?1!='client' OR client=?2)
        AND (?1!='user' OR json_extract(data,'$.user')=?2) AND route!='' AND client!=''
        ORDER BY ts DESC, json_extract(data,'$.admitted_us') DESC,
        json_extract(data,'$.parent_id') IS NOT NULL DESC, rowid DESC LIMIT 1000",
    )?;
    let mut sample = stmt
        .query_map(params![scope, name], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    sample.reverse();
    let mut pending = BTreeMap::<(i64, String), Event>::new();
    let (mut rejected, mut warned) = (0, 0);
    for raw in &sample {
        let e: Event = serde_json::from_str(raw)?;
        let start = e.admitted_us.unwrap_or(e.ts * 1000);
        while pending
            .first_key_value()
            .is_some_and(|((end, _), _)| *end <= start)
        {
            let (_, entry) = pending.pop_first().unwrap();
            let tx = replay.transaction()?;
            limits::finish(
                &tx,
                &entry.id,
                entry.tokens(),
                entry.cost_usd.map(|v| (v * 1e6).ceil() as u64),
            )?;
            tx.commit()?;
        }
        let estimate = Estimate {
            tokens: e.reserved_tokens,
            micros: e.reserved_micros,
            output: e.output_cap,
        };
        let tx = replay.transaction()?;
        match limits::admit_step(&tx, &e.id, e.ts, &scopes, &estimate, e.parent_id.as_deref())? {
            Ok(a) => {
                warned += usize::from(!a.warnings.is_empty());
                tx.commit()?;
                let end = e.released_us.unwrap_or(start + e.latency_ms as i64 * 1000);
                pending.insert((end, e.id.clone()), e);
            }
            Err(_) => rejected += 1,
        }
    }
    Ok(json!({"evaluated":sample.len(),"rejected":rejected,"warned":warned}))
}

#[test]
fn replay_distinguishes_submillisecond_overlap_from_sequential_calls() -> Result<()> {
    let db = Connection::open_in_memory()?;
    init(&db)?;
    let add = |id: &str, start, end| {
        record(&db, &Event {
            id: id.into(),
            route: "chat".into(),
            client: "demo".into(),
            ts: 1000,
            admitted_us: Some(start),
            released_us: Some(end),
            latency_ms: 2, // Includes waiting to acquire the ledger lock.
            ..Default::default()
        })
    };
    let rule = json!({"scope":"client","name":"demo","limits":{"concurrency":1}});
    add("first", 1_000_100, 1_000_400)?;
    add("second", 1_000_450, 1_000_900)?;
    assert_eq!(preview(&db, &rule)?["rejected"], 0);
    add("overlap", 1_000_550, 1_000_650)?;
    assert_eq!(preview(&db, &rule)?["rejected"], 1);
    Ok(())
}
