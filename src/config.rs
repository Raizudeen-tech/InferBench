use std::{
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub name: String,
    pub seed: u64,
    pub target: Target,
    pub workload: Workload,
    pub load: Load,
    pub targets: Targets,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub protocol: String,
    pub base_url: String,
    pub model: String,
    pub api_key_env: Option<String>,
    #[serde(default = "yes")]
    pub include_usage: bool,
    #[serde(default)]
    pub logprobs: bool,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Workload {
    pub source: String,
    #[serde(skip_serializing)]
    pub path: Option<PathBuf>,
    pub input_tokens: Option<usize>,
    pub max_output_tokens: u32,
    /// Optional per-smoke override. Reports contain only the effective cap.
    #[serde(skip_serializing)]
    pub smoke_max_output_tokens: Option<u32>,
    pub enable_thinking: Option<bool>,
    #[serde(default)]
    pub save_responses: bool,
    pub temperature: f64,
    pub stream: bool,
    pub prefix: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Load {
    pub mode: String,
    pub levels: Vec<usize>,
    pub warmup_per_level: usize,
    pub requests_per_level: usize,
    pub timeout_seconds: u64,
    pub retries: u32,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Targets {
    pub ttft_ms: u32,
    pub tpot_ms: u32,
}

impl Config {
    /// Normalize once after CLI overrides so the payload, report and printed ID agree.
    pub fn normalize_target(&mut self) -> Result<()> {
        let target = &mut self.target;
        let id = target.model.trim();
        if id != target.model {
            eprintln!("Removed surrounding whitespace from the model ID.");
            target.model = id.to_owned();
        }
        ensure!(
            !target.model.chars().any(char::is_control),
            "model ID contains a line break or control character"
        );
        let base = target.base_url.trim().trim_end_matches('/');
        target.base_url = base
            .strip_suffix("/chat/completions")
            .unwrap_or(base)
            .to_owned();
        Ok(())
    }

    pub fn read(path: &Path) -> Result<Self> {
        let text =
            fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        let mut cfg: Self = toml::from_str(&text)?;
        if let Some(p) = &mut cfg.workload.path {
            *p = path.parent().unwrap_or(Path::new(".")).join(&*p);
        }
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<Url> {
        let t = &self.target;
        let w = &self.workload;
        let l = &self.load;
        ensure!(
            t.protocol == "openai-chat" && w.stream,
            "only streaming openai-chat is supported"
        );
        for name in [&self.name, &t.model] {
            ensure!(
                !name.trim().is_empty() && name.encode_utf16().count() <= 128,
                "model and workload names must have 1–128 characters"
            );
        }
        let url = Url::parse(&t.base_url)?;
        ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "base_url must be HTTP(S) without credentials, query or fragment"
        );
        ensure!(
            w.max_output_tokens > 0 && (0.0..=2.0).contains(&w.temperature),
            "invalid output cap or temperature"
        );
        match w.source.as_str() {
            "synthetic" => ensure!(
                matches!(w.input_tokens, Some(1..=1_000_000))
                    && w.prefix.as_deref() == Some("unique")
                    && w.path.is_none(),
                "synthetic needs input_tokens (1–1000000) and prefix = \"unique\""
            ),
            "jsonl" => ensure!(
                w.path.is_some() && w.input_tokens.is_none() && w.prefix.is_none(),
                "jsonl needs a path instead of input_tokens and prefix"
            ),
            _ => anyhow::bail!("source must be synthetic or jsonl"),
        }
        ensure!(
            l.mode == "concurrency" && l.retries == 0,
            "use mode = \"concurrency\" and retries = 0"
        );
        ensure!(
            (1..=64).contains(&l.levels.len())
                && l.levels.windows(2).all(|p| p[0] < p[1])
                && l.levels.iter().all(|&n| n > 0 && n <= l.requests_per_level),
            "levels must be 1–64 increasing positive values, each <= requests_per_level"
        );
        ensure!(
            (1..=86400).contains(&l.timeout_seconds)
                && l.requests_per_level <= 1_000_000
                && l.warmup_per_level <= 1_000_000,
            "timeout must be 1–86400 seconds, and each phase supports up to 1000000 requests per level"
        );
        ensure!(
            self.targets.ttft_ms > 0 && self.targets.tpot_ms > 0,
            "latency targets must be positive"
        );
        ensure!(
            !w.save_responses || l.levels.len() * l.requests_per_level <= 4000,
            "Use up to 4,000 measured requests with response saving enabled"
        );
        Ok(Url::parse(&format!(
            "{}/chat/completions",
            url.as_str().trim_end_matches('/')
        ))?)
    }

    pub fn describe(&self) {
        let l = &self.load;
        let measured = l.levels.len() * l.requests_per_level;
        let warm = l.levels.len() * l.warmup_per_level;
        println!(
            "{} | {} | {} | concurrency {:?}",
            self.name, self.target.model, self.target.base_url, l.levels
        );
        println!(
            "{measured} measured + {warm} warm-up requests | up to {} output tokens",
            (measured + warm) as u64 * u64::from(self.workload.max_output_tokens)
        );
        if let Some(n) = self.workload.input_tokens {
            println!("Synthetic input target: {n} tokens per request (approximate)");
        }
        println!(
            "Thinking: {} | Save visible responses: {}",
            match self.workload.enable_thinking {
                Some(true) => "on",
                Some(false) => "off",
                None => "provider default",
            },
            self.workload.save_responses
        );
    }

    pub fn prompts(&self) -> Result<Vec<String>> {
        if let Some(path) = &self.workload.path {
            #[derive(Deserialize)]
            struct Row {
                prompt: String,
            }
            let file =
                fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
            let mut prompts = Vec::new();
            for (i, line) in file.lines().enumerate() {
                if line.trim().is_empty() {
                    continue;
                }
                let row: Row = serde_json::from_str(line)
                    .with_context(|| format!("invalid JSONL line {}", i + 1))?;
                ensure!(!row.prompt.is_empty(), "empty prompt on line {}", i + 1);
                prompts.push(row.prompt);
            }
            ensure!(!prompts.is_empty(), "no JSONL prompts");
            return Ok(prompts);
        }
        Ok(Vec::new())
    }

    pub fn payload(&self, prompts: &[String], index: usize) -> Vec<u8> {
        let w = &self.workload;
        let prompt = if prompts.is_empty() {
            // Word units approximate the synthetic length. Only provider usage is reported.
            let id = self
                .seed
                .wrapping_add(index as u64)
                .wrapping_mul(0x9e3779b97f4a7c15);
            let mut text = format!("{id:x} Describe a journey through these places:");
            let words = [
                "woods", "town", "city", "sea", "lake", "field", "park", "river", "hill", "valley",
            ];
            let mut state = id;
            for _ in 12..w.input_tokens.unwrap() {
                state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
                text.push(' ');
                text.push_str(words[((state >> 32) % 10) as usize]);
            }
            text
        } else {
            prompts[index % prompts.len()].clone()
        };
        let mut body = json!({
            "model":self.target.model, "stream":true,
            "messages":[{"role":"user","content":prompt}],
            "temperature":w.temperature, "max_tokens":w.max_output_tokens
        });
        if let Some(enabled) = w.enable_thinking {
            body["chat_template_kwargs"] = json!({"enable_thinking":enabled});
        }
        if self.target.include_usage {
            body["stream_options"] = json!({"include_usage":true});
        }
        if self.target.logprobs {
            body["logprobs"] = json!(true);
        }
        serde_json::to_vec(&body).expect("validated request")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn example() -> Config {
        toml::from_str(include_str!("../examples/chat.toml")).unwrap()
    }

    #[test]
    fn reproducible_synthetic_requests() {
        let cfg = example();
        assert_eq!(cfg.validate().unwrap().path(), "/v1/chat/completions");
        assert_eq!(cfg.payload(&[], 0), cfg.payload(&[], 0));
        assert_ne!(cfg.payload(&[], 0), cfg.payload(&[], 1));
        let message: serde_json::Value = serde_json::from_slice(&cfg.payload(&[], 0)).unwrap();
        assert_eq!(message["stream_options"]["include_usage"], true);
        assert!(message.get("logprobs").is_none());
    }

    #[test]
    fn normalizes_pasted_model_and_endpoint_only_at_the_edges() {
        let mut cfg = example();
        cfg.target.model = "  fixture-model\r\n".into();
        cfg.target.base_url = " http://localhost:8000/custom/v1/chat/completions/ \n".into();
        cfg.normalize_target().unwrap();
        assert_eq!(
            cfg.validate().unwrap().path(),
            "/custom/v1/chat/completions"
        );
        let body: serde_json::Value = serde_json::from_slice(&cfg.payload(&[], 0)).unwrap();
        assert_eq!(body["model"], "fixture-model");
        cfg.target.model = "fixture\nmodel".into();
        assert!(cfg.normalize_target().is_err());
        cfg.target.model = " \r\n".into();
        cfg.normalize_target().unwrap();
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn rejects_invalid_load_and_credentials_in_url() {
        let mut cfg = example();
        for levels in [vec![], vec![0], vec![1, 1], vec![4, 2], vec![101]] {
            cfg.load.levels = levels;
            assert!(cfg.validate().is_err());
        }
        cfg.load.levels = vec![1];
        cfg.target.base_url = "https://user:secret@example.com".into();
        assert!(cfg.validate().is_err());
    }
}
