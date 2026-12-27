//! Fixed, same-origin controls. Never taken from dataset rows or agent settings.
use crate::lab::Job;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct Hooks {
    pub ready_seconds: u64,
    pub reset_cache: bool,
    pub profiler: bool,
}

impl Job {
    async fn control_server(&self, path: &str, timeout: Duration) -> bool {
        let mut url = self.p.url().expect("validated URL");
        url.set_path(path);
        let request = if path == "/health" {
            self.client.get(url)
        } else {
            self.client.post(url)
        };
        request
            .timeout(timeout)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    }
    pub(crate) async fn prepare_server(&self) -> Result<bool, &'static str> {
        let hooks = &self.p.hooks;
        if hooks.ready_seconds > 0 {
            let deadline = Instant::now() + Duration::from_secs(hooks.ready_seconds);
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Err("Server readiness timed out");
                }
                if !self.wait(0.).await {
                    return Ok(false);
                }
                if self
                    .control_server("/health", left.min(Duration::from_secs(2)))
                    .await
                {
                    break;
                }
                if !self.wait(0.25).await {
                    return Ok(false);
                }
            }
        }
        if hooks.reset_cache
            && self.wait(0.).await
            && !self
                .control_server("/reset_prefix_cache", Duration::from_secs(10))
                .await
        {
            return Err("Server cache reset failed");
        }
        if hooks.profiler && self.wait(0.).await {
            if !self
                .control_server("/start_profile", Duration::from_secs(10))
                .await
            {
                return Err("Server profiler start failed");
            }
            return Ok(true);
        }
        Ok(false)
    }
    pub(crate) async fn finish_server(&self) -> bool {
        self.control_server("/stop_profile", Duration::from_secs(10))
            .await
    }
}
