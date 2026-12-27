//! Expand and run named Studio workload scenarios against a single target.
use crate::{agent::summary, engine, plan::Plan};
use anyhow::{Context, Result, anyhow, ensure};
use clap::Args as ClapArgs;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MAX_CASES: usize = 32;
const MAX_CONFIG: u64 = 10_000_000;
const SETTINGS: &[&str] = &[
    "mode",
    "lengths",
    "levels",
    "requests",
    "warmup",
    "retries",
    "timeout",
    "duration",
    "load",
    "rps",
    "ramp",
    "burst",
    "interval",
    "window",
    "target_output",
    "max_output",
    "stream",
    "usage",
    "continuous_usage",
    "logprobs",
    "seed",
    "temperature",
    "top_p",
    "top_k",
    "presence",
    "frequency",
    "reasoning",
    "enable_thinking",
    "turns",
    "parts",
    "part_output",
    "depth",
    "prefix",
    "delay",
    "documents",
    "ttft",
    "tpot",
    "no_reuse",
    "session_header",
    "experiment",
    "traffic",
];

type Settings = Map<String, Value>;

#[derive(ClapArgs)]
pub struct Args {
    /// Suite JSON containing one base Studio plan and scenario or sweep settings.
    #[arg(long)]
    config: PathBuf,
    /// Send requests after validating the full suite against both approved limits.
    #[arg(long, requires_all = ["max_attempts", "max_tokens", "out_dir"])]
    run: bool,
    /// Approved total request attempts, including warm-ups, preparation and retries.
    #[arg(long, requires = "run", value_parser = clap::value_parser!(u64).range(1..))]
    max_attempts: Option<u64>,
    /// Approved total estimated input and output tokens across all attempts.
    #[arg(long, requires = "run", value_parser = clap::value_parser!(u64).range(1..))]
    max_tokens: Option<u64>,
    /// New directory for suite.json and the individual Studio JSON reports.
    #[arg(long, requires = "run")]
    out_dir: Option<PathBuf>,
    /// Studio data directory for tokenizer files and run history.
    #[arg(long, default_value = "runs")]
    data_dir: PathBuf,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    base: Settings,
    #[serde(default)]
    scenarios: Vec<Scenario>,
    sweep: Option<Sweep>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scenario {
    name: String,
    #[serde(default)]
    settings: Settings,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum SweepMode {
    Paired,
    Cartesian,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Sweep {
    mode: SweepMode,
    axes: BTreeMap<String, Vec<Value>>,
}

struct Case {
    scenario: String,
    name: String,
    settings: Settings,
    preview: Value,
}

struct Suite {
    base: Settings,
    target: Value,
    cases: Vec<Case>,
    total: Value,
}

impl Sweep {
    fn expand(self, scenarios: usize) -> Result<Vec<Settings>> {
        ensure!(!self.axes.is_empty(), "Supply at least one sweep axis");
        for (field, values) in &self.axes {
            ensure!(
                SETTINGS.contains(&field.as_str()),
                "Unsupported sweep axis: {field}"
            );
            ensure!(!values.is_empty(), "Sweep axis {field} has no values");
        }
        let mut sizes = self.axes.values().map(Vec::len);
        let first = sizes.next().unwrap();
        let count = match self.mode {
            SweepMode::Paired => {
                ensure!(
                    sizes.all(|n| n == first),
                    "Paired sweep axes must have equal lengths"
                );
                first
            }
            SweepMode::Cartesian => sizes.fold(first, usize::saturating_mul),
        };
        ensure!(
            scenarios.saturating_mul(count) <= MAX_CASES,
            "Limit the suite to {MAX_CASES} cases"
        );
        Ok(match self.mode {
            SweepMode::Paired => (0..count)
                .map(|i| {
                    self.axes
                        .iter()
                        .map(|(key, values)| (key.clone(), values[i].clone()))
                        .collect()
                })
                .collect(),
            SweepMode::Cartesian => {
                let mut cases = vec![Settings::new()];
                for (field, values) in self.axes {
                    cases = cases
                        .iter()
                        .flat_map(|settings| {
                            values.iter().map(|value| {
                                let mut next = settings.clone();
                                next.insert(field.clone(), value.clone());
                                next
                            })
                        })
                        .collect();
                }
                cases
            }
        })
    }
}

fn plan_for(base: &Settings, name: &str, settings: &Settings) -> Result<Plan> {
    let mut plan = base.clone();
    plan.extend(settings.clone());
    plan.insert("name".into(), json!(name));
    serde_json::from_value(Value::Object(plan)).context("Invalid Studio plan")
}

fn checked_target(base: &Settings) -> Result<Value> {
    ensure!(
        base.contains_key("base_url"),
        "Set base.base_url explicitly"
    );
    let plan: Plan =
        serde_json::from_value(Value::Object(base.clone())).context("Invalid base plan")?;
    ensure!(plan.key.is_empty(), "Suite plans must omit credentials");
    ensure!(
        plan.routes.is_empty(),
        "Suite plans use one target without additional routes"
    );
    ensure!(
        plan.hooks.ready_seconds == 0 && !plan.hooks.reset_cache && !plan.hooks.profiler,
        "Suite plans must disable server controls"
    );
    ensure!(
        plan.prom_url.is_empty() && !plan.monitor,
        "Suite plans must disable sensors"
    );
    ensure!(
        plan.extra_fields()?.as_object().is_some_and(Map::is_empty),
        "Suite plans must omit custom provider options"
    );
    Ok(json!({"url": plan.url()?.as_str(), "model": plan.model.trim(), "provider": plan.provider}))
}

fn prepare(mut config: Config, dir: &Path) -> Result<Suite> {
    config.base.entry("monitor").or_insert(json!(false));
    let target = checked_target(&config.base)?;
    if config.scenarios.is_empty() {
        config.scenarios.push(Scenario {
            name: config
                .base
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("Base")
                .to_owned(),
            settings: Settings::new(),
        });
    }
    ensure!(
        config.scenarios.len() <= MAX_CASES,
        "Limit the suite to {MAX_CASES} cases"
    );
    let combinations = match config.sweep {
        Some(sweep) => sweep.expand(config.scenarios.len())?,
        None => vec![Settings::new()],
    };
    let mut names = BTreeSet::new();
    let mut cases = Vec::new();
    for scenario in config.scenarios {
        let name = scenario.name.trim();
        ensure!(
            !name.is_empty() && name.len() <= 130 && !name.contains(char::is_control),
            "Enter a scenario name of 1–130 bytes without control characters"
        );
        ensure!(
            names.insert(name.to_owned()),
            "Duplicate scenario name: {name}"
        );
        for field in scenario.settings.keys() {
            ensure!(
                SETTINGS.contains(&field.as_str()),
                "Unsupported scenario setting: {field}"
            );
        }
        for (i, combination) in combinations.iter().enumerate() {
            let mut settings = scenario.settings.clone();
            settings.extend(combination.clone());
            let case_name = if combinations.len() > 1 {
                format!("{name} [{}/{}]", i + 1, combinations.len())
            } else {
                name.to_owned()
            };
            let mut plan = plan_for(&config.base, &case_name, &settings)
                .with_context(|| format!("Scenario {case_name}"))?;
            let (preview, _) =
                engine::prepare(dir, &mut plan).with_context(|| format!("Scenario {case_name}"))?;
            cases.push(Case {
                scenario: name.to_owned(),
                name: case_name,
                settings,
                preview,
            });
        }
    }
    let sum =
        |key: &str| -> Option<u64> { cases.iter().map(|case| case.preview[key].as_u64()).sum() };
    let total = json!({
        "cases": cases.len(),
        "attempts": sum("attempts"),
        "measured": sum("measured"),
        "warmup": sum("warmup"),
        "prep": sum("prep"),
        "tokens": sum("tokens"),
        "cost": cases.iter().map(|case| case.preview["cost"].as_f64()).sum::<Option<f64>>(),
    });
    Ok(Suite {
        base: config.base,
        target,
        cases,
        total,
    })
}

fn read(path: &Path) -> Result<Config> {
    let mut bytes = Vec::new();
    File::open(path)?
        .take(MAX_CONFIG + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_CONFIG,
        "Suite file exceeds {MAX_CONFIG} bytes"
    );
    serde_json::from_slice(&bytes).context("Invalid suite JSON")
}

fn save(path: &Path, contents: &Value) -> Result<()> {
    let mut file =
        File::create_new(path).with_context(|| format!("Creating {}", path.display()))?;
    serde_json::to_writer(&mut file, contents)?;
    file.write_all(b"\n")?;
    Ok(())
}

pub async fn run(args: Args) -> Result<()> {
    let suite = prepare(read(&args.config)?, &args.data_dir.join("tokenizers"))?;
    let planned: Vec<_> = suite.cases.iter().map(|case| {
        json!({"scenario":case.scenario,"name":case.name,"settings":case.settings,"preview":case.preview})
    }).collect();
    if !args.run {
        println!(
            "{}",
            json!({"state":"preview","target":suite.target,"total":suite.total,"cases":planned})
        );
        return Ok(());
    }
    let attempts = suite.total["attempts"]
        .as_u64()
        .context("Missing attempt estimate")?;
    let max_attempts = args.max_attempts.context("Set --max-attempts")?;
    ensure!(
        attempts <= max_attempts,
        "Suite estimates {attempts} attempts, above the approved {max_attempts}"
    );
    let tokens = suite.total["tokens"]
        .as_u64()
        .context("Set max_output in every case to estimate tokens")?;
    let max_tokens = args.max_tokens.context("Set --max-tokens")?;
    ensure!(
        tokens <= max_tokens,
        "Suite estimates {tokens} tokens, above the approved {max_tokens}"
    );
    let dir = args.out_dir.context("Set --out-dir")?;
    if let Some(parent) = dir.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    fs::create_dir(&dir)
        .with_context(|| format!("Create a new output directory {}", dir.display()))?;
    let studio = engine::open(&args.data_dir, false)?;
    let interrupt = tokio::signal::ctrl_c();
    tokio::pin!(interrupt);
    let mut last_id = 0u64;
    let mut results = Vec::new();
    let mut state = "completed";
    let mut detail = None;
    for (i, case) in suite.cases.iter().enumerate() {
        let plan = plan_for(&suite.base, &case.name, &case.settings)?;
        last_id = engine::now().max(last_id + 1);
        let job = match engine::begin(&studio, last_id, plan) {
            Ok(job) => job,
            Err(error) => {
                state = "failed";
                detail = Some(format!("{}: {error:#}", case.name));
                break;
            }
        };
        let run = engine::execute(studio.clone(), job.clone());
        tokio::pin!(run);
        let data = tokio::select! {
            biased;
            signal = &mut interrupt => {
                state = if signal.is_ok() { "interrupted" } else { "failed" };
                detail = Some(match signal {
                    Ok(()) => String::from("Stopped by user"),
                    Err(error) => format!("Cannot monitor interruptions: {error}"),
                });
                let _ = engine::control(&studio, &json!({"id":job.id,"action":"stop"}));
                run.await
            }
            data = &mut run => data,
        };
        let filename = format!("case-{:02}.json", i + 1);
        save(&dir.join(&filename), &data)?;
        let report_summary = summary::summarize(&data);
        results.push(json!({
            "scenario":case.scenario,"name":case.name,"settings":case.settings,"report":filename,
            "id":job.id,"state":data["state"],"history_saved":data["history_saved"] != false,
            "summary":report_summary["summary"],"capacity":report_summary["capacity"]
        }));
        if state != "completed" {
            break;
        }
        if data["state"] != "completed" || data["history_saved"] == false {
            state = "incomplete";
            detail = Some(format!("{} did not complete or save history", case.name));
            break;
        }
    }
    let manifest = json!({
        "state":state,"detail":detail,"target":suite.target,"total":suite.total,
        "output_dir":dir,"cases":planned,"results":results,
        "remaining":suite.cases.len() - results.len()
    });
    save(&dir.join("suite.json"), &manifest)?;
    println!("{manifest}");
    if state != "completed" {
        return Err(anyhow!(
            "Suite {state}. Inspect {}",
            dir.join("suite.json").display()
        ));
    }
    Ok(())
}
