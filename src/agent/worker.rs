use super::{Fault, Store, failure, policy, summary};
use crate::{engine, output, server};
use anyhow::{Context, Result, ensure};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File},
    io::Write,
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::TcpListener,
    process::Command,
    time::{sleep, timeout},
};

// Windows can otherwise inherit the caller's pipes *in addition to* the child's
// redirected stdio. A client reading until EOF would block until the worker exits.
#[cfg(windows)]
fn isolate_pipes() -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{
        Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation},
        Storage::FileSystem::{FILE_TYPE_PIPE, GetFileType},
    };
    for handle in [
        std::io::stdin().as_raw_handle(),
        std::io::stdout().as_raw_handle(),
        std::io::stderr().as_raw_handle(),
    ] {
        // SAFETY: these borrowed process handles stay open. Only the pipe
        // inheritance flag changes, never the stream or its ownership.
        unsafe {
            if GetFileType(handle) == FILE_TYPE_PIPE
                && SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) == 0
            {
                return Err(std::io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

fn valid(token: &str) -> Result<()> {
    ensure!(
        token.len() == 32 && token.bytes().all(|n| n.is_ascii_hexdigit()),
        "Invalid preview ID"
    );
    Ok(())
}

impl Store {
    fn worker_lock(&self) -> Result<File> {
        Ok(File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.home.join("worker.lock"))?)
    }

    // The OS releases this exclusive lock on worker exit, including a crash.
    // A failed HTTP probe alone is never evidence that dispatch stopped.
    pub(super) fn recover_if_idle(&self) -> Result<()> {
        let pending: bool = self.studio.db.lock().unwrap().query_row(
            "select exists(select 1 from agent_jobs where result is null)",
            [],
            |r| r.get(0),
        )?;
        if pending {
            let lock = self.worker_lock()?;
            match lock.try_lock() {
                Ok(()) => self.recover_pending()?,
                Err(std::fs::TryLockError::WouldBlock) => {}
                Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
            }
        }
        Ok(())
    }

    // Called with the worker lock held. Never replay requests, even if the
    // original preview is still valid. A completed snapshot can be re-exported.
    fn recover_pending(&self) -> Result<()> {
        let ids = {
            let db = self.studio.db.lock().unwrap();
            let mut stmt = db.prepare("select id from agent_jobs where result is null")?;
            stmt.query_map([], |r| r.get::<_, u64>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for id in ids {
            let raw: Option<String> = self
                .studio
                .db
                .lock()
                .unwrap()
                .query_row("select data from runs where id=?1", [id], |r| r.get(0))
                .optional()?;
            let result = if let Some(raw) = raw {
                let mut result = self.export(id, &serde_json::from_str(&raw)?, Some(raw))?;
                result["recovered"] = json!(true);
                result
            } else {
                json!({"id":id,"ready":true,"state":"interrupted","summary":null,
                    "detail":"The worker exited before saving a report. Upstream requests may have completed.",
                    "recovery":{"code":"worker_interrupted","hint":"Verify any usage with the provider. Only preview a new run if the user requests a retry."}})
            };
            self.studio.db.lock().unwrap().execute(
                "update agent_jobs set port=0,result=?1 where id=?2 and result is null",
                params![result.to_string(), id],
            )?;
        }
        Ok(())
    }

    fn export(&self, id: u64, data: &Value, snapshot: Option<String>) -> Result<Value> {
        let mut result = summary::summarize(data);
        result["ready"] = json!(true);
        let dir = self.home.join("reports").join(id.to_string());
        // Keep the exact stored bytes during recovery, including float formatting.
        let recovering = snapshot.is_some();
        let raw = match snapshot {
            Some(raw) => raw,
            None => serde_json::to_string(data)?,
        };
        let mut errors = vec![];
        for (format, body) in [("html", output::studio_dashboard(&raw)), ("json", raw)] {
            let path = dir.join(format!("report.{format}"));
            let saved =
                File::create_new(&path).and_then(|mut file| file.write_all(body.as_bytes()));
            match saved {
                Ok(()) => result["artifacts"][format] = json!(path),
                Err(e)
                    if recovering
                        && e.kind() == std::io::ErrorKind::AlreadyExists
                        && fs::read(&path).is_ok_and(|bytes| bytes == body.as_bytes()) =>
                {
                    result["artifacts"][format] = json!(path)
                }
                Err(e) => errors.push(format!("{format}: {e}")),
            }
        }
        if !errors.is_empty() {
            result["export_errors"] = json!(errors);
        }
        Ok(result)
    }

    pub fn preview(&self, spec: policy::Benchmark) -> Result<Value> {
        let (p, mut v, hash) = policy::resolve(&self.home, &self.studio, &spec, false)?;
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("No random source"))?;
        let id = format!("{:032x}", u128::from_le_bytes(bytes));
        let db = self.studio.db.lock().unwrap();
        db.execute(
            "delete from agent_previews where expires<?1",
            [engine::now()],
        )?;
        let expires = engine::now() + 900_000;
        db.execute(
            "insert into agent_previews values(?1,?2,?3,?4)",
            params![id, serde_json::to_string(&spec)?, hash, expires],
        )?;
        v["preview_id"] = json!(id);
        v["expires_ms"] = json!(expires);
        v["plan"] = json!(p.public());
        Ok(v)
    }

    fn previous(&self, token: &str) -> Result<Option<u64>> {
        Ok(self
            .studio
            .db
            .lock()
            .unwrap()
            .query_row("select id from agent_jobs where token=?1", [token], |r| {
                r.get(0)
            })
            .optional()?)
    }
    pub async fn launch(&self, token: String) -> Result<Value> {
        valid(&token).context(Fault::PreviewInvalid)?;
        if let Some(id) = self.previous(&token)? {
            return self.status(id).await;
        }
        let mut cmd = Command::new(env::current_exe()?);
        cmd.arg("__worker")
            .arg(&token)
            .current_dir(&self.home)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(false);
        #[cfg(windows)]
        {
            isolate_pipes()?;
            cmd.creation_flags(0x00000008 | 0x00000200); // detached, separate process group
        }
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd.spawn()?;
        let stdout = child.stdout.take().unwrap();
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
        let line = timeout(
            Duration::from_secs(15),
            BufReader::new(stdout).lines().next_line(),
        )
        .await
        .context("Worker startup timed out. Retry with the same preview_id")
        .context(Fault::WorkerUnavailable)??
        .context("Worker stopped before startup")
        .context(Fault::WorkerUnavailable)?;
        let ack: Value = serde_json::from_str(&line)?;
        if let Some(err) = ack["error"]["message"].as_str() {
            if let Some(id) = self.previous(&token)? {
                return self.status(id).await;
            }
            let fault: Fault = serde_json::from_value(ack["error"]["code"].clone())?;
            return Err(anyhow::anyhow!("{}", err)).context(fault);
        }
        Ok(ack)
    }
    fn lookup(&self, id: u64) -> Result<(u16, Option<String>)> {
        self.studio
            .db
            .lock()
            .unwrap()
            .query_row(
                "select port,result from agent_jobs where id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .context("Unknown run ID")
            .context(Fault::RunUnavailable)
    }
    pub async fn history(&self) -> Result<Value> {
        let mut runs = self.history_rows()?;
        for row in &mut runs {
            if row["ready"] == false
                && let Some(id) = row["id"].as_u64()
            {
                if let Ok(mut current) = self.status(id).await {
                    current["report_available"] = row["report_available"].clone();
                    *row = current;
                } else {
                    row["state"] = json!("unavailable");
                }
            }
        }
        Ok(json!({"runs":runs}))
    }
    fn history_rows(&self) -> Result<Vec<Value>> {
        let db = self.studio.db.lock().unwrap();
        let mut stmt=db.prepare("select a.id,r.meta,a.result is not null,case when r.meta is null then a.result end from agent_jobs a left join runs r on a.id=r.id order by a.id desc limit 100")?;
        let mut runs = vec![];
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: u64 = row.get(0)?;
            let stored = row.get::<_, Option<String>>(1)?;
            let available = stored.is_some();
            let mut meta = match stored.or(row.get::<_, Option<String>>(3)?) {
                Some(data) => serde_json::from_str(&data)?,
                None => json!({"id":id,"state":"pending"}),
            };
            meta["ready"] = json!(row.get::<_, bool>(2)?);
            meta["report_available"] = json!(available);
            runs.push(meta);
        }
        Ok(runs)
    }
    pub fn report(&self, id: u64) -> Result<Value> {
        let data: String = self
            .studio
            .db
            .lock()
            .unwrap()
            .query_row(
                "select data from runs join agent_jobs using(id) where id=?1",
                [id],
                |r| r.get(0),
            )
            .context("No completed report for this run")
            .context(Fault::RunUnavailable)?;
        Ok(serde_json::from_str(&data)?)
    }
    pub async fn status(&self, id: u64) -> Result<Value> {
        let (port, result) = self.lookup(id)?;
        if let Some(data) = result {
            let mut v: Value = serde_json::from_str(&data)?;
            // Summaries saved before the timing fixes can disagree with Studio.
            // Refresh those metrics from the original observations, retaining exports.
            if v.get("insights").is_none()
                && v["summary"].is_object()
                && let Ok(report) = self.report(id)
            {
                let updated = summary::summarize(&report);
                for key in ["summary", "groups", "insights"] {
                    v[key] = updated[key].clone();
                }
            }
            if port != 0 && progress(port, id).await.is_ok() {
                v["dashboard_url"] = json!(link(port, id));
            }
            return Ok(v);
        }
        let mut v = match progress(port, id).await {
            Ok(v) => v,
            Err(e) => {
                self.recover_if_idle()?;
                if let (_, Some(saved)) = self.lookup(id)? {
                    return Ok(serde_json::from_str(&saved)?);
                }
                return Err(e)
                    .context("Worker not responding. Check this run again.")
                    .context(Fault::WorkerUnavailable);
            }
        };
        v["ready"] = json!(false);
        v["dashboard_url"] = json!(link(port, id));
        Ok(v)
    }
    pub async fn control(&self, id: u64, action: &str) -> Result<Value> {
        let (port, result) = self.lookup(id)?;
        if result.is_some() || !matches!(action, "pause" | "resume" | "stop") {
            return Err(anyhow::anyhow!("Run already finished or invalid action"))
                .context(Fault::InvalidControl);
        }
        progress(port, id).await.context(Fault::WorkerUnavailable)?;
        let response = client()?
            .post(format!("http://127.0.0.1:{port}/api/control"))
            .header("x-inferbench", "1")
            .json(&json!({"id":id,"action":action}))
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(anyhow::anyhow!(
                "Invalid action or run state changed. Refresh get_run"
            ))
            .context(Fault::InvalidControl);
        }
        Ok(response.json().await?)
    }
}

fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()?)
}
fn link(port: u16, id: u64) -> String {
    format!("http://127.0.0.1:{port}/?run={id}")
}
async fn progress(port: u16, id: u64) -> Result<Value> {
    let v: Value = client()?
        .get(format!("http://127.0.0.1:{port}/api/progress"))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    ensure!(v["id"] == id, "Wrong worker");
    Ok(v)
}

fn announce(v: Value) {
    // A disconnected launcher must not interrupt an approved job.
    let _ = writeln!(std::io::stdout().lock(), "{v}");
}
pub async fn run(token: String) {
    if let Err(err) = work(&token).await {
        announce(json!({"error":failure(&err)}));
    }
}

async fn work(token: &str) -> Result<()> {
    valid(token)?;
    let store = Store::open()?;
    let lock = store.worker_lock()?;
    lock.try_lock()
        .context("A benchmark is already running. Use list_runs to reconnect")
        .context(Fault::RunBusy)?;
    store.recover_pending()?;
    ensure!(
        store.previous(token)?.is_none(),
        "Preview was already started"
    );
    let s = &store.studio;
    let (spec, hash): (String, String) =
        s.db.lock()
            .unwrap()
            .query_row(
                "select spec,hash from agent_previews where token=?1 and expires>=?2",
                params![token, engine::now()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .context("Unknown or expired preview. Preview the benchmark again")
            .context(Fault::PreviewInvalid)?;
    let (plan, _, current) = policy::resolve(&store.home, s, &serde_json::from_str(&spec)?, true)?;
    if hash != current {
        return Err(anyhow::anyhow!(
            "Profile or settings changed. Preview again"
        ))
        .context(Fault::PreviewInvalid);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    let id = engine::now();
    let job = engine::begin(s, id, plan)?;
    let dir = store.home.join("reports").join(id.to_string());
    fs::create_dir_all(store.home.join("reports"))?;
    fs::create_dir(&dir)?;
    s.db.lock().unwrap().execute(
        "insert into agent_jobs(id,token,port) values(?1,?2,?3)",
        params![id, token, port],
    )?;
    let router = server::router(s.clone());
    let http = tokio::spawn(async move { axum::serve(listener, router).await });
    announce(json!({"id":id,"dashboard_url":link(port,id),"state":"running","ready":false}));
    let data = engine::execute(s.clone(), job).await;
    let result = store.export(id, &data, None)?;
    s.db.lock().unwrap().execute(
        "update agent_jobs set result=?1 where id=?2",
        params![result.to_string(), id],
    )?;
    drop(lock);
    drop(data);
    let idle = env::var("INFERBENCH_IDLE_SECONDS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(600)
        .min(86400);
    let idle = Duration::from_secs(idle);
    *s.last_view.lock().unwrap() = std::time::Instant::now();
    loop {
        let remaining = idle.saturating_sub(s.last_view.lock().unwrap().elapsed());
        if remaining.is_zero() {
            break;
        }
        sleep(remaining).await;
    }
    s.db.lock()
        .unwrap()
        .execute("update agent_jobs set port=0 where id=?1", [id])?;
    http.abort();
    Ok(())
}
