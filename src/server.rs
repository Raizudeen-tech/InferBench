use crate::{
    engine::{self, Studio, now},
    plan::Plan,
    workload::Counter,
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, RawQuery, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{Html, IntoResponse, Redirect, Response, Sse, sse::Event},
    routing::{get, post},
};
use rusqlite::params;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{convert::Infallible, fs, path::PathBuf, sync::Arc, time::Duration};

type App = State<Arc<Studio>>;
type Api = Result<Json<Value>, (StatusCode, String)>;
fn bad(e: impl std::fmt::Display) -> (StatusCode, String) {
    (StatusCode::BAD_REQUEST, e.to_string())
}
fn internal(_: impl std::fmt::Display) -> (StatusCode, String) {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        "Local storage error".into(),
    )
}
async fn guard(req: Request, next: Next) -> Response {
    let headers = req.headers();
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let origin = headers.get("origin").and_then(|v| v.to_str().ok());
    if !matches!(host.split(':').next(), Some("localhost" | "127.0.0.1"))
        || origin.is_some_and(|v| v != format!("http://{host}"))
        || (req.method() != "GET" && !headers.get("x-inferbench").is_some_and(|v| v == "1"))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut r = next.run(req).await;
    let h = r.headers_mut();
    h.insert("x-content-type-options", "nosniff".parse().unwrap());
    h.insert("content-security-policy","default-src 'self'; frame-ancestors 'none'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; object-src 'none'".parse().unwrap());
    h.insert("cache-control", "no-store".parse().unwrap());
    r
}
// Older installations may point Studio directly at an agent database.
// Identify those jobs even when they fall outside the shared history page.
fn has_agent_jobs(db: &rusqlite::Connection) -> rusqlite::Result<bool> {
    db.query_row(
        "select exists(select 1 from sqlite_master where type='table' and name='agent_jobs')",
        [],
        |row| row.get(0),
    )
}
async fn bootstrap(State(s): App) -> Api {
    let db = s.db.lock().unwrap();
    let query = if has_agent_jobs(&db).map_err(internal)? {
        "select r.meta,a.id is not null from runs r left join agent_jobs a using(id) order by r.id desc"
    } else {
        "select meta,0 from runs order by id desc"
    };
    let mut stmt = db.prepare(query).map_err(internal)?;
    let history: Vec<Value> = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))
        .map_err(internal)?
        .flatten()
        .filter_map(|(v, agent)| {
            let mut row: Value = serde_json::from_str(&v).ok()?;
            if agent {
                row["agent"] = json!(true);
            }
            Some(row)
        })
        .collect();
    let mut stmt = db
        .prepare("select data from presets order by name")
        .map_err(internal)?;
    let presets: Vec<Value> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(internal)?
        .flatten()
        .filter_map(|v| serde_json::from_str(&v).ok())
        .collect();
    let tokenizers: Vec<String> = fs::read_dir(&s.dir)
        .map_err(internal)?
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        .collect();
    let mut recipes = engine::recipes();
    recipes["quality"] = json!({"name":"Quality evaluation","description":"Score one response for each labeled JSONL record.","settings":{"levels":[1],"requests":1,"lengths":[1],"mode":"unique","dataset":{"quality":true,"jsonl":""}}});
    Ok(Json(
        json!({"defaults":s.defaults,"recipes":recipes,"history":history,"presets":presets,"tokenizers":tokenizers,"version":env!("CARGO_PKG_VERSION")}),
    ))
}
async fn report(State(s): App, Path(id): Path<u64>) -> Api {
    let data: String =
        s.db.lock()
            .unwrap()
            .query_row("select data from runs where id=?1", [id], |r| r.get(0))
            .map_err(|_| bad("Report not found"))?;
    Ok(Json(serde_json::from_str(&data).map_err(internal)?))
}
async fn preset(State(s): App, Json(mut p): Json<Plan>) -> Api {
    p.hooks = Default::default();
    p.routes.clear();
    engine::prepare(&s.dir, &mut p).map_err(bad)?;
    let safe = p.public();
    s.db.lock()
        .unwrap()
        .execute(
            "insert or replace into presets values (?1,?2)",
            params![p.name, safe_json(&safe)],
        )
        .map_err(internal)?;
    Ok(Json(json!(safe)))
}
fn safe_json<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap()
}
async fn remove(State(s): App, Json(v): Json<Value>) -> Api {
    let db = s.db.lock().unwrap();
    if let Some(id) = v["id"].as_u64() {
        if has_agent_jobs(&db).map_err(internal)?
            && db
                .query_row(
                    "select exists(select 1 from agent_jobs where id=?1)",
                    [id],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(internal)?
        {
            return Err(bad("Agent reports are read-only in Studio"));
        }
        let removed = db
            .execute("delete from runs where id=?1", [id])
            .map_err(internal)?;
        let mut current = s.current.lock().unwrap();
        if removed > 0 && current.as_ref().is_some_and(|j| j.id == id) {
            *current = None;
        }
    } else if let Some(name) = v["name"].as_str() {
        db.execute("delete from presets where name=?1", [name])
            .map_err(internal)?;
    }
    Ok(Json(json!({})))
}
async fn tokenizer(State(s): App, data: Bytes) -> Api {
    Counter::parse(&data).map_err(bad)?;
    let hash = format!("{:x}", Sha256::digest(&data));
    fs::write(s.dir.join(&hash), data).map_err(internal)?;
    Ok(Json(json!({"id":hash})))
}
async fn models(Json(p): Json<Plan>) -> Api {
    engine::models(&p).await.map(Json).map_err(bad)
}
async fn discover() -> Api {
    Ok(Json(engine::discover().await))
}
async fn agent_history() -> Api {
    crate::agent::studio_history()
        .await
        .map(Json)
        .map_err(internal)
}
async fn agent_report(Path(id): Path<u64>) -> Api {
    crate::agent::studio_report(id)
        .map(Json)
        .map_err(|_| bad("No saved agent report for this run"))
}
async fn agent_setup() -> Api {
    crate::agent::studio_setup().map(Json).map_err(bad)
}
async fn agent_doctor() -> Api {
    crate::agent::studio_doctor().await.map(Json).map_err(bad)
}
async fn agent_profile(Json(v): Json<Value>) -> Api {
    let name = v["name"]
        .as_str()
        .ok_or_else(|| bad("Missing profile name"))?;
    let profile = v.get("profile").cloned().unwrap_or(Value::Null);
    let name = name.to_owned();
    let replace = v["replace"].as_bool().unwrap_or(false);
    tokio::task::spawn_blocking(move || crate::agent::studio_save_profile(&name, replace, profile))
        .await
        .map_err(bad)?
        .map(Json)
        .map_err(bad)
}
async fn agent_profile_remove(Json(v): Json<Value>) -> Api {
    let name = v["name"]
        .as_str()
        .ok_or_else(|| bad("Missing profile name"))?;
    let name = name.to_owned();
    tokio::task::spawn_blocking(move || crate::agent::studio_remove_profile(&name))
        .await
        .map_err(bad)?
        .map(Json)
        .map_err(bad)
}
async fn agent_control(Json(v): Json<Value>) -> Api {
    let id = v["id"].as_u64().ok_or_else(|| bad("Missing run ID"))?;
    let action = v["action"]
        .as_str()
        .ok_or_else(|| bad("Missing control action"))?;
    crate::agent::studio_control(id, action)
        .await
        .map(Json)
        .map_err(bad)
}
async fn preview(State(s): App, Json(mut p): Json<Plan>) -> Api {
    Ok(Json(engine::prepare(&s.dir, &mut p).map_err(bad)?.0))
}
async fn start(State(s): App, Json(p): Json<Plan>) -> Api {
    let job = engine::begin(&s, now(), p).map_err(bad)?;
    let id = job.id;
    tokio::spawn(engine::execute(s, job));
    Ok(Json(json!({"id":id})))
}
async fn control(State(s): App, Json(v): Json<Value>) -> Api {
    engine::control(&s, &v).map(Json).map_err(bad)
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Cursor {
    id: u64,
    rows: usize,
    samples: usize,
}
fn read(s: &Studio, c: &mut Cursor) -> Value {
    let job = s.current.lock().unwrap().clone();
    let Some(job) = job else { return Value::Null };
    let full = c.id != job.id;
    if full {
        *c = Cursor {
            id: job.id,
            ..Default::default()
        };
    }
    let mut v = job.snapshot(c.rows, c.samples, full);
    if full
        && matches!(
            v["state"].as_str(),
            Some("completed" | "failed" | "stopped" | "limited")
        )
    {
        crate::experiment::annotate(&mut v, &job.p);
        v["energy"] = crate::sensors::energy(&v);
    }
    c.rows += v["rows"].as_array().unwrap().len();
    c.samples += v["samples"].as_array().unwrap().len();
    v
}
async fn active(State(s): App) -> Api {
    Ok(Json(read(&s, &mut Cursor::default())))
}
async fn events(State(s): App, Query(c): Query<Cursor>) -> impl IntoResponse {
    Sse::new(futures_util::stream::unfold(
        (s, c, false),
        |(s, mut c, delay)| async move {
            if delay {
                tokio::time::sleep(Duration::from_millis(450)).await
            }
            let value = read(&s, &mut c);
            Some((
                Ok::<_, Infallible>(Event::default().data(safe_json(&value))),
                (s, c, true),
            ))
        },
    ))
}
pub async fn serve(port: u16, data_dir: PathBuf, container: bool) -> anyhow::Result<()> {
    let state = engine::open(&data_dir, false)?;
    let bind = if container { "0.0.0.0" } else { "127.0.0.1" };
    let listener = tokio::net::TcpListener::bind((bind, port)).await?;
    let mut app = router(state);
    // Only a native Studio workspace may manage this machine's boot service.
    if !container {
        app = app.merge(
            crate::gateway::service::router(listener.local_addr()?.port())
                .layer(middleware::from_fn(guard)),
        );
    }
    if container {
        // Port publishing does not isolate the listener from other containers.
        // Protect every route, including assets and server-sent events.
        use base64::{Engine, engine::general_purpose::STANDARD};
        let mut bytes = [0u8; 24];
        getrandom::fill(&mut bytes)
            .map_err(|_| anyhow::anyhow!("System randomness unavailable"))?;
        let password = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
        let auth = format!(
            "Basic {}",
            STANDARD.encode(format!("inferbench:{password}"))
        );
        app = app.layer(middleware::from_fn(move |req: Request, next: Next| {
            let valid = req
                .headers()
                .get("authorization")
                .is_some_and(|h| h == auth.as_str());
            async move {
                if !valid {
                    return (
                        StatusCode::UNAUTHORIZED,
                        [
                            ("www-authenticate", "Basic realm=\"InferBench\""),
                            ("cache-control", "no-store"),
                        ],
                    )
                        .into_response();
                }
                next.run(req).await
            }
        }));
        println!("Container login: inferbench  Password: {password}");
    }
    println!(
        "InferBench dashboard http://127.0.0.1:{}/",
        listener.local_addr()?.port()
    );
    axum::serve(listener, app.into_make_service_with_connect_info::<std::net::SocketAddr>()).await?;
    Ok(())
}
pub fn router(state: Arc<Studio>) -> Router {
    let app = Router::new()
        .route("/", get(index))
        .route(
            "/app.js",
            get(|| async {
                (
                    [("content-type", "text/javascript; charset=utf-8")],
                    include_str!("../ui/dist/app.js"),
                )
            }),
        )
        .route(
            "/app.css",
            get(|| async {
                (
                    [("content-type", "text/css; charset=utf-8")],
                    include_str!("../ui/dist/app.css"),
                )
            }),
        )
        .route("/api/control", post(control))
        .route("/api/active", get(active))
        .route("/api/events", get(events));
    // An agent worker only displays the approved run. It cannot dispatch new jobs via HTTP.
    let app = if state.agent {
        app.route("/api/progress", get(progress))
    } else {
        app.route("/api/bootstrap", get(bootstrap))
            .route("/api/gateway", post(crate::gateway::studio))
            .route("/api/discover", post(discover))
            .route("/api/agent-history", post(agent_history))
            .route("/api/agent-report/{id}", get(agent_report))
            .route("/api/agent-setup", get(agent_setup))
            .route("/api/agent-doctor", post(agent_doctor))
            .route("/api/agent-profile", post(agent_profile))
            .route("/api/agent-profile-remove", post(agent_profile_remove))
            .route("/api/agent-control", post(agent_control))
            .route("/api/report/{id}", get(report))
            .route("/api/preview", post(preview))
            .route("/api/models", post(models))
            .route("/api/preset", post(preset))
            .route("/api/remove", post(remove))
            .route(
                "/api/tokenizer",
                post(tokenizer).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
            )
            .route("/api/run", post(start))
    };
    app.layer(DefaultBodyLimit::max(10 * 1024 * 1024))
        .layer(middleware::from_fn(guard))
        .with_state(state)
}

async fn index(State(s): App, RawQuery(query): RawQuery) -> Response {
    if s.agent
        && let Some(job) = s.current.lock().unwrap().as_ref()
    {
        let pinned = format!("run={}", job.id);
        if query.is_none() {
            return Redirect::temporary(&format!("/?{pinned}")).into_response();
        }
        if query.as_deref() != Some(&pinned) {
            return (
                StatusCode::NOT_FOUND,
                "This worker serves another run. Open the saved HTML report.",
            )
                .into_response();
        }
        *s.last_view.lock().unwrap() = std::time::Instant::now();
    }
    Html(include_str!("../ui/index.html")).into_response()
}

async fn progress(State(s): App) -> Api {
    *s.last_view.lock().unwrap() = std::time::Instant::now();
    let job = s
        .current
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| bad("Run not found"))?;
    let l = job.live.lock().unwrap();
    Ok(Json(
        json!({"id":job.id,"model":job.p.model,"state":l.state,"detail":l.detail,
        "elapsed":if l.elapsed>0.{l.elapsed}else{job.time()},"active":l.active,
        "attempts":l.rows.iter().filter(|r|r["phase"]!="drop").count(),"planned_attempts":job.preview["attempts"],
        "successful":l.rows.iter().filter(|r| r["phase"] == "measure" && r["status"]=="ok").count(),
        "measured":l.rows.iter().filter(|r| r["phase"] == "measure").count()}),
    ))
}
