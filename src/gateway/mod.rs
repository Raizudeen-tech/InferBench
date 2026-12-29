//! Opt-in local gateway. Inference and administration use separate sockets.
//! Replicas forward to the same coordinator so a permit is never spent twice.
mod admin;
mod critic;
mod forward;
mod limits;
mod metrics;
mod proxy;
pub(crate) mod service;

use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use clap::{Args as ClapArgs, Subcommand};
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::IsTerminal,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::net::TcpListener;

#[derive(ClapArgs)]
pub struct Args {
    #[command(subcommand)]
    command: Command,
}
#[derive(Subcommand)]
enum Command {
    /// Internal entry point for the OS-managed gateway.
    #[command(hide = true)]
    Managed,
    /// Run the inference API and a separate authenticated management API.
    Serve {
        #[arg(long, default_value_t = 8090)]
        port: u16,
        #[arg(long, default_value_t = 8091)]
        admin_port: u16,
        #[arg(long, default_value = "runs/gateway")]
        data_dir: PathBuf,
    },
    /// Forward local inference clients to a single authoritative gateway URL.
    Replica {
        #[arg(long, default_value_t = 8090)]
        port: u16,
        /// Coordinator API base, including /v1. Remote coordinators require HTTPS.
        #[arg(long)]
        coordinator: String,
    },
}

const MAX_BODY: usize = 2 * 1024 * 1024;
const MAX_ADMIN: usize = 256 * 1024;
type Shared = Arc<Gateway>;
struct Gateway {
    path: PathBuf,
    telemetry: metrics::Telemetry,
    db: Mutex<Connection>,
    http: reqwest::Client,
    url: String,
    admin_hash: String,
    viewer_hash: Option<String>,
    inflight: AtomicU64,
    slots: Arc<tokio::sync::Semaphore>,
}

fn now() -> i64 {
    crate::engine::now() as i64
}
fn digest(secret: &str) -> String {
    format!("{:x}", Sha256::digest(secret.as_bytes()))
}
fn random() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("System randomness unavailable"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .filter(|v| !v.is_empty() && v.len() <= 512)
}

fn transport() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .build()?)
}

fn base_url(raw: &str) -> Result<String> {
    let url = reqwest::Url::parse(raw).context("Invalid API base URL")?;
    ensure!(
        url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "Expected a base URL without credentials, query or fragment"
    );
    ensure!(
        url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))),
        "Use HTTPS for remote providers"
    );
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

fn routes<S: Clone + Send + Sync + 'static>(
    models: axum::routing::MethodRouter<S>,
    inference: axum::routing::MethodRouter<S>,
) -> Router<S> {
    Router::new()
        .route("/v1/models", models)
        .route("/v1/chat/completions", inference.clone())
        .route("/v1/embeddings", inference.clone())
        .route("/v1/responses", inference)
}
async fn local_only(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let h = req.headers();
    if h.contains_key(header::ORIGIN)
        || !matches!(
            h.get(header::HOST)
                .and_then(|h| h.to_str().ok())
                .and_then(|v| v.split(':').next()),
            Some("localhost" | "127.0.0.1")
        )
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(req).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}
pub async fn run(args: Args) -> Result<()> {
    match args.command {
        Command::Managed => {
            let root = service::directory()?;
            ensure!(
                root.join("owner").is_file()
                    && root.join("enabled").is_file()
                    && root.join("state").is_dir(),
                "Enable the background gateway in Studio first"
            );
            return serve(8090, 0, root.join("state"), true).await;
        }
        Command::Serve {
            port,
            admin_port,
            data_dir,
        } => {
            return serve(port, admin_port, data_dir, false).await;
        }
        Command::Replica { port, coordinator } => {
            let base = base_url(&coordinator)?;
            ensure!(base.ends_with("/v1"), "Coordinator URL must end in /v1");
            let listener = TcpListener::bind(("127.0.0.1", port)).await?;
            let addr = listener.local_addr()?;
            let url = reqwest::Url::parse(&base)?;
            ensure!(
                !matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
                    || url.port_or_known_default() != Some(addr.port()),
                "Replica cannot forward to itself"
            );
            let app = routes(get(replica), post(replica))
                .layer(axum::middleware::from_fn(local_only))
                .with_state((transport()?, base));
            println!("InferBench gateway replica http://{addr}/v1");
            axum::serve(listener, app).await?;
        }
    }
    Ok(())
}

async fn serve(port: u16, admin_port: u16, data_dir: PathBuf, managed: bool) -> Result<()> {
    let admin = match std::env::var("INFERBENCH_GATEWAY_ADMIN") {
        _ if managed => random()?,
        Ok(key) => key,
        Err(_) if std::io::stderr().is_terminal() => {
            let key = random()?;
            eprintln!("Management token (shown once, keep private) {key}");
            key
        }
        _ => anyhow::bail!(
            "Set INFERBENCH_GATEWAY_ADMIN to a private random token of at least 32 characters"
        ),
    };
    let viewer = if managed {
        None
    } else {
        std::env::var("INFERBENCH_GATEWAY_VIEWER").ok()
    };
    for key in std::iter::once(&admin).chain(viewer.iter()) {
        ensure!(
            (32..=512).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_graphic()),
            "Management tokens require 32 to 512 printable non-space ASCII characters"
        );
    }
    ensure!(
        viewer.as_ref() != Some(&admin),
        "Use different administrator and viewer tokens"
    );
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let control = TcpListener::bind(("127.0.0.1", admin_port)).await?;
    let url = format!("http://{}/v1", listener.local_addr()?);
    fs::create_dir_all(&data_dir)?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(data_dir.join("gateway.lock"))?;
    lock.try_lock()
        .context("A coordinator already owns this gateway directory")?;
    let db = Connection::open(data_dir.join("gateway.sqlite3"))?;
    db.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;",
    )?;
    admin::init(&db)?;
    metrics::init(&db)?;
    limits::init(&db)?;
    {
        let tx = db.unchecked_transaction()?;
        limits::recover(&tx)?;
        metrics::prune(&tx)?;
        tx.commit()?;
    }
    let gateway = Arc::new(Gateway {
        path: data_dir.join("gateway.sqlite3"),
        telemetry: metrics::Telemetry::start(&data_dir.join("gateway.sqlite3"))?,
        db: Mutex::new(db),
        http: transport()?,
        admin_hash: digest(&admin),
        viewer_hash: viewer.map(|s| digest(&s)),
        url: url.clone(),
        inflight: AtomicU64::new(0),
        slots: Arc::new(tokio::sync::Semaphore::new(256)),
    });
    let public = routes(get(proxy::models), post(proxy::infer))
        .layer(axum::middleware::from_fn(local_only))
        .with_state(gateway.clone());
    let management = Router::new()
        .route("/admin", post(admin::handle))
        .layer(DefaultBodyLimit::max(MAX_ADMIN))
        .layer(axum::middleware::from_fn(local_only))
        .with_state(gateway.clone());
    let _registration = if managed {
        Some(service::publish(
            &data_dir,
            control.local_addr()?.port(),
            &admin,
        )?)
    } else {
        println!(
            "InferBench gateway {url} admin http://{}/",
            control.local_addr()?
        );
        None
    };
    drop(admin);
    let maintenance = async move {
        loop {
            tokio::time::sleep(Duration::from_secs(3600)).await;
            let g = gateway.clone();
            tokio::task::spawn_blocking(move || {
                if let Ok(db) = g.db.lock()
                    && metrics::prune(&db).is_err()
                {
                    eprintln!("Gateway retention cleanup failed")
                }
            })
            .await
            .ok();
        }
    };
    tokio::select! {
        r=axum::serve(listener,public)=>r?,
        r=axum::serve(control,management)=>r?,
        _=maintenance=>(),
    }
    Ok(())
}

async fn replica(
    State((http, base)): State<(reqwest::Client, String)>,
    req: axum::extract::Request,
) -> Response {
    if req.headers().contains_key("x-inferbench-replica") {
        return StatusCode::LOOP_DETECTED.into_response();
    }
    let Some(key) = bearer(req.headers()) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let builder = http
        .request(
            req.method().clone(),
            format!("{}{}", base, &req.uri().path()[3..]),
        )
        .header("x-inferbench-replica", "1")
        .bearer_auth(key)
        .header(header::CONTENT_TYPE, "application/json")
        .timeout(Duration::from_secs(625));
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), MAX_BODY).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let Ok(res) = builder.body(bytes).send().await else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let mut reply = Response::builder().status(res.status());
    for name in ["content-type", "x-request-id", "retry-after"] {
        if let Some(v) = res.headers().get(name) {
            reply = reply.header(name, v)
        }
    }
    reply.body(Body::from_stream(res.bytes_stream())).unwrap()
}

// Only Studio can relay management requests. Never accept a URL or follow a redirect.
pub(crate) async fn studio(Json(mut payload): Json<Value>) -> Response {
    let Some(port) = payload["port"].as_u64().filter(|p| (1..=65535).contains(p)) else {
        return (StatusCode::BAD_REQUEST, "Invalid management port").into_response();
    };
    let Some(token) = payload["admin"].take().as_str().map(str::to_owned) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    relay(port as u16, token, payload).await
}

async fn relay(port: u16, token: String, payload: Value) -> Response {
    let Ok(http) = transport() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let result = http
        .post(format!("http://127.0.0.1:{port}/admin"))
        .bearer_auth(token)
        .json(&payload)
        .timeout(Duration::from_secs(10))
        .send()
        .await;
    let Ok(res) = result else {
        return (
            StatusCode::BAD_GATEWAY,
            "Cannot reach gateway. Check the management port and start inferbench gateway serve.",
        )
            .into_response();
    };
    let status = res.status();
    let Ok(body) =
        axum::body::to_bytes(Body::from_stream(res.bytes_stream()), 4 * 1024 * 1024).await
    else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    if status.is_success() {
        match serde_json::from_slice::<Value>(&body) {
            Ok(value) => Json(value).into_response(),
            Err(_) => (StatusCode::BAD_GATEWAY, "Invalid gateway response").into_response(),
        }
    } else {
        (status, body).into_response()
    }
}
