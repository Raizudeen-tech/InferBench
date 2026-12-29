//! Only user-approved profiles can bind credentials, prices or larger workloads.
use super::Fault;
use crate::{
    engine::{self, Studio},
    plan::{Plan, Price, url_for},
};
use anyhow::{Context, Result, bail, ensure};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, env, fs, path::Path};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Profile {
    pub(crate) base_url: String,
    pub(crate) provider: String,
    pub(crate) models: Vec<String>,
    pub(crate) api_key_env: Option<String>,
    pub(crate) max_attempts: usize,
    pub(crate) max_concurrency: usize,
    pub(crate) max_tokens: u64,
    #[serde(default)]
    pub(crate) max_spend_usd: f64,
    #[serde(default)]
    pub(crate) prices: Price,
    #[serde(default)]
    pub(crate) monitor: bool,
}

#[derive(Deserialize, Serialize, JsonSchema, Default)]
#[serde(deny_unknown_fields)]
pub struct Target {
    /// Approved profile name. Omit base_url and provider when using a profile.
    profile: Option<String>,
    /// Local server, e.g. http://127.0.0.1:11434. Remote endpoints require a profile.
    base_url: Option<String>,
    /// Ollama or OpenAI compatible (default).
    #[schemars(schema_with = "provider_schema")]
    provider: Option<String>,
}
fn provider_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({"type":"string","enum":["OpenAI compatible","Ollama"]})
}
fn recipe_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    let names: Vec<_> = engine::recipes()
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    schemars::json_schema!({"type":"string","enum":names})
}
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Benchmark {
    #[serde(default)]
    target: Target,
    pub model: String,
    /// Defaults to a one-request smoke test. Other recipes require an approved profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "recipe_schema")]
    pub recipe: Option<String>,
    /// Optional per-run overrides applied after expanding the recipe.
    #[serde(default)]
    #[schemars(schema_with = "settings_schema")]
    settings: BTreeMap<String, Value>,
}

fn profiles(home: &Path) -> Result<BTreeMap<String, Profile>> {
    let path = home.join("profiles.toml");
    let file = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(e.into()),
    };
    // TOML diagnostics include source lines. Do not echo a malformed secret.
    let profiles: BTreeMap<String, Profile> = toml::from_str(&file).map_err(|e| {
        anyhow::anyhow!(
            "Invalid profiles.toml near byte {}",
            e.span().map_or(0, |s| s.start)
        )
    })?;
    for p in profiles.values() {
        url_for(&p.base_url)?;
        ensure!(
            !p.models.is_empty() && p.max_attempts > 0 && p.max_tokens > 0 && p.max_concurrency > 0,
            "Profiles need allowed models and positive limits"
        );
        ensure!(
            p.max_spend_usd.is_finite() && p.max_spend_usd >= 0.,
            "Invalid spending limit"
        );
    }
    Ok(profiles)
}
pub fn list(home: &Path) -> Result<Value> {
    Ok(
        json!({"profiles":profiles(home)?,"path":home.join("profiles.toml"),"local_default":"One unauthenticated Quick chat request on loopback"}),
    )
}

fn validate_profile_name(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name.len() <= 64
            && name.as_bytes()[0].is_ascii_alphanumeric()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "Profile name must be 1-64 characters using letters, numbers, '-' or '_', starting with a letter or number."
    );
    Ok(())
}

fn validate_env_name(name: &str) -> Result<()> {
    let bytes = name.as_bytes();
    ensure!(
        !bytes.is_empty()
            && bytes.len() <= 128
            && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
            && bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || *b == b'_'),
        "Environment variable name must use only letters, digits, and underscores (never paste the secret value)."
    );
    Ok(())
}

fn validate_profile(p: &mut Profile) -> Result<()> {
    p.base_url = p.base_url.trim().to_string();
    url_for(&p.base_url)?;
    ensure!(
        matches!(p.provider.as_str(), "OpenAI compatible" | "Ollama"),
        "Provider must be 'OpenAI compatible' or 'Ollama'."
    );
    let mut cleaned = Vec::with_capacity(p.models.len());
    for m in &p.models {
        let trimmed = m.trim();
        if trimmed.is_empty() {
            continue;
        }
        ensure!(
            trimmed.len() <= 256 && !trimmed.bytes().any(|b| b < 0x20 || b == 0x7f),
            "Model IDs must be up to 256 bytes without control characters."
        );
        if !cleaned.iter().any(|existing: &String| existing == trimmed) {
            cleaned.push(trimmed.to_string());
        }
    }
    ensure!(!cleaned.is_empty(), "Add at least one allowed model ID.");
    p.models = cleaned;
    if let Some(var) = &mut p.api_key_env {
        let trimmed = var.trim().to_string();
        if trimmed.is_empty() {
            p.api_key_env = None;
        } else {
            validate_env_name(&trimmed)?;
            *var = trimmed;
        }
    }
    ensure!(
        p.max_attempts > 0 && p.max_attempts <= 100_000,
        "Max attempts must be between 1 and 100,000."
    );
    ensure!(
        p.max_concurrency > 0 && p.max_concurrency <= 256,
        "Max concurrency must be between 1 and 256."
    );
    ensure!(
        p.max_tokens > 0 && p.max_tokens <= 100_000_000_000,
        "Max tokens must be a positive number."
    );
    p.prices.validate_spend(p.max_spend_usd)
}

// Keep the lock on a stable sibling file because writes replace profiles.toml.
fn lock_profiles(home: &Path) -> Result<fs::File> {
    let mut dir = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    dir.recursive(true).create(home)?;
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(home.join(".profiles.lock"))?;
    lock.lock()?;
    Ok(lock)
}

fn write_profiles(home: &Path, map: &BTreeMap<String, Profile>) -> Result<()> {
    let content = toml::to_string_pretty(map).context("Failed to serialize profiles.toml")?;
    let target = home.join("profiles.toml");
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("No random source"))?;
    let temp = home.join(format!(".profiles.{:016x}.tmp", u64::from_le_bytes(bytes)));
    {
        use std::io::Write;
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&temp)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
    }
    if let Err(e) = fs::rename(&temp, &target) {
        let _ = fs::remove_file(&temp);
        return Err(e.into());
    }
    Ok(())
}

pub(crate) fn save_profile(
    home: &Path,
    name: &str,
    replace: bool,
    mut profile: Profile,
) -> Result<Value> {
    let name = name.trim();
    validate_profile_name(name)?;
    validate_profile(&mut profile)?;
    let _lock = lock_profiles(home)?;
    let mut map = profiles(home)?;
    if replace {
        ensure!(
            map.contains_key(name),
            "Profile no longer exists. Refresh and try again."
        );
    } else {
        ensure!(
            !map.contains_key(name),
            "Profile already exists. Edit it or choose another name."
        );
    }
    map.insert(name.to_string(), profile);
    write_profiles(home, &map)?;
    setup_info(home)
}

pub(crate) fn remove_profile(home: &Path, name: &str) -> Result<Value> {
    let name = name.trim();
    validate_profile_name(name)?;
    let _lock = lock_profiles(home)?;
    let mut map = profiles(home)?;
    ensure!(map.remove(name).is_some(), "Profile not found.");
    write_profiles(home, &map)?;
    setup_info(home)
}

pub(crate) fn setup_info(home: &Path) -> Result<Value> {
    let (map, profiles_error) = match profiles(home) {
        Ok(m) => (m, None),
        Err(e) => (BTreeMap::new(), Some(e.to_string())),
    };
    let mut env_status = BTreeMap::new();
    for (name, p) in &map {
        if let Some(var) = &p.api_key_env {
            let present = env::var(var).ok().is_some_and(|v| !v.trim().is_empty());
            env_status.insert(
                name.clone(),
                json!({"api_key_env": var, "present": present}),
            );
        }
    }
    let exe = env::current_exe().ok();
    Ok(json!({
        "exe": exe,
        "home": home,
        "profiles_path": home.join("profiles.toml"),
        "profiles": map,
        "profiles_error": profiles_error,
        "env_status": env_status,
        "platform": env::consts::OS,
        "local_default": "One unauthenticated Quick chat request on loopback"
    }))
}

impl Target {
    fn resolve(&self, home: &Path) -> Result<Profile> {
        if let Some(name) = &self.profile {
            ensure!(
                self.base_url.is_none() && self.provider.is_none(),
                "A profile fixes both provider and endpoint"
            );
            return profiles(home)?
                .remove(name)
                .context("Unknown profile. Use list_profiles and set up a user-approved profile in profiles.toml");
        }
        let provider = self.provider.as_deref().unwrap_or("OpenAI compatible");
        let ollama = provider == "Ollama";
        ensure!(
            ollama || provider == "OpenAI compatible",
            "Choose Ollama or OpenAI compatible"
        );
        let mut url = url_for(self.base_url.as_deref().unwrap_or(if ollama {
            "http://127.0.0.1:11434"
        } else {
            "http://127.0.0.1:8000/v1"
        }))?;
        if url.host_str() == Some("localhost") {
            url.set_host(Some("127.0.0.1"))?;
        }
        ensure!(
            matches!(url.host_str(), Some("127.0.0.1" | "[::1]")),
            "Remote destinations require an approved profile"
        );
        let path = url.path().trim_end_matches('/');
        ensure!(
            if ollama {
                matches!(path, "" | "/api" | "/api/chat")
            } else {
                matches!(
                    path,
                    "" | "/v1" | "/v1/chat/completions" | "/chat/completions"
                )
            },
            "Custom routes require an approved profile"
        );
        Ok(Profile {
            base_url: url.to_string(),
            provider: provider.into(),
            models: vec![],
            api_key_env: None,
            max_attempts: 1,
            max_concurrency: 1,
            // Allow one 512-token smoke prompt, chat formatting and the completion.
            max_tokens: (engine::DEFAULT_MAX_OUTPUT + 1024) as u64,
            max_spend_usd: 0.,
            prices: Price::default(),
            monitor: false,
        })
    }
}

fn key(p: &Profile) -> Result<String> {
    match &p.api_key_env {
        Some(var) => env::var(var)
            .ok()
            .filter(|k| !k.trim().is_empty())
            .context("The profile's API key environment variable is missing or empty"),
        None => Ok(String::new()),
    }
}
pub async fn models(home: &Path, target: Target) -> Result<Value> {
    let profile = target.resolve(home).context(Fault::ProfileRequired)?;
    let p = Plan {
        key: key(&profile).context(Fault::MissingCredential)?,
        base_url: profile.base_url,
        provider: profile.provider,
        ..Plan::default()
    };
    let mut ids = engine::models(&p).await.context(Fault::DiscoveryFailed)?;
    let models = ids.as_array_mut().unwrap();
    models.retain(|v| {
        v.as_str()
            .is_some_and(|m| profile.models.is_empty() || profile.models.iter().any(|a| a == m))
    });
    let total = models.len();
    models.truncate(100);
    Ok(json!({"models":ids,"total":total}))
}

// Keep the agent input deliberately narrower than the interactive editor. No arbitrary
// URLs, secrets, free-form provider payloads, prompts, or output paths enter a preview.
// Declare overrides once for both the MCP schema and the CLI allowlist.
// Applying fields individually preserves the distinction between omitted and null.
macro_rules! settings {
    ($($field:ident : $ty:ty => $info:tt),+ $(,)?) => {
        fn settings_schema(generator: &mut schemars::SchemaGenerator) -> schemars::Schema {
            let mut props = json!({});
            $(
                let mut schema = json!(generator.subschema_for::<$ty>());
                schema.as_object_mut().unwrap().extend(json!($info).as_object().unwrap().clone());
                props[stringify!($field)] = schema;
            )+
            schemars::json_schema!({"type":"object","properties":props,"additionalProperties":false})
        }

        fn apply(p:&mut Plan, key:&str, value:&Value) -> Result<()> {
            match key {
                $(stringify!($field) => {
                    let info = json!($info);
                    if let Some(allowed) = info["enum"].as_array() {
                        ensure!(allowed.contains(value), "settings.{key} must be one of {}",info["enum"]);
                    }
                    p.$field=serde_json::from_value::<$ty>(value.clone())
                        .with_context(||format!("Invalid settings.{key}. {}",info["description"].as_str().unwrap_or("Check its type in the tool schema.")))?;
                })+
                _ => bail!("Unsupported setting. Allowed settings are {}", [$(stringify!($field)),+].join(", ")),
            }
            Ok(())
        }
    }
}
settings! {
    experiment: crate::experiment::ExperimentPlan => {},
    traffic: crate::traffic::TrafficSpec => {},
    mode: String => {"enum":["unique","sweep","progressive","generated","retention","identical","shared","mutate","expiry","pressure","parallel"]},
    lengths: Vec<usize> => {"description":"Input token targets, e.g. [512] or [100000,200000]. Leave room for formatting and completion.","minItems":1,"maxItems":64,"items":{"type":"integer","minimum":1,"maximum":2000000}},
    levels: Vec<usize> => {"description":"Concurrency levels, e.g. [1,2,4].","minItems":1,"maxItems":64,"items":{"type":"integer","minimum":1,"maximum":256}},
    requests: usize => {"description":"Requests or conversations per group.","minimum":1,"maximum":10000},
    warmup: usize => {"description":"Warm-ups per group.","maximum":1000},
    timeout: u64 => {"description":"Request timeout in seconds.","minimum":1,"maximum":3600},
    retries: usize => {"maximum":5},
    duration: u64 => {"description":"Seconds, zero disables.","maximum":86400},
    load: String => {"enum":["concurrency","rate","ramp","burst","soak","stress"]},
    rps: f64 => {"minimum":0.01,"maximum":10000},
    ramp: u64 => {"description":"Ramp duration in seconds.","maximum":86400},
    burst: usize => {"minimum":1,"maximum":10000},
    interval: f64 => {"description":"Seconds between bursts.","minimum":0.01,"maximum":3600},
    target_output: Option<usize> => {"description":"Desired visible reply length. Null disables length instructions.","minimum":1},
    max_output: Option<usize> => {"description":"Completion cap including reasoning. Never null for agent jobs.","type":"integer","minimum":1},
    window: usize => {"maximum":2000000},
    stream: bool => {},
    usage: bool => {"description":"Request streaming usage."},
    continuous_usage: bool => {"description":"Ask compatible streaming chat servers for cumulative usage on each chunk."},
    no_reuse: bool => {"description":"Use fresh HTTP/1.1 connections for each request."},
    session_header: bool => {"description":"Send a generated X-InferBench-Session identifier per conversation."},
    logprobs: bool => {},
    seed: Option<u32> => {},
    temperature: f64 => {"minimum":0,"maximum":2},
    top_p: Option<f64> => {"minimum":0,"maximum":1},
    top_k: Option<u32> => {},
    output_field: String => {"enum":["max_tokens","max_completion_tokens"]},
    turns: usize => {"minimum":1,"maximum":100},
    parts: usize => {"minimum":1,"maximum":128},
    part_output: usize => {"minimum":1},
    depth: usize => {"maximum":100},
    prefix: usize => {"description":"Shared prefix percentage.","maximum":100},
    delay: f64 => {"description":"Seconds between cache probes.","minimum":0,"maximum":86400},
    documents: usize => {"minimum":1,"maximum":100},
    ttft: f64 => {"description":"First token target in milliseconds.","exclusiveMinimum":0},
    tpot: f64 => {"description":"Time per output token in milliseconds.","exclusiveMinimum":0},
    reasoning: String => {"enum":["","off","on","none","minimal","low","medium","high","xhigh"]},
    enable_thinking: Option<bool> => {"description":"Set enable_thinking on compatible chat templates or think on Ollama. Omit for provider default. Do not combine with reasoning effort."},
    save_responses: bool => {"description":"Opt in to storing visible model replies in local reports. Prompts and provider options remain redacted."},
    tokenizer: String => {"description":"Local tokenizer ID. Omit for estimates."},
}

pub fn resolve(
    home: &Path,
    s: &Studio,
    spec: &Benchmark,
    execute: bool,
) -> Result<(Plan, Value, String)> {
    let profile = spec.target.resolve(home).context(Fault::ProfileRequired)?;
    let local = spec.target.profile.is_none();
    if !local && !profile.models.iter().any(|m| m == spec.model.trim()) {
        return Err(anyhow::anyhow!("Model is outside the approved profile"))
            .context(Fault::ProfileRequired);
    }
    let mut p = s.defaults.clone();
    if let Some(name) = &spec.recipe {
        let catalog = engine::recipes();
        let recipe = &catalog[name.as_str()];
        let defaults = recipe["settings"]
            .as_object()
            .context("Unknown recipe. Use list_recipes")
            .context(Fault::InvalidSettings)?;
        if local && name != "smoke" {
            return Err(anyhow::anyhow!(
                "Only the smoke recipe is available without a profile"
            ))
            .context(Fault::ProfileRequired);
        }
        p.name = recipe["name"].as_str().unwrap().into();
        for (k, v) in defaults {
            apply(&mut p, k, v)?;
        }
    }
    for (k, v) in &spec.settings {
        apply(&mut p, k, v).context(Fault::InvalidSettings)?;
    }
    if !spec.settings.contains_key("max_output")
        && let Some(goal) = p.target_output
    {
        p.max_output = Some(engine::DEFAULT_MAX_OUTPUT.max(goal.saturating_add(512)));
    }
    if p.mode == "retention" && !spec.settings.contains_key("target_output") {
        p.target_output = None;
    }
    let cap = p
        .max_output
        .context("Agent runs require a numeric max_output for budget checks")
        .context(Fault::InvalidSettings)?;
    if local
        && (p.mode != "unique"
            || p.lengths != [512]
            || p.levels != [1]
            || cap > engine::DEFAULT_MAX_OUTPUT
            || p.window > engine::DEFAULT_WINDOW
            || p.timeout > 60
            || p.load != "concurrency"
            || p.target_output.is_some_and(|n| n > 128))
    {
        return Err(anyhow::anyhow!(
            "Only a Quick chat smoke test is allowed without an approved profile"
        ))
        .context(Fault::ProfileRequired);
    }
    p.model = spec.model.clone();
    if p.mode != "unique" && spec.recipe.is_none() {
        p.name = format!("{} benchmark", p.mode);
    } else if p.name == "Quick chat"
        && (p.requests != 1
            || p.levels != [1]
            || p.lengths != [512]
            || p.warmup != 0
            || p.retries != 0
            || p.mode != "unique")
    {
        p.name = "Custom benchmark".into();
    }
    p.provider = profile.provider.clone();
    if spec.recipe.as_deref() == Some("automatic") {
        if !spec.settings.contains_key("max_output") {
            p.max_output = Some(512);
        }
        if !spec.settings.contains_key("logprobs") && p.tokenizer.is_empty() {
            p.logprobs = p.provider == "OpenAI compatible";
        }
    }
    p.base_url = profile.base_url.clone();
    p.monitor = profile.monitor;
    p.prices = profile.prices.clone();
    p.budget = profile.max_tokens;
    p.spend = profile.max_spend_usd;
    let (preview, _) = engine::prepare(&s.dir, &mut p).context(Fault::InvalidSettings)?;
    check_limits(&profile, &preview, &p).context(Fault::LimitExceeded)?;
    let hash = format!("{:x}", Sha256::digest(serde_json::to_vec(&(&p, &profile))?));
    if execute {
        p.key = key(&profile).context(Fault::MissingCredential)?;
    }
    Ok((p, preview, hash))
}

fn check_limits(profile: &Profile, preview: &Value, p: &Plan) -> Result<()> {
    ensure!(
        preview["attempts"].as_u64().unwrap() <= profile.max_attempts as u64,
        "Attempt limit exceeded including warm-up, preparation and retries. Use an approved profile or reduce the workload"
    );
    ensure!(
        p.levels.iter().all(|n| *n <= profile.max_concurrency),
        "Profile concurrency limit exceeded"
    );
    ensure!(
        preview["tokens"]
            .as_u64()
            .unwrap()
            .max(preview["first_reservation"].as_u64().unwrap())
            <= p.budget,
        "Profile token limit exceeded"
    );
    ensure!(
        p.spend == 0. || preview["cost"].as_f64().is_some_and(|c| c <= p.spend),
        "Profile spending limit exceeded"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_and_remove_profiles_preserve_existing_and_validate_inputs() {
        let dir =
            std::env::temp_dir().join(format!("inferbench-profile-test-{}", crate::engine::now()));
        let sample = |url: &str, env_var: Option<&str>| Profile {
            base_url: url.into(),
            provider: "OpenAI compatible".into(),
            models: vec![" model-a ".into(), "model-a".into()],
            api_key_env: env_var.map(Into::into),
            max_attempts: 10,
            max_concurrency: 2,
            max_tokens: 16000,
            max_spend_usd: 0.,
            prices: Price::default(),
            monitor: false,
        };
        assert!(
            save_profile(
                &dir,
                "bad name",
                false,
                sample("http://127.0.0.1:8000/v1", None)
            )
            .is_err()
        );
        assert!(
            save_profile(
                &dir,
                "ok",
                false,
                sample("http://127.0.0.1:8000/v1", Some("sk-secret"))
            )
            .is_err()
        );
        let saved = save_profile(
            &dir,
            "alpha",
            false,
            sample("http://127.0.0.1:8000/v1", Some("TEST_VAR_NAME")),
        )
        .unwrap();
        assert_eq!(saved["profiles"]["alpha"]["models"], json!(["model-a"]));
        let second =
            save_profile(&dir, "beta", false, sample("http://127.0.0.1:11434", None)).unwrap();
        assert!(second["profiles"]["alpha"].is_object());
        assert!(second["profiles"]["beta"].is_object());
        assert_eq!(
            second["env_status"]["alpha"]["api_key_env"],
            "TEST_VAR_NAME"
        );
        let after = remove_profile(&dir, "alpha").unwrap();
        assert!(after["profiles"].get("alpha").is_none());
        assert!(after["profiles"]["beta"].is_object());
        let _ = fs::remove_dir_all(&dir);
    }
}
