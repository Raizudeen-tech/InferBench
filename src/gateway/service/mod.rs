//! One opt-in boot gateway per machine. Only the owner can attach via native Studio.
//! The OS owns process lifetime. Neither visiting the page nor polling can start a task.
use super::*;
use axum::{Extension, extract::ConnectInfo};
use serde::Deserialize;
use serde_json::json;
use std::{net::SocketAddr, path::Path, sync::Arc};
use tokio::sync::Mutex as AsyncMutex;

#[cfg(test)]
mod tests;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as platform;
#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix as platform;

pub(super) use platform::directory;

#[derive(Clone)]
struct Service {
    root: PathBuf,
    port: u16,
    busy: Arc<AsyncMutex<()>>,
}

#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Action {
    Inspect,
    Enable,
    Start,
    Stop,
    Restart,
    Disable,
}

impl Action {
    fn name(self) -> &'static str {
        match self {
            Self::Enable => "enable",
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Restart => "restart",
            Self::Disable => "disable",
            Self::Inspect => unreachable!(),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    action: Action,
}

#[derive(Deserialize)]
struct Control {
    port: u16,
    token: String,
}

// The installer creates a private state directory before starting the process.
// Rotate the management capability on every launch, including crash recovery.
pub(super) fn publish(dir: &Path, port: u16, token: &str) -> Result<fs::File> {
    let tmp = dir.join(format!("{}.tmp", random()?));
    fs::write(
        &tmp,
        serde_json::to_vec(&json!({"port": port, "token": token}))?,
    )?;
    fs::rename(tmp, dir.join("control.secret"))?;
    // Acquire only after publishing, while the gateway directory is exclusively
    // owned. Studio must not read the last run's port during database recovery.
    let ready = fs::File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("ready.lock"))?;
    ready.try_lock()?;
    Ok(ready)
}

fn control(root: &Path) -> Result<Option<Control>> {
    let dir = root.join("state");
    let lock = dir.join("ready.lock");
    let file = dir.join("control.secret");
    if !lock.try_exists()? || !file.try_exists()? {
        return Ok(None);
    }
    // A killed task may leave the file behind. Never send a stale credential to
    // a port that may have been reassigned to an unrelated process.
    let lock = fs::File::open(lock)?;
    match lock.try_lock_shared() {
        Ok(()) => return Ok(None),
        Err(fs::TryLockError::WouldBlock) => (),
        Err(fs::TryLockError::Error(e)) => return Err(e.into()),
    }
    let record: Control = serde_json::from_slice(&fs::read(file)?)?;
    ensure!(
        record.port != 0 && record.token.len() == 64,
        "Invalid control file"
    );
    Ok(Some(record))
}

pub(crate) fn router(port: u16) -> Router {
    let Ok(root) = directory() else {
        return Router::new();
    };
    routes_for(Service {
        root,
        port,
        busy: Arc::default(),
    })
}

fn routes_for(service: Service) -> Router {
    Router::new()
        .route("/api/gateway/service", post(lifecycle))
        .route("/api/gateway/managed", post(manage))
        .layer(DefaultBodyLimit::max(MAX_ADMIN))
        .layer(axum::middleware::from_fn_with_state(
            service.clone(),
            owner_only,
        ))
        .layer(Extension(service))
}

// Studio's origin guard blocks other web sites. Also bind this privilege to the
// OS account on both sides of the actual TCP connection (including the browser).
async fn owner_only(
    State(service): State<Service>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    if !peer.ip().is_loopback() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let valid = tokio::task::spawn_blocking(move || -> Result<bool> {
        let owner = platform::peer_owner(peer.port(), service.port)?;
        let path = service.root.join("owner");
        Ok(!path.try_exists()? || fs::read_to_string(path)?.trim() == owner)
    })
    .await;
    if !matches!(valid, Ok(Ok(true))) {
        return (
            StatusCode::FORBIDDEN,
            "Open Studio in a local browser signed in as the gateway owner.",
        )
            .into_response();
    }
    next.run(req).await
}

type Reply = Result<Json<Value>, (StatusCode, &'static str)>;
const UNAVAILABLE: (StatusCode, &str) = (
    StatusCode::SERVICE_UNAVAILABLE,
    "Cannot read the gateway service state. Check installation and permissions.",
);

async fn lifecycle(
    Extension(service): Extension<Service>,
    Json(Request { action }): Json<Request>,
) -> Reply {
    let root = &service.root;
    let _guard = service
        .busy
        .try_lock()
        .map_err(|_| (StatusCode::CONFLICT, "A gateway change is in progress."))?;
    let enabled = || root.join("enabled").try_exists().map_err(|_| UNAVAILABLE);
    let running = || control(root).map(|v| v.is_some()).map_err(|_| UNAVAILABLE);
    if action != Action::Inspect {
        if action == Action::Enable && enabled()? {
            return Err((
                StatusCode::CONFLICT,
                "Gateway already enabled. Refresh to reconnect.",
            ));
        }
        if action != Action::Enable && !enabled()? {
            return Err((StatusCode::CONFLICT, "Enable the gateway first."));
        }
        if matches!(action, Action::Enable | Action::Start) && !running()? {
            let probe = TcpListener::bind(("127.0.0.1", 8090)).await.map_err(|_| (
                StatusCode::CONFLICT, "Port 8090 is in use. Connect to the existing gateway under Advanced or free the port and retry."
            ))?;
            drop(probe);
        }
        let previous = control(root).map_err(|_| UNAVAILABLE)?;
        tokio::task::spawn_blocking(move || platform::configure(action))
            .await
            .map_err(|_| UNAVAILABLE)?
            .map_err(|_| (StatusCode::BAD_GATEWAY, platform::INSTALL_ERROR))?;
        let expected = !matches!(action, Action::Disable | Action::Stop);
        for _ in 0..100 {
            let current = control(root).map_err(|_| UNAVAILABLE)?;
            let changed = action != Action::Restart
                || previous
                    .as_ref()
                    .zip(current.as_ref())
                    .is_none_or(|(old, new)| old.token != new.token);
            if changed && current.is_some() == expected && enabled()? == (action != Action::Disable)
            {
                return Ok(Json(json!({"enabled": enabled()?, "running": expected})));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "Gateway did not reach the requested state. Check the system service log and port 8090.",
        ));
    }
    Ok(Json(json!({"enabled": enabled()?, "running": running()?})))
}

async fn manage(Extension(service): Extension<Service>, Json(payload): Json<Value>) -> Response {
    if !payload.is_object() || payload.get("admin").is_some() || payload.get("port").is_some() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Ok(Some(c)) = control(&service.root) else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "The managed gateway is stopped.",
        )
            .into_response();
    };
    relay(c.port, c.token, payload).await
}
