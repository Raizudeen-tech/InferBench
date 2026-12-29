use super::{limits::Limits, *};
use anyhow::{bail, ensure};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Target {
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub key_env: String,
    #[serde(default = "one")]
    pub weight: u32,
}
fn one() -> u32 {
    1
}
fn enabled() -> bool {
    true
}
fn timeout() -> u64 {
    60_000
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Route {
    pub alias: String,
    pub critic: Option<critic::Policy>,
    #[serde(default = "enabled")]
    pub enabled: bool,
    pub protocol: String,
    pub targets: Vec<Target>,
    #[serde(default)]
    pub failover: bool,
    #[serde(default = "timeout")]
    pub timeout_ms: u64,
    pub input_price: Option<f64>,
    pub output_price: Option<f64>,
    #[serde(default)]
    pub context_tokens: u64,
    #[serde(default)]
    pub limits: Limits,
}
impl Route {
    fn validate(&mut self) -> Result<()> {
        valid_name(&self.alias)?;
        if let Some(c) = &self.critic {
            ensure!(
                self.protocol == "chat" && c.alias != self.alias && (1..=3).contains(&c.rounds),
                "Review requires another chat route and 1 to 3 rounds"
            );
        }
        ensure!(
            matches!(self.protocol.as_str(), "chat" | "responses" | "embeddings"),
            "Unknown protocol"
        );
        ensure!(
            (1..=8).contains(&self.targets.len()),
            "Provide one to eight targets"
        );
        ensure!(
            (100..=600_000).contains(&self.timeout_ms),
            "Timeout must be 100 to 600000 ms"
        );
        ensure!(self.context_tokens <= 100_000_000, "Invalid context bound");
        for p in [self.input_price, self.output_price].into_iter().flatten() {
            ensure!(
                p.is_finite() && (0.0..=1_000_000.).contains(&p),
                "Invalid price"
            );
        }
        for t in &mut self.targets {
            ensure!(t.base_url.len() <= 1024, "URL too long");
            t.base_url = base_url(&t.base_url)?;
            ensure!((1..=100000).contains(&t.weight), "Invalid target weight");
            ensure!(
                !t.model.trim().is_empty()
                    && t.model.len() <= 200
                    && !t.model.chars().any(char::is_control),
                "Invalid model"
            );
            if !t.key_env.is_empty() {
                ensure!(
                    t.key_env.starts_with("INFERBENCH_UPSTREAM_")
                        && t.key_env.len() <= 128
                        && t.key_env
                            .bytes()
                            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'),
                    "Upstream credential references must start with INFERBENCH_UPSTREAM_"
                );
                ensure!(
                    std::env::var(&t.key_env).is_ok_and(|v| !v.is_empty()),
                    "Set the referenced upstream variable in the gateway process first"
                );
            }
        }
        self.limits.validate()
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Client {
    pub name: String,
    pub user: String,
    pub routes: Vec<String>,
    pub prefix: String,
    pub revoked: bool,
    pub limits: Limits,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Settings {
    pub limits: Limits,
    pub retention_days: i64,
    pub rollup_days: i64,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            limits: Limits::default(),
            retention_days: 7,
            rollup_days: 90,
        }
    }
}
pub(super) fn init(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS gw_objects(
        kind TEXT NOT NULL,name TEXT NOT NULL,data TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(kind,name));
        CREATE TABLE IF NOT EXISTS gw_keys(
        hash TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,alias TEXT,expires INTEGER);
        CREATE TABLE IF NOT EXISTS gw_audit(
        revision INTEGER PRIMARY KEY AUTOINCREMENT,ts INTEGER NOT NULL,action TEXT NOT NULL,subject TEXT NOT NULL,config TEXT);
    ")?;
    Ok(())
}
pub(super) fn read<T: DeserializeOwned>(
    db: &Connection,
    kind: &str,
    name: &str,
) -> Result<Option<T>> {
    let value: Option<String> = db
        .query_row(
            "SELECT data FROM gw_objects WHERE kind=? AND name=?",
            params![kind, name],
            |r| r.get(0),
        )
        .optional()?;
    Ok(value.map(|s| serde_json::from_str(&s)).transpose()?)
}
fn all(db: &Connection, kind: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare("SELECT data FROM gw_objects WHERE kind=? ORDER BY name")?;
    stmt.query_map([kind], |row| row.get::<_, String>(0))?
        .map(|v| Ok(serde_json::from_str(&v?)?))
        .collect()
}
pub(super) fn settings(db: &Connection) -> Result<Settings> {
    Ok(read(db, "settings", "global")?.unwrap_or_default())
}
fn valid_name(s: &str) -> Result<()> {
    ensure!(
        (1..=80).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b)),
        "Use a name of 1 to 80 letters, numbers or - _ . /"
    );
    Ok(())
}

pub(super) struct Identity {
    pub client: Client,
    pub benchmark: bool,
}
pub(super) fn identify(db: &Connection, key: &str) -> Result<Option<Identity>> {
    let found = db
        .query_row(
            "SELECT name,alias FROM gw_keys WHERE hash=? AND (expires IS NULL OR expires>?)",
            params![digest(key), now()],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    let Some((name, alias)) = found else {
        return Ok(None);
    };
    if let Some(alias) = alias {
        return Ok(Some(Identity {
            client: Client {
                name,
                routes: vec![alias],
                ..Default::default()
            },
            benchmark: true,
        }));
    }
    Ok(read::<Client>(db, "client", &name)?
        .filter(|c| !c.revoked)
        .map(|client| Identity {
            client,
            benchmark: false,
        }))
}

fn save(
    db: &Connection,
    action: &str,
    kind: &str,
    name: &str,
    value: &impl Serialize,
) -> Result<()> {
    let data = serde_json::to_string(value)?;
    db.execute(
        "INSERT INTO gw_audit(ts,action,subject,config) VALUES(?,?,?,?)",
        params![now(), action, name, data],
    )?;
    db.execute(
        "INSERT OR REPLACE INTO gw_objects(kind,name,data,revision) VALUES(?,?,?,?)",
        params![kind, name, data, db.last_insert_rowid()],
    )?;
    Ok(())
}

fn payload<T: DeserializeOwned>(v: &Value) -> Result<T> {
    serde_json::from_value(v.clone())
        .map_err(|_| anyhow::anyhow!("Missing or invalid configuration fields"))
}
fn write(db: &Connection, v: &Value, op: &str, url: &str) -> Result<Value> {
    let name = v["name"].as_str().unwrap_or("");
    let mut result = json!({"ok":true});
    match op {
        "route" | "validate" => {
            let mut route: Route = payload(&v["route"])?;
            route.validate()?;
            if let Some(c) = &route.critic {
                ensure!(
                    read::<Route>(db, "route", &c.alias)?
                        .is_some_and(|r| r.protocol == "chat" && r.enabled && r.critic.is_none()),
                    "Select an enabled, independent chat route for review"
                );
            }
            if op == "route" {
                save(db, op, "route", &route.alias, &route)?;
            }
        }
        "client" | "rotate" | "revoke" => {
            let draft = if op == "client" {
                Some(payload::<Client>(&v["client"])?)
            } else {
                None
            };
            let name = draft.as_ref().map(|c| c.name.as_str()).unwrap_or(name);
            valid_name(name)?;
            let old = read::<Client>(db, "client", name)?;
            let issue = old.is_none() || op == "rotate";
            let mut client = if let Some(mut c) = draft {
                valid_name(&c.user)?;
                ensure!(
                    (1..=128).contains(&c.routes.len()),
                    "Choose at least one route"
                );
                for alias in &c.routes {
                    ensure!(
                        read::<Route>(db, "route", alias)?.is_some(),
                        "Unknown route"
                    )
                }
                c.limits.validate()?;
                c.revoked = old.as_ref().is_some_and(|c| c.revoked);
                c.prefix = old.map(|c| c.prefix).unwrap_or_default();
                c
            } else {
                old.context("Unknown client")?
            };
            if op == "revoke" {
                db.execute("DELETE FROM gw_keys WHERE name=?", [&client.name])?;
                client.revoked = true;
            } else if issue {
                let key = format!("ib_{}", random()?);
                client.prefix = key[..11].to_string();
                client.revoked = false;
                db.execute(
                    "INSERT OR REPLACE INTO gw_keys(hash,name) VALUES(?,?)",
                    params![digest(&key), client.name],
                )?;
                result["key"] = json!(key);
            }
            save(db, op, "client", &client.name, &client)?;
        }
        "benchmark" => {
            let alias = v["alias"].as_str().context("Missing alias")?;
            let route = read::<Route>(db, "route", alias)?
                .filter(|r| r.enabled)
                .context("Unknown or disabled route")?;
            ensure!(
                route.critic.is_none(),
                "Benchmark a direct route to measure the model independently of reflection"
            );
            let key = format!("ib_bench_{}", random()?);
            let expires = now() + 3_600_000;
            db.execute(
                "INSERT INTO gw_keys(hash,name,alias,expires) VALUES(?,?,?,?)",
                params![
                    digest(&key),
                    format!("@bench-{}", &key[9..21]),
                    alias,
                    expires
                ],
            )?;
            db.execute(
                "INSERT INTO gw_audit(ts,action,subject) VALUES(?,?,?)",
                params![now(), op, alias],
            )?;
            result = json!({"base_url":url,"key":key,"expires":expires});
        }
        "user" => {
            valid_name(name)?;
            let limits: Limits = payload(&v["limits"])?;
            limits.validate()?;
            save(db, op, "user", name, &limits)?;
        }
        "settings" => {
            let settings: Settings = payload(v)?;
            ensure!(
                (1..=90).contains(&settings.retention_days)
                    && (settings.retention_days..=730).contains(&settings.rollup_days),
                "Keep metadata for 1–90 days and aggregates for at least as long, up to 730 days"
            );
            settings.limits.validate()?;
            save(db, op, "settings", "global", &settings)?;
            metrics::prune(db)?;
        }
        "resolve" => {
            let id = v["id"].as_str().context("Missing reservation ID")?;
            limits::resolve(
                db,
                id,
                v["tokens"].as_u64().context("Missing token count")?,
                v["micros"].as_u64().context("Missing cost")?,
            )?;
            save_resolution(db, id, v)?;
        }
        _ => bail!("Unknown operation"),
    }
    Ok(result)
}
fn save_resolution(db: &Connection, id: &str, v: &Value) -> Result<()> {
    let data = json!({"tokens":v["tokens"],"micros":v["micros"]});
    db.execute(
        "INSERT INTO gw_audit(ts,action,subject,config) VALUES(?,'resolve',?,?)",
        params![now(), id, data.to_string()],
    )?;
    Ok(())
}
fn status(db: &Connection, g: &Gateway, v: &Value, viewer: bool) -> Result<Value> {
    let mut value = metrics::status(db, v)?;
    value["summary"]["in_flight"] = json!(g.inflight.load(Ordering::Relaxed));
    value["summary"]["dropped"] = json!(g.telemetry.dropped.load(Ordering::Relaxed));
    value["base_url"] = json!(g.url);
    value["readonly"] = json!(viewer);
    let mut routes = all(db, "route")?;
    let mut clients = all(db, "client")?;
    if viewer {
        for route in &mut routes {
            route["targets"] = json!([]);
        }
        for client in &mut clients {
            client["prefix"] = json!("");
        }
    } else {
        // A boot task does not inherit variables from an interactive shell.
        // Identify affected routes without returning credentials or values.
        let missing: Vec<_> = routes
            .iter()
            .filter(|r| {
                r["targets"].as_array().is_some_and(|targets| {
                    targets.iter().any(|target| {
                        target["key_env"].as_str().is_some_and(|name| {
                            !name.is_empty()
                                && std::env::var(name).map_or(true, |value| value.is_empty())
                        })
                    })
                })
            })
            .map(|r| &r["alias"])
            .collect();
        value["missing_credentials"] = json!(missing);
    }
    value["routes"] = json!(routes);
    value["clients"] = json!(clients);
    let mut users = db.prepare("SELECT name,data FROM gw_objects WHERE kind='user'")?;
    let entries = users.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut user_limits = json!({});
    for entry in entries {
        let (user, data) = entry?;
        user_limits[user] = serde_json::from_str(&data)?;
    }
    value["users"] = user_limits;
    let settings = settings(db)?;
    value["retention_days"] = json!(settings.retention_days);
    value["rollup_days"] = json!(settings.rollup_days);
    value["limits"] = json!(settings.limits);
    let mut audit = db.prepare(
        "SELECT ts,action,subject,revision FROM gw_audit ORDER BY revision DESC LIMIT 100",
    )?;
    let rows=audit.query_map([],|r|Ok(json!({"ts":r.get::<_,i64>(0)?,"action":r.get::<_,String>(1)?,"subject":r.get::<_,String>(2)?,"revision":r.get::<_,i64>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    value["audit"] = json!(rows);
    value["unresolved"] = if viewer {
        json!([])
    } else {
        limits::unresolved(db)?
    };
    Ok(value)
}

pub(super) async fn handle(
    State(g): State<Shared>,
    headers: HeaderMap,
    Json(v): Json<Value>,
) -> Response {
    let Some(token) = bearer(&headers) else {
        return (StatusCode::UNAUTHORIZED, "Management token required").into_response();
    };
    let hash = digest(token);
    let viewer = g.viewer_hash.as_ref() == Some(&hash);
    if !viewer && hash != g.admin_hash {
        return (StatusCode::UNAUTHORIZED, "Invalid management token").into_response();
    }
    let op = v["op"].as_str().unwrap_or_default().to_owned();
    if viewer && op != "status" {
        return (StatusCode::FORBIDDEN, "Read-only access").into_response();
    }
    let task = tokio::task::spawn_blocking(move || -> Result<Value> {
        if matches!(op.as_str(), "status" | "preview") {
            g.telemetry.flush();
            let db =
                Connection::open_with_flags(&g.path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let tx = db.unchecked_transaction()?;
            return if op == "preview" {
                metrics::preview(&tx, &v)
            } else {
                status(&tx, &g, &v, viewer)
            };
        }
        let mut db = g.db.lock().map_err(|_| anyhow::anyhow!("Gateway busy"))?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let value = write(&tx, &v, &op, &g.url)?;
        tx.commit()?;
        Ok(value)
    })
    .await;
    match task {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) if !e.is::<rusqlite::Error>() => {
            (StatusCode::BAD_REQUEST, e.to_string()).into_response()
        }
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Management operation failed",
        )
            .into_response(),
    }
}
