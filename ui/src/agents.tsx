import { useEffect, useState, useMemo } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Check,
  Copy,
  Pause,
  Play,
  Radar,
  RefreshCw,
  ShieldCheck,
  Square,
  Stethoscope,
  Terminal,
  Trash2,
} from 'lucide-react'
import { api, date, num, type LocalServer, type Meta, type Prices } from './data'
import { Field, InfoTip, NumberBox, Select } from './controls'
import { DetailsPanel, Metrics, Panel, Table } from './charts'

type AgentProfile = {
  base_url: string
  provider: 'OpenAI compatible' | 'Ollama'
  models: string[]
  api_key_env: string | null
  max_attempts: number
  max_concurrency: number
  max_tokens: number
  max_spend_usd: number
  prices: Prices
  monitor: boolean
}

type SetupInfo = {
  exe: string | null
  home: string
  profiles_path: string
  profiles: Record<string, AgentProfile>
  profiles_error: string | null
  env_status: Record<string, { api_key_env: string; present: boolean }>
  platform: string
  local_default: string
}

type DoctorResult = {
  version: string
  home: string
  storage: string
  dashboard: string
  loopback: string
  fixture: boolean
  profiles: number
}

type ClientId = 'codex' | 'claude' | 'other'

const defaultPrices: Prices = {
  name: 'Profile rates',
  enabled: false,
  input: 0,
  cached: 0,
  write: 0,
  output: 0,
  reasoning: null,
  hourly: 0,
  threshold: 0,
  multiplier: 1,
  currency: 'USD',
  inr: 0,
}

function emptyDraft(): { name: string; modelsText: string; envName: string; p: AgentProfile } {
  return {
    name: '',
    modelsText: '',
    envName: '',
    p: {
      base_url: 'http://127.0.0.1:11434',
      provider: 'Ollama',
      models: [],
      api_key_env: null,
      max_attempts: 64,
      max_concurrency: 4,
      max_tokens: 150000,
      max_spend_usd: 0,
      prices: { ...defaultPrices },
      monitor: false,
    },
  }
}

function quotePath(exe: string, isWin: boolean) {
  if (!/\s/.test(exe)) return exe
  if (isWin) return `"${exe}"`
  return `'${exe.replaceAll("'", "'\\''")}'`
}

function tomlPreview(name: string, envName: string, models: string[], p: AgentProfile): string {
  const safeName = name.trim() || 'profile'
  const lines = [
    `[${safeName}]`,
    `provider = ${JSON.stringify(p.provider)}`,
    `base_url = ${JSON.stringify(p.base_url.trim())}`,
    `models = ${JSON.stringify(models)}`,
  ]
  if (envName.trim()) lines.push(`api_key_env = ${JSON.stringify(envName.trim())}`)
  lines.push(
    `max_attempts = ${p.max_attempts}`,
    `max_concurrency = ${p.max_concurrency}`,
    `max_tokens = ${p.max_tokens}`,
    `max_spend_usd = ${p.max_spend_usd}`,
  )
  if (p.monitor) lines.push('monitor = true')
  if (p.prices.enabled) {
    lines.push(
      '',
      `[${safeName}.prices]`,
      'enabled = true',
      `input = ${p.prices.input}`,
      `cached = ${p.prices.cached}`,
      `write = ${p.prices.write}`,
      `output = ${p.prices.output}`,
    )
    if (p.prices.reasoning != null) lines.push(`reasoning = ${p.prices.reasoning}`)
    if (p.prices.hourly > 0) lines.push(`hourly = ${p.prices.hourly}`)
  }
  return lines.join('\n')
}

const wizardSteps = ['Choose agent', 'Connect & verify', 'Permissions', 'Ready'] as const

export function AgentsPage({
  agentRuns,
  refreshRuns,
  openRun,
  notify,
}: {
  agentRuns: Meta[]
  refreshRuns: () => void
  openRun: (m: Meta) => void
  notify: (msg: string) => void
}) {
  const [step, setStep] = useState(0)
  const [client, setClient] = useState<ClientId>('codex')
  const [setup, setSetup] = useState<SetupInfo | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [doctor, setDoctor] = useState<DoctorResult | null>(null)
  const [doctorBusy, setDoctorBusy] = useState(false)
  const [doctorErr, setDoctorErr] = useState('')
  const [copied, setCopied] = useState('')
  const [draft, setDraft] = useState(emptyDraft)
  const [editing, setEditing] = useState<string | null>(null)
  const [approved, setApproved] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [formErr, setFormErr] = useState('')
  const [servers, setServers] = useState<LocalServer[] | null>(null)
  const [models, setModels] = useState<string[]>([])
  const [busyControl, setBusyControl] = useState<number | null>(null)

  const loadSetup = async () => {
    setLoadErr('')
    try {
      const info: SetupInfo = await api('agent-setup')
      setSetup(info)
    } catch (e: unknown) {
      setLoadErr(e instanceof Error ? e.message : 'Could not load agent setup info')
    }
  }

  useEffect(() => {
    void loadSetup()
  }, [])

  const copy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(id)
      notify('Copied to clipboard')
      setTimeout(() => setCopied((prev) => (prev === id ? '' : prev)), 1800)
    } catch {
      notify('Copy failed — select and copy manually')
    }
  }

  const exe = setup?.exe || 'inferbench'
  const isWin = setup?.platform === 'windows'
  const quoted = quotePath(exe, isWin)

  const installCommand = useMemo(() => {
    if (client === 'codex')
      return `codex mcp add inferbench -- ${quoted} mcp\ncodex mcp list`
    if (client === 'claude')
      return `claude mcp add --scope user --transport stdio inferbench -- ${quoted} mcp\nclaude mcp list`
    return JSON.stringify(
      { mcpServers: { inferbench: { command: exe, args: ['mcp'] } } },
      null,
      2,
    )
  }, [client, exe, quoted])

  const parsedModels = draft.modelsText
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)

  const activeAgentRuns = agentRuns.filter((r) =>
    ['running', 'paused', 'stopping', 'ending'].includes(r.state),
  )
  const profileNames = Object.keys(setup?.profiles ?? {})
  const sampleProfile = approved && setup?.profiles[approved] ? approved : null
  const sampleModel = sampleProfile ? setup!.profiles[sampleProfile].models[0] : 'MODEL'

  const runDoctor = async () => {
    setDoctorBusy(true)
    setDoctorErr('')
    try {
      const res: DoctorResult = await api('agent-doctor', {})
      setDoctor(res)
      notify('Connection check passed')
      await loadSetup()
    } catch (e: unknown) {
      setDoctorErr(e instanceof Error ? e.message : 'Doctor check failed')
    } finally {
      setDoctorBusy(false)
    }
  }

  const findLocal = async () => {
    setFormErr('')
    try {
      const res = await api('discover', {})
      setServers(res.servers)
    } catch (e: unknown) {
      setFormErr(e instanceof Error ? e.message : 'Local discovery failed')
    }
  }

  const fetchModels = async () => {
    setFormErr('')
    try {
      const ids: string[] = await api('models', {
        provider: draft.p.provider,
        base_url: draft.p.base_url,
      })
      setModels(ids)
      if (ids.length && !draft.modelsText.trim()) {
        setDraft((d) => ({ ...d, modelsText: ids[0] }))
      }
      notify(ids.length + ' models found')
    } catch (e: unknown) {
      setFormErr(e instanceof Error ? e.message : 'Could not fetch models')
    }
  }

  const saveProfile = async () => {
    setFormErr('')
    const name = draft.name.trim()
    const replace = editing === name
    if (replace && !confirm('Replace approved profile "' + name + '" with these settings?')) return
    setSaving(true)
    try {
      const payload: AgentProfile = {
        ...draft.p,
        models: parsedModels,
        api_key_env: draft.envName.trim() || null,
      }
      const updated: SetupInfo = await api('agent-profile', {
        name,
        replace,
        profile: payload,
      })
      setSetup(updated)
      setEditing(name)
      setApproved(name)
      notify('Profile "' + draft.name.trim() + '" saved')
      setStep(3)
    } catch (e: unknown) {
      setFormErr(e instanceof Error ? e.message : 'Could not save profile')
    } finally {
      setSaving(false)
    }
  }

  const removeProfile = async (name: string) => {
    if (!confirm('Remove approved profile "' + name + '"?')) return
    try {
      const updated: SetupInfo = await api('agent-profile-remove', { name })
      setSetup(updated)
      if (approved === name) setApproved(null)
      if (editing === name) {
        setEditing(null)
        setDraft(emptyDraft())
      }
      notify('Profile removed')
    } catch (e: unknown) {
      notify(e instanceof Error ? e.message : 'Could not remove profile')
    }
  }

  const editProfile = (name: string, p: AgentProfile) => {
    setEditing(name)
    setDraft({
      name,
      modelsText: p.models.join(', '),
      envName: p.api_key_env || '',
      p: { ...p, prices: { ...defaultPrices, ...p.prices } },
    })
    setFormErr('')
    setStep(2)
  }

  const controlAgent = async (id: number, action: 'pause' | 'resume' | 'stop') => {
    if (
      action === 'stop' &&
      !confirm('Stop this agent benchmark run? The provider may still bill active requests.')
    )
      return
    setBusyControl(id)
    try {
      await api('agent-control', { id, action })
      notify('Sent ' + action + ' to run #' + id)
      refreshRuns()
    } catch (e: unknown) {
      notify(e instanceof Error ? e.message : 'Control action failed')
    } finally {
      setBusyControl(null)
    }
  }

  const examplePrompts = [
    {
      id: 'doctor',
      label: 'Verify connection',
      text: 'Run InferBench doctor and report whether storage, assets, and the loopback fixture passed.',
    },
    sampleProfile
      ? {
          id: 'profile-smoke',
          label: 'Profile smoke test',
          text: `Use the ${sampleProfile} profile to preview the smoke recipe on ${sampleModel} with max_output set to 512. If it fits the approved limits, run it and share the dashboard and offline HTML report.`,
        }
      : {
          id: 'smoke',
          label: 'Local smoke test',
          text: 'Check InferBench, run one smoke test on my local model MODEL, and share the dashboard and offline HTML report.',
        },
  ]

  return (
    <>
      <Metrics
        items={[
          [
            'Connection check',
            doctor ? 'Verified' : setup ? 'Pending' : 'Loading…',
            doctor ? 'Fixture & storage passed' : 'Run doctor in step 2',
            <Stethoscope />,
          ],
          [
            'Approved profiles',
            String(profileNames.length),
            profileNames.length ? 'Configured in profiles.toml' : 'Local smoke only',
            <ShieldCheck />,
          ],
          [
            'Active agent runs',
            String(activeAgentRuns.length),
            agentRuns.length ? num(agentRuns.length, 0) + ' total recorded' : 'No runs yet',
            <Bot />,
          ],
        ]}
      />

      {loadErr && (
        <div className="warn" role="alert">
          {loadErr}
        </div>
      )}
      {setup?.profiles_error && (
        <div className="warn" role="alert">
          {setup.profiles_error}
        </div>
      )}

      {/* Guided 4-Step Setup Wizard */}
      <div className="card">
        <div className="stepper" role="tablist" aria-label="Agent setup wizard">
          {wizardSteps.map((label, i) => (
            <button
              key={label}
              type="button"
              role="tab"
              aria-selected={step === i}
              className={step === i ? 'active' : i < step ? 'done' : ''}
              onClick={() => setStep(i)}
            >
              <span className="step-num">{i < step ? <Check size={12} /> : i + 1}</span>
              <span>{label}</span>
            </button>
          ))}
        </div>

        <div className="pad">
          <div className="setup-top" style={{ marginBottom: 14 }}>
            <div className="inline-title">
              <h2>{wizardSteps[step]}</h2>
              <InfoTip text="Optional automation via MCP. You can always run benchmarks manually in New benchmark without connecting an agent." />
            </div>
          </div>

          {step === 0 && (
            <>
              <div className="wizard-cards">
                {(
                  [
                    [
                      'codex',
                      'Codex',
                      'Register InferBench as a stdio MCP server with one CLI command.',
                    ],
                    [
                      'claude',
                      'Claude Code',
                      'Add InferBench to your user MCP configuration over stdio.',
                    ],
                    [
                      'other',
                      'Other MCP client',
                      'Copy the standard mcpServers JSON block into any MCP-compatible client.',
                    ],
                  ] as const
                ).map(([id, name, desc]) => (
                  <button
                    key={id}
                    type="button"
                    className={'wizard-card ' + (client === id ? 'selected' : '')}
                    onClick={() => setClient(id)}
                  >
                    <div className="inline-title">
                      <Terminal size={16} />
                      <strong>{name}</strong>
                    </div>
                    <p>{desc}</p>
                  </button>
                ))}
              </div>
              <div className="note">
                <ShieldCheck size={15} />
                <span>
                  Local default allows one unauthenticated Quick chat smoke test on loopback. Larger
                  or remote runs require an approved profile (Step 3).
                </span>
              </div>
            </>
          )}

          {step === 1 && (
            <>
              <div className="inline-title" style={{ marginBottom: 6 }}>
                <h3>{client === 'other' ? 'MCP JSON configuration' : 'Install command'}</h3>
                <InfoTip text="Uses this running executable path. Restart your agent client after registering." />
              </div>
              <div className="code-box">
                <pre>{installCommand}</pre>
                <button
                  type="button"
                  className="copy-btn"
                  onClick={() => copy('install', installCommand)}
                >
                  {copied === 'install' ? <Check size={13} /> : <Copy size={13} />}
                  {copied === 'install' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="flex actions" style={{ marginTop: 14 }}>
                <button
                  type="button"
                  className="primary"
                  disabled={doctorBusy}
                  onClick={runDoctor}
                >
                  <Stethoscope size={15} />
                  {doctorBusy ? 'Checking…' : 'Run connection check'}
                </button>
                <InfoTip text="Runs InferBench doctor against an isolated loopback fixture. Sends no model requests and leaves history clean." />
              </div>
              {doctorErr && (
                <div className="warn" role="alert" style={{ marginTop: 10 }}>
                  {doctorErr}
                </div>
              )}
              {doctor && (
                <div className="check-grid">
                  <div className="check-pill ok">
                    <small>Storage</small>
                    <b>{doctor.storage}</b>
                  </div>
                  <div className="check-pill ok">
                    <small>Assets</small>
                    <b>{doctor.dashboard}</b>
                  </div>
                  <div className="check-pill ok">
                    <small>Loopback fixture</small>
                    <b>{doctor.loopback}</b>
                  </div>
                  <div className="check-pill ok">
                    <small>Profiles</small>
                    <b>{doctor.profiles}</b>
                  </div>
                </div>
              )}
            </>
          )}

          {step === 2 && (
            <>
              {formErr && (
                <div className="warn" role="alert" style={{ marginBottom: 12 }}>
                  {formErr}
                </div>
              )}
              <div className="setup-heading">
                <span className="inline-title">
                  <h3>Approve profile permissions</h3>
                  <InfoTip text="Creates or updates a profile in profiles.toml without editing files manually. Existing profiles are preserved." />
                </span>
                <button type="button" className="link" onClick={findLocal}>
                  <Radar size={15} /> Find local servers
                </button>
              </div>

              {servers && (
                <div className="discovery note">
                  <div>
                    {servers.length
                      ? 'Choose a detected local server:'
                      : 'No local model lists found on 11434, 1234 or 8000.'}
                  </div>
                  {servers.map(({ label, target, models: ids, total }) => (
                    <button
                      key={target.base_url}
                      type="button"
                      onClick={() => {
                        setDraft((d) => ({
                          ...d,
                          modelsText: ids.length === 1 ? ids[0] : d.modelsText,
                          p: {
                            ...d.p,
                            provider:
                              target.provider === 'Ollama' ? 'Ollama' : 'OpenAI compatible',
                            base_url: target.base_url,
                          },
                        }))
                        setModels(ids)
                        setServers(null)
                      }}
                    >
                      {label} · {target.base_url} · {total} {total === 1 ? 'model' : 'models'}
                    </button>
                  ))}
                </div>
              )}

              <div className="grid">
                <Field
                  label="Profile name"
                  info="Identifier used by the agent (e.g. local-lab). Letters, digits, '-' and '_' only."
                >
                  <input
                    readOnly={editing !== null}
                    value={draft.name}
                    placeholder="local-lab"
                    onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                  />
                </Field>
                <Field label="Provider">
                  <Select
                    value={draft.p.provider}
                    options={{ 'OpenAI compatible': 'OpenAI compatible', Ollama: 'Ollama' }}
                    set={(provider) =>
                      setDraft((d) => ({
                        ...d,
                        p: {
                          ...d.p,
                          provider: provider as AgentProfile['provider'],
                          base_url:
                            provider === 'Ollama'
                              ? 'http://127.0.0.1:11434'
                              : 'http://127.0.0.1:8000/v1',
                        },
                      }))
                    }
                  />
                </Field>
                <Field label="Endpoint URL" info="Allowed HTTP/HTTPS base URL for this profile.">
                  <input
                    value={draft.p.base_url}
                    onChange={(e) =>
                      setDraft((d) => ({ ...d, p: { ...d.p, base_url: e.target.value } }))
                    }
                  />
                </Field>
                <div className="lookup">
                  <button type="button" onClick={fetchModels}>
                    <RefreshCw size={14} /> List models
                  </button>
                </div>
                <Field
                  label="Allowed models"
                  wide
                  info="Comma-separated exact model IDs the agent is permitted to benchmark."
                >
                  <input
                    list="agent-discovered-models"
                    value={draft.modelsText}
                    placeholder="e.g. llama3.2, qwen2.5:7b"
                    onChange={(e) => setDraft((d) => ({ ...d, modelsText: e.target.value }))}
                  />
                  <datalist id="agent-discovered-models">
                    {models.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                </Field>
                <Field
                  label="Max attempts"
                  info="Hard per-run limit including warm-ups, preparation, and retries."
                >
                  <NumberBox
                    value={draft.p.max_attempts}
                    set={(n) => setDraft((d) => ({ ...d, p: { ...d.p, max_attempts: n } }))}
                  />
                </Field>
                <Field
                  label="Max concurrency"
                  info="Highest simultaneous request count allowed (1–256)."
                >
                  <NumberBox
                    value={draft.p.max_concurrency}
                    set={(n) => setDraft((d) => ({ ...d, p: { ...d.p, max_concurrency: n } }))}
                  />
                </Field>
                <Field
                  label="Max tokens"
                  info="Per-run token reservation ceiling enforced before dispatch."
                >
                  <NumberBox
                    value={draft.p.max_tokens}
                    set={(n) => setDraft((d) => ({ ...d, p: { ...d.p, max_tokens: n } }))}
                  />
                </Field>
                <Field
                  label="Max spend (USD)"
                  info="Requires pricing enabled below when greater than 0. Set 0 to disable."
                >
                  <NumberBox
                    value={draft.p.max_spend_usd}
                    set={(n) => setDraft((d) => ({ ...d, p: { ...d.p, max_spend_usd: n } }))}
                  />
                </Field>
                <Field
                  label="Auth env variable name"
                  info="Optional environment variable NAME only (never paste the secret value). Must exist in the process launching InferBench."
                >
                  <input
                    autoComplete="off"
                    value={draft.envName}
                    placeholder="Optional, e.g. INFERBENCH_API_KEY"
                    onChange={(e) => setDraft((d) => ({ ...d, envName: e.target.value }))}
                  />
                </Field>
                <label className="check" style={{ alignSelf: 'end', paddingBottom: 8 }}>
                  <input
                    type="checkbox"
                    checked={draft.p.monitor}
                    onChange={(e) =>
                      setDraft((d) => ({ ...d, p: { ...d.p, monitor: e.target.checked } }))
                    }
                  />
                  Sample host hardware telemetry
                </label>
              </div>

              <details className="advanced-box">
                <summary>Optional pricing rates (USD / 1M tokens)</summary>
                <div className="grid">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={draft.p.prices.enabled}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          p: { ...d.p, prices: { ...d.p.prices, enabled: e.target.checked } },
                        }))
                      }
                    />
                    Enable pricing for spend limits &amp; reports
                  </label>
                  {draft.p.prices.enabled && (
                    <>
                      <Field label="Input">
                        <NumberBox
                          value={draft.p.prices.input}
                          set={(input) =>
                            setDraft((d) => ({ ...d, p: { ...d.p, prices: { ...d.p.prices, input } } }))
                          }
                        />
                      </Field>
                      <Field label="Cache read">
                        <NumberBox
                          value={draft.p.prices.cached}
                          set={(cached) =>
                            setDraft((d) => ({ ...d, p: { ...d.p, prices: { ...d.p.prices, cached } } }))
                          }
                        />
                      </Field>
                      <Field label="Cache write">
                        <NumberBox
                          value={draft.p.prices.write}
                          set={(write) =>
                            setDraft((d) => ({ ...d, p: { ...d.p, prices: { ...d.p.prices, write } } }))
                          }
                        />
                      </Field>
                      <Field label="Output">
                        <NumberBox
                          value={draft.p.prices.output}
                          set={(output) =>
                            setDraft((d) => ({ ...d, p: { ...d.p, prices: { ...d.p.prices, output } } }))
                          }
                        />
                      </Field>
                    </>
                  )}
                </div>
              </details>

              <DetailsPanel title="TOML preview" summaryLabel="View file snippet">
                <small>{setup?.profiles_path}</small>
                <pre>{tomlPreview(draft.name, draft.envName, parsedModels, draft.p)}</pre>
              </DetailsPanel>

              <div className="flex" style={{ marginTop: 14 }}>
                <button type="button" className="primary" disabled={saving} onClick={saveProfile}>
                  <ShieldCheck size={15} />
                  {saving ? 'Saving…' : 'Approve & save profile'}
                </button>
              </div>
            </>
          )}

          {step === 3 && (
            <>
              <div className="inline-title" style={{ marginBottom: 8 }}>
                <h3>Example prompts</h3>
                <InfoTip text="Copy and paste into your connected agent. The agent always previews against your approved profile limits before starting." />
              </div>
              <div style={{ display: 'grid', gap: 9 }}>
                {examplePrompts.map((p) => (
                  <div className="prompt-card" key={p.id}>
                    <div>
                      <small style={{ display: 'block', fontWeight: 600 }}>{p.label}</small>
                      <span>{p.text}</span>
                    </div>
                    <button type="button" onClick={() => copy('prompt-' + p.id, p.text)}>
                      {copied === 'prompt-' + p.id ? <Check size={13} /> : <Copy size={13} />}
                      {copied === 'prompt-' + p.id ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}

          <div className="foot">
            <button
              type="button"
              disabled={step === 0}
              onClick={() => setStep((s) => Math.max(0, s - 1))}
            >
              <ArrowLeft size={15} /> Back
            </button>
            {step < 3 ? (
              <button
                type="button"
                className="primary"
                onClick={() => setStep((s) => Math.min(3, s + 1))}
              >
                Next: {wizardSteps[step + 1]} <ArrowRight size={15} />
              </button>
            ) : (
              <button type="button" onClick={() => setStep(2)}>
                Manage profiles
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Existing Approved Profiles */}
      <Panel
        title="Approved profiles"
        info={'Stored in ' + (setup?.profiles_path || '~/.inferbench/profiles.toml') + '. Only limits and env var names are stored.'}
        action={
          <button
            type="button"
            onClick={() => {
              setEditing(null)
              setDraft(emptyDraft())
              setFormErr('')
              setStep(2)
            }}
          >
            New profile
          </button>
        }
      >
        {!profileNames.length ? (
          <small>No profiles configured yet. Local single-request smoke tests work without a profile.</small>
        ) : (
          <div style={{ display: 'grid', gap: 9 }}>
            {profileNames.map((name) => {
              const p = setup!.profiles[name]
              const envInfo = setup?.env_status?.[name]
              return (
                <div className="profile-card" key={name}>
                  <div style={{ minWidth: 0 }}>
                    <div className="inline-title">
                      <strong>{name}</strong>
                      <span className="badge neutral">{p.provider}</span>
                      {envInfo && (
                        <span className={'badge ' + (envInfo.present ? '' : 'limited')}>
                          {envInfo.api_key_env}: {envInfo.present ? 'set' : 'missing'}
                        </span>
                      )}
                    </div>
                    <div className="profile-card-meta">
                      <span>{p.base_url}</span>
                      <span>{p.models.join(', ')}</span>
                      <span>{num(p.max_attempts)} attempts</span>
                      <span>{p.max_concurrency}× max</span>
                      <span>{num(p.max_tokens)} tok</span>
                      {p.max_spend_usd > 0 && <span>${num(p.max_spend_usd, 2)} cap</span>}
                    </div>
                  </div>
                  <div className="flex">
                    <button type="button" onClick={() => editProfile(name, p)}>
                      Edit
                    </button>
                    <button
                      type="button"
                      className="danger"
                      aria-label={'Remove ' + name}
                      onClick={() => removeProfile(name)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Panel>

      {/* Active & Recent Agent Runs with Live Controls */}
      <Panel
        title="Agent runs"
        info="Recent runs initiated by MCP or agent CLI. Pause, resume, or stop active runs directly from Studio."
        action={
          <button type="button" onClick={refreshRuns}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      >
        <Table
          heads={['Run', 'Model', 'Status', 'OK / Total', 'Duration', 'Started', 'Controls']}
          rows={agentRuns.slice(0, 25).map((r) => {
            const live = ['running', 'paused', 'stopping', 'ending'].includes(r.state)
            const disabled = busyControl === r.id
            return [
              r.report_available === false ? (
                r.dashboard_url ? (
                  <a href={r.dashboard_url} target="_blank" rel="noreferrer">
                    {r.name} <ArrowUpRight size={13} />
                  </a>
                ) : (
                  <span>{r.name} · #{r.id}</span>
                )
              ) : (
                <button className="link" onClick={() => openRun(r)}>
                  {r.name} <ArrowUpRight size={13} />
                </button>
              ),
              r.model,
              <span className={'badge ' + r.state}>{r.state}</span>,
              r.total == null ? '—' : r.ok + ' / ' + r.total,
              r.elapsed == null ? '—' : num(r.elapsed) + 's',
              date(r.id),
              <div className="flex" style={{ justifyContent: 'flex-end' }}>
                {live && ['running', 'paused'].includes(r.state) && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() =>
                      controlAgent(r.id, r.state === 'paused' ? 'resume' : 'pause')
                    }
                  >
                    {r.state === 'paused' ? <Play size={13} /> : <Pause size={13} />}
                    {r.state === 'paused' ? 'Resume' : 'Pause'}
                  </button>
                )}
                {live && (
                  <button
                    type="button"
                    className="danger"
                    disabled={disabled}
                    onClick={() => controlAgent(r.id, 'stop')}
                  >
                    <Square size={13} /> Stop
                  </button>
                )}
                {!live && r.dashboard_url && (
                  <a href={r.dashboard_url} target="_blank" rel="noreferrer">
                    Live <ArrowUpRight size={13} />
                  </a>
                )}
                {!live && !r.dashboard_url && '—'}
              </div>,
            ]
          })}
        />
      </Panel>
    </>
  )
}
