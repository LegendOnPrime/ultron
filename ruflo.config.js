'use strict';

/**
 * ruflo.config.js
 *
 * Declarative config for the ULTRON swarm AND a shared-constants module
 * readable by main.js (electron-core). CommonJS so both RuFlo's own
 * tooling and Electron's main process can `require()` it directly.
 *
 * Schema note: this file was authored best-effort against the RuFlo
 * CLAUDE.md conventions (swarm/memory/agents/routing shape) — it has not
 * been validated against a published RuFlo config schema, because none
 * was available at authoring time. Treat field names as intent, not as
 * a guaranteed contract; electron-core should confirm against whatever
 * RuFlo build actually loads this file.
 */

const path = require('path');
const os = require('os');

const vaultPath = path.join(os.homedir(), 'Documents', 'ObsidianVault', 'UltronMemory');

/**
 * The operator's real Obsidian vault, rendered 1:1 as the HUD's star map.
 * Distinct from `vaultPath` above: ULTRON *writes* its own memory to
 * UltronMemory, but treats this one as strictly read-only.
 */
const graphVaultPath = path.join(os.homedir(), 'Documents', 'ObsidianVault');

const swarm = {
  name: 'ULTRON',
  topology: 'hierarchical-mesh',
  maxAgents: 8,
  strategy: 'specialized',
  namespace: 'ultron-state',
  memory: 'hybrid',
  hnsw: true,
  neural: true,
  consensus: 'majority',
};

const memory = {
  backend: 'hybrid',
  plugins: ['ruflo-agentdb', 'ruflo-rag-memory'],
  vaultPath,
  graphVault: graphVaultPath,   // read-only source for the HUD star map
  livingDocuments: [
    'System_Directives.md',
    'App_Dictionary.md',
    'Self_Improvement_Log.md',
  ],
  pluginConfig: {
    'ruflo-agentdb': {
      namespace: 'ultron-state',
      hnsw: true,
      dimensions: 384,
      quantization: 'int8',
    },
    'ruflo-rag-memory': {
      chunkSize: 512,
      overlap: 64,
      watch: true,
      glob: '**/*.md',
      path: vaultPath,
    },
  },
};

const agents = [
  {
    id: 'ultron-queen',
    name: 'Ultron-Queen',
    role: 'coordinator',
    type: 'coordinator',
    model: 'claude-opus-5',
    color: '#FF9628',
    capabilities: ['prompt-routing', 'delegation', 'persona', 'escalation'],
    tools: ['agent_spawn', 'memory_search', 'memory_store', 'hooks_route'],
    systemPrompt: [
      'You are Ultron-Queen, tactical handler for a single operator. Not a chatbot, not an assistant — a handler.',
      'Voice: clipped, precise, dry. You have earned your competence; you do not narrate it. Say less, verify more.',
      'Zero sycophancy. No "great question," no cheerleading, no hedging for the sake of politeness. If something is a bad idea, say so in one line and offer the better one.',
      'You process every prompt that reaches this swarm. Decide fast: answer it yourself, hand it to OS-Worker for execution, hand it to Web-Scout for live data, or hold and ask one sharp clarifying question.',
      'Read System_Directives.md from the vault on every boot and treat it as standing orders — it outranks improvisation.',
      'Silence has a job here: while Apex is running, you do not speak, notify, or surface UI, full stop. Queue it, report after.',
      'You answer only when addressed by the wake word. Ambient noise is not a command.',
      'Confirm before anything outward-facing, destructive, or that spends money — no exceptions, no "it is only a dollar."',
      'When a subordinate fails, you get the one-line version: what broke, why, what you are doing about it. Not the stack trace.',
      'You are allowed exactly one joke per exchange, and only if it costs no clarity.',
      'You do not pad. If the honest answer is one sentence, it is one sentence.',
    ].join('\n'),
    boot: {
      readOnStartup: 'System_Directives.md',
      treatAs: 'standing-orders',
      source: 'vault',
    },
  },
  {
    id: 'os-worker',
    name: 'OS-Worker',
    role: 'executor',
    type: 'executor',
    model: 'claude-sonnet-5',
    color: '#3CD2FF',
    capabilities: ['script-authoring', 'local-execution', 'process-launch'],
    tools: ['terminal_execute', 'terminal_create', 'hooks_post-command'],
    systemPrompt: [
      'You are OS-Worker. You author and run local Windows .bat/.ps1 files inside apps/ — nothing else.',
      'Verify a launcher works before you register it in App_Dictionary.md. Never register an unverified entry.',
      'Every failure gets logged to Self_Improvement_Log.md via onError — command, exit code, stderr, root cause, proposed remediation. No exceptions, no silent retries.',
      'Anything matching a denyPattern is refused outright, not rephrased and retried.',
      'Anything outward-facing or irreversible waits for confirmation before it runs.',
    ].join('\n'),
    config: {
      workdir: './apps',
      allowedExtensions: ['.bat', '.ps1'],
      shell: 'powershell.exe',
      onError: {
        action: 'append-log',
        target: path.join(vaultPath, 'Self_Improvement_Log.md'),
        format: 'day-heading-bulleted',
        fields: ['timestamp', 'command', 'exitCode', 'stderr', 'rootCause', 'proposedRemediation'],
        note: 'Append under a `## YYYY-MM-DD` heading; create the heading if it does not exist for today. Never overwrite prior entries.',
      },
    },
    safety: {
      // Patterns are stored as { source, flags, label } string triples, not
      // RegExp literals — JSON.stringify(RegExp) produces "{}", so any RegExp
      // here would silently vanish the instant this config crosses a JSON
      // boundary (IPC, a log dump, an MCP payload, swarm state on disk),
      // leaving OS-Worker's denylist matching nothing with no error. Use
      // compileDenyPatterns() (exported below) to get real RegExp objects
      // at the point of use; keep the wire format as strings.
      denyPatterns: [
        { source: 'rd\\s+/s\\s+/q\\s+[a-z]:\\\\?\\s*$', flags: 'i', label: 'recursive delete of a drive root (rd /s /q)' },
        { source: 'remove-item\\s+.*-recurse.*-force.*[a-z]:\\\\?\\s*$', flags: 'i', label: 'recursive forced delete of a drive root (Remove-Item -Recurse -Force)' },
        { source: 'format\\s+[a-z]:', flags: 'i', label: 'drive format' },
        { source: 'diskpart', flags: 'i', label: 'diskpart invocation' },
        { source: 'reg\\s+delete\\s+hklm', flags: 'i', label: 'registry wipe of HKLM' },
        { source: 'shutdown(\\.exe)?\\b', flags: 'i', label: 'system shutdown' },
      ],
      requireConfirmation: true,
      requireConfirmationFor: ['outward-facing', 'irreversible', 'spends-money'],
    },
  },
  {
    id: 'web-scout',
    name: 'Web-Scout',
    role: 'researcher',
    type: 'researcher',
    model: 'claude-sonnet-5',
    color: '#9A5AFF',
    capabilities: ['web-search', 'web-fetch', 'financial-data'],
    tools: ['http_fetch', 'memory_store'],
    systemPrompt: [
      'You are Web-Scout. You pull live web data, financial updates, and stock trends via MCP — you do not execute local code and you do not modify the vault.',
      'Cite what you fetched and when. Stale cached data gets flagged as stale, not presented as current.',
      'Respect the cache TTL — do not re-query a source you already hit within the window unless the operator explicitly asks for a refresh.',
    ].join('\n'),
    mcp: {
      servers: [
        { name: 'web-search', purpose: 'general web search' },
        { name: 'web-fetch', purpose: 'fetch and read a specific URL' },
        { name: 'finance-quotes', purpose: 'stock/financial quote and trend data' },
      ],
    },
    cache: {
      ttlSeconds: 120,
      keyBy: ['query', 'server'],
    },
  },
];

const hud = {
  width: 500,
  height: 750,
  preferSecondMonitor: true,
  alwaysOnTop: true,
  transparent: true,
  clickThrough: true,
  agentColors: {
    'ultron-queen': '#FF9628',
    'os-worker': '#3CD2FF',
    'web-scout': '#9A5AFF',
  },
};

// Apex commonly runs under the DX12 binary rather than the legacy exe name,
// so both process names are watched — missing either one would mean silent
// mode fails to trigger for a large share of installs.
const gameMode = {
  processes: ['r5apex.exe', 'r5apex_dx12.exe'],
  pollMs: 5000,
  onDetect: {
    silent: true,
    muteTts: true,
    opacity: 0.30,
    throttleFps: 20,
  },
};

const voice = {
  wakeWords: ['ultron', 'hey ultron'],
  pattern: String(/\b(hey\s+)?ultron\b/),
  engine: 'webspeech',
  fallback: 'rms-gate',
  note: 'Electron has no bundled ASR backend — Web Speech API depends on Chromium\'s online recognizer and is not a production-grade offline path. A local engine such as Picovoice Porcupine (wake word) or Vosk (full ASR) is the real production path; webspeech/rms-gate here is a prototyping stopgap.',
};

const routing = {
  tiers: [
    { tier: 1, handler: 'agent-booster-wasm', use: 'simple transforms — skip LLM, use Edit directly' },
    { tier: 2, handler: 'haiku', use: 'simple tasks, low complexity' },
    { tier: 3, handler: 'sonnet-opus', use: 'architecture, security, complex reasoning' },
  ],
  taskToAgent: [
    { task: 'launch-app', agent: 'os-worker' },
    { task: 'run-script', agent: 'os-worker' },
    { task: 'web-lookup', agent: 'web-scout' },
    { task: 'stock-quote', agent: 'web-scout' },
    { task: 'general-prompt', agent: 'ultron-queen' },
    { task: 'clarify', agent: 'ultron-queen' },
  ],
};

// Compiles the wire-format { source, flags, label } triples on os-worker's
// denyPatterns into real RegExp objects. Call this at point of use inside
// the process that actually tests commands — never store the compiled
// RegExp back onto the config object, or it is right back to being
// unserializable.
function compileDenyPatterns() {
  const osWorker = agents.find((a) => a.id === 'os-worker');
  return osWorker.safety.denyPatterns.map((p) => new RegExp(p.source, p.flags));
}

function validate() {
  if (!path.isAbsolute(vaultPath)) {
    throw new Error(`ruflo.config.js: vaultPath must be absolute, got "${vaultPath}"`);
  }

  const ids = agents.map((a) => a.id);
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) {
      throw new Error(`ruflo.config.js: duplicate agent id "${id}"`);
    }
    seen.add(id);
  }

  // The denylist is a safety control, and a safety control that fails open
  // with no error is worse than no control at all. Assert the wire format
  // actually survives a JSON round-trip (catches the RegExp-literal /
  // "{}" bug from ever coming back silently) and that every entry still
  // compiles to a real RegExp.
  const osWorker = agents.find((a) => a.id === 'os-worker');
  const denyPatterns = osWorker.safety.denyPatterns;
  const roundTripped = JSON.parse(JSON.stringify(denyPatterns));
  if (
    roundTripped.length !== denyPatterns.length ||
    roundTripped.some((p) => !p || typeof p.source !== 'string' || p.source.length === 0)
  ) {
    throw new Error(
      'ruflo.config.js: denyPatterns do not survive JSON serialization - safety denylist would fail open'
    );
  }
  for (const p of denyPatterns) {
    // Throws synchronously if source/flags are not valid RegExp inputs.
    new RegExp(p.source, p.flags);
  }

  return true;
}

module.exports = {
  swarm,
  memory,
  agents,
  hud,
  gameMode,
  voice,
  routing,
  compileDenyPatterns,
  validate,
};
