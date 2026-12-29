mod agent;
mod commands;
mod distributed;
mod config;
mod dataset;
mod engine;
mod experiment;
mod gateway;
mod hooks;
mod lab;
mod metrics;
mod network;
mod output;
mod plan;
mod providers;
mod runner;
mod sensors;
mod server;
mod sessions;
mod stream;
mod suite;
mod thinking;
mod traces;
mod traffic;
mod workload;

use anyhow::{Result, ensure};
use clap::{Parser, Subcommand};
use config::Config;
use std::{fs, path::PathBuf};

#[derive(Parser)]
#[command(version, about)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve a local inference gateway or connect a replica to a coordinator.
    Gateway(gateway::Args),
    /// Verify local storage, dashboard assets and a built-in loopback benchmark.
    Doctor,
    /// Validate or run a Studio experiment from local JSON. Use --dry-run to inspect the maximum work.
    Experiment(commands::Experiment),
    /// Pool complete, distinct worker reports without combining independent clocks.
    Collect(distributed::Collect),
    /// Preview or execute named scenarios and paired or Cartesian sweep axes.
    Suite(suite::Args),
    /// Time one direct, unauthenticated HEAD request including DNS, TCP and TLS.
    NetworkProbe(network::probe::Args),
    /// Summarize a saved Studio report and optionally enforce regression limits.
    Analyze(commands::Analyze),
    /// Interactive terminal chat with per-turn first-visible and completion timings.
    Chat(commands::Chat),
    /// Convert a local timestamped trace into an editable Studio plan.
    Trace(traces::Args),
    /// Run a machine-readable operation. Use --input - for JSON on stdin.
    Agent {
        /// doctor, list-profiles, list-models, discover-local, list-recipes, preview-benchmark, start-benchmark,
        /// get-run, control-run, list-runs or compare-runs
        operation: String,
        #[arg(long, default_value = "{}")]
        input: String,
        /// JSON is the default output format.
        #[arg(long)]
        json: bool,
    },
    /// Serve the agent tools over MCP stdio.
    Mcp,
    #[command(name = "__worker", hide = true)]
    Worker { preview_id: String },
    /// Open the local benchmark API and interactive dashboard.
    Serve {
        /// Bind inside Docker with a random password. Publish only on host loopback.
        #[arg(long)]
        container: bool,
        #[arg(long, default_value_t = 8080)]
        port: u16,
        #[arg(long, default_value = "runs")]
        data_dir: PathBuf,
    },
    /// Run a streaming chat benchmark and save a dashboard-compatible report.
    Run {
        #[arg(long)]
        config: PathBuf,
        #[arg(long, default_value = "runs/report.json")]
        out: PathBuf,
        /// Also write one CSV row per measured request.
        #[arg(long)]
        csv: Option<PathBuf>,
        /// Also write a self-contained dashboard with this run selected.
        #[arg(long)]
        html: Option<PathBuf>,
        /// Check settings and show the request budget without making HTTP calls.
        #[arg(long)]
        dry_run: bool,
        /// GET the model IDs from this API base without sending a prompt or creating a report.
        #[arg(long, conflicts_with_all = ["dry_run", "smoke"])]
        list_models: bool,
        /// Send just one request without warm-up.
        #[arg(long)]
        smoke: bool,
        /// Override the approximate length of each synthetic input.
        #[arg(long)]
        input_tokens: Option<usize>,
        /// Override the per-request completion cap, including reasoning.
        #[arg(long)]
        max_output_tokens: Option<u32>,
        /// Set chat_template_kwargs.enable_thinking or leave it to the server.
        #[arg(long, value_parser = ["default", "on", "off"])]
        thinking: Option<String>,
        /// Save visible replies in local JSON and HTML reports. Replies may contain private data.
        #[arg(long)]
        save_responses: bool,
        /// Matching local tokenizer.json for visible counts and reasoning estimates.
        #[arg(long)]
        tokenizer: Option<PathBuf>,
        #[arg(long)]
        model: Option<String>,
        /// API base including the version path, e.g. http://127.0.0.1:8000/v1.
        #[arg(long)]
        base_url: Option<String>,
    },
    /// Create an offline HTML dashboard from a saved report.
    View {
        report: PathBuf,
        #[arg(long)]
        out: Option<PathBuf>,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    match Cli::parse().command {
        Command::Gateway(args) => gateway::run(args).await?,
        Command::Doctor => agent::cli("doctor", "{}").await,
        Command::Experiment(args) => commands::experiment(args).await?,
        Command::Collect(args) => distributed::collect(args)?,
        Command::Suite(args) => suite::run(args).await?,
        Command::NetworkProbe(args) => network::probe::run(args).await?,
        Command::Analyze(args) => commands::analyze(args)?,
        Command::Chat(args) => commands::chat(args).await?,
        Command::Trace(args) => traces::convert(args)?,
        Command::Agent {
            operation, input, ..
        } => agent::cli(&operation, &input).await,
        Command::Mcp => agent::mcp().await?,
        Command::Worker { preview_id } => agent::worker::run(preview_id).await,
        Command::Serve {
            port,
            data_dir,
            container,
        } => server::serve(port, data_dir, container).await?,
        Command::View { report, out } => {
            let path = out.unwrap_or_else(|| report.with_extension("html"));
            output::prepare(&path)?;
            let html = output::dashboard(&fs::read_to_string(report)?)?;
            output::save(&path, html.as_bytes())?;
        }
        Command::Run {
            config,
            out,
            csv,
            html,
            dry_run,
            list_models,
            smoke,
            input_tokens,
            max_output_tokens,
            thinking,
            save_responses,
            tokenizer,
            model,
            base_url,
        } => {
            let mut cfg = Config::read(&config)?;
            if let Some(mode) = thinking {
                cfg.workload.enable_thinking = match mode.as_str() {
                    "on" => Some(true),
                    "off" => Some(false),
                    _ => None,
                };
            }
            cfg.workload.save_responses |= save_responses;
            if let Some(m) = model {
                cfg.target.model = m;
            }
            if let Some(base) = base_url {
                cfg.target.base_url = base;
            }
            cfg.normalize_target()?;
            if smoke {
                cfg.load.levels = vec![1];
                cfg.load.requests_per_level = 1;
                cfg.load.warmup_per_level = 0;
                if let Some(cap) = cfg.workload.smoke_max_output_tokens {
                    cfg.workload.max_output_tokens = cap;
                }
            }
            if let Some(n) = input_tokens {
                ensure!(
                    cfg.workload.source == "synthetic",
                    "--input-tokens requires a synthetic workload"
                );
                cfg.workload.input_tokens = Some(n);
            }
            if let Some(cap) = max_output_tokens {
                cfg.workload.max_output_tokens = cap;
            }
            let url = cfg.validate()?;
            if list_models {
                return runner::list_models(&cfg, &url).await;
            }
            let counter = if let Some(path) = tokenizer {
                ensure!(
                    fs::metadata(&path)?.len() <= 64 * 1024 * 1024,
                    "Tokenizer exceeds 64 MiB"
                );
                let counter = workload::Counter::parse(&fs::read(path)?)?;
                println!("Using local tokenizer for visible tokens and reasoning estimates");
                counter
            } else {
                workload::Counter::default()
            };
            let prompts = cfg.prompts()?;
            cfg.describe();
            println!("POST {url}");
            if dry_run {
                return Ok(());
            }
            ensure!(
                cfg.target.model != "your-model-id",
                "set --model to your served model ID"
            );
            let mut paths = std::collections::HashSet::new();
            for path in std::iter::once(&out).chain(csv.iter()).chain(html.iter()) {
                ensure!(paths.insert(path), "use distinct output paths");
                output::prepare(path)?;
            }
            let report = tokio::select! {
                result = runner::run(&cfg,url,&prompts,&counter) => result?,
                _ = tokio::signal::ctrl_c() => anyhow::bail!("cancelled, no report written"),
            };
            let data = serde_json::to_string(&report)?;
            output::save(&out, data.as_bytes())?;
            if let Some(path) = csv {
                output::csv(&path, &report)?;
            }
            if let Some(path) = html {
                output::save(&path, output::dashboard(&data)?.as_bytes())?;
            }
            ensure!(
                report.steps.iter().all(|s| s.summary.successful > 0),
                "no successful requests at the final level, see report"
            );
        }
    }
    Ok(())
}
