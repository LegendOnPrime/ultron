'use strict';

/**
 * Claude Code sessions, driven by voice.
 *
 * Each session is a real Claude Code agent running in a project directory. The
 * part that matters is `canUseTool`: the SDK calls it before every tool
 * execution and waits on the promise we return, so a permission prompt becomes
 * a spoken question and "yes" becomes the answer. That is the whole reason for
 * using the SDK rather than scraping the CLI's terminal UI -- a permission
 * request arrives here as a tool name and its actual arguments, not as a box
 * drawn out of escape codes.
 *
 * Auth: the SDK spawns Claude Code as a subprocess and, with `env` omitted,
 * that subprocess inherits our environment. Pointed at the user's own
 * claude.exe it authenticates the same way their terminal does -- the
 * subscription login, never an API key.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

/** How long a spoken permission question waits before giving up and denying. */
const ANSWER_TIMEOUT_MS = 120_000;

/** Ceiling on concurrent sessions. Each one bills against the same plan. */
const MAX_SESSIONS = 4;

/** Longest a single "let it work" grant can last. */
const MAX_WORK_MS = 30 * 60_000;

/**
 * Tools that only look. These auto-approve silently -- narrating forty file
 * reads is not hands-free, it is being read a directory listing.
 */
const AUTO_TOOLS = new Set([
  'Read', 'Grep', 'Glob', 'NotebookRead', 'TodoWrite', 'WebSearch', 'WebFetch',
]);

/**
 * Never auto-approved, not even in work mode, and always read back in full
 * before running. A misheard sentence must not be able to reach these.
 */
const DESTRUCTIVE_RE = new RegExp([
  '\\brm\\s+-[rf]|\\brmdir\\b|\\bdel\\s+/|\\berase\\b',
  '\\bformat\\b|\\bmkfs\\b|\\bdd\\s+if=',
  '\\bgit\\s+push\\b.*--force|\\bgit\\s+reset\\s+--hard|\\bgit\\s+clean\\s+-[fdx]',
  '\\bdrop\\s+(?:table|database)\\b|\\btruncate\\b',
  '\\bshutdown\\b|\\breboot\\b|\\bkillall\\b',
  '\\bnpm\\s+publish\\b|\\bcurl\\b[^|]*\\|\\s*(?:ba)?sh',
].join('|'), 'i');

/** Only these characters are allowed in a spoken project name. */
const SAFE_NAME_RE = /^[a-z0-9][a-z0-9 _-]{0,48}$/i;

/* ------------------------------------------------------------- helpers -- */

/** Find the user's own claude binary, so the session uses their login. */
function findClaude() {
  if (process.env.ULTRON_CLAUDE_BIN) return process.env.ULTRON_CLAUDE_BIN;
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
    path.join(os.homedir(), '.local', 'bin', 'claude'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || undefined;  // undefined = SDK's bundled copy
}

/**
 * A push-driven async iterable. The SDK takes the conversation as a stream of
 * user messages, so a follow-up sentence is a push onto this queue rather than
 * a new process.
 */
function inputQueue() {
  const waiting = [];
  const pending = [];
  let closed = false;

  return {
    push(text) {
      if (closed) return;
      const msg = {
        type: 'user',
        message: { role: 'user', content: String(text) },
        parent_tool_use_id: null,
      };
      const next = waiting.shift();
      if (next) next({ value: msg, done: false });
      else pending.push(msg);
    },
    close() {
      closed = true;
      let next;
      while ((next = waiting.shift())) next({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (pending.length) return Promise.resolve({ value: pending.shift(), done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => waiting.push(resolve));
        },
      };
    },
  };
}

/** Turn a tool call into one spoken sentence. */
function describe(toolName, input) {
  const arg = (key) => {
    const v = input && input[key];
    return typeof v === 'string' ? v : '';
  };

  if (toolName === 'Bash') {
    const cmd = arg('command').replace(/\s+/g, ' ').trim();
    return `run ${cmd.slice(0, 160)}`;
  }
  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'NotebookEdit') {
    const file = path.basename(arg('file_path') || arg('notebook_path') || 'a file');
    return `${toolName === 'Write' ? 'write' : 'edit'} ${file}`;
  }
  if (toolName.startsWith('mcp__')) {
    return `use ${toolName.split('__').slice(1).join(' ')}`;
  }
  return `use ${toolName}`;
}

/** True when this call can destroy work, whatever the tool is. */
function isDestructive(toolName, input) {
  if (toolName === 'Bash') return DESTRUCTIVE_RE.test(String((input && input.command) || ''));
  return false;
}

/* --------------------------------------------------------------- coder -- */

/**
 * @param {object} deps
 * @param {(text:string)=>void} deps.say        speak a line
 * @param {(channel:string,payload:object)=>void} deps.send   to the HUD
 * @param {(line:string)=>void} deps.log
 * @param {string} deps.projectsDir             where new projects are created
 */
function createCoder(deps) {
  const say = deps.say || (() => {});
  const send = deps.send || (() => {});
  const log = deps.log || (() => {});
  const projectsDir = deps.projectsDir || path.join(os.homedir(), 'Ai projects');

  /** id -> session */
  const sessions = new Map();

  /** The one question currently awaiting a spoken yes or no. */
  let pending = null;

  /** While Date.now() is under this, non-destructive tools auto-approve. */
  let workUntil = 0;

  /** Which session a bare "Ultron, do X" is aimed at. */
  let focus = null;

  let sdk = null;

  /** The SDK is ESM and ULTRON is CommonJS, so it loads on first use. */
  async function loadSdk() {
    if (!sdk) sdk = await import('@anthropic-ai/claude-agent-sdk');
    return sdk;
  }

  function emit() {
    send('ultron:coder', {
      sessions: [...sessions.values()].map((s) => ({
        id: s.id, name: s.name, cwd: s.cwd, status: s.status, focused: s.id === focus,
      })),
      pending: pending ? { session: pending.sessionName, what: pending.what } : null,
      workUntil,
      at: Date.now(),
    });
  }

  /* ----------------------------------------------------- permissions -- */

  /**
   * The voice gate. Returns a promise the SDK waits on, so the tool does not
   * run until the user has actually answered.
   */
  function permissionFor(session) {
    return async function canUseTool(toolName, input) {
      const destructive = isDestructive(toolName, input);
      const what = describe(toolName, input);

      if (!destructive && AUTO_TOOLS.has(toolName)) {
        return { behavior: 'allow' };
      }

      // Work mode covers ordinary writes and commands, never destructive ones.
      if (!destructive && Date.now() < workUntil) {
        send('ultron:coder-activity', { session: session.name, what, auto: true });
        return { behavior: 'allow' };
      }

      // Only one question at a time -- two overlapping spoken prompts would be
      // impossible to answer unambiguously.
      if (pending) {
        return { behavior: 'deny', message: 'Another permission request is already waiting.' };
      }

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pending && pending.resolve === resolve) pending = null;
          emit();
          resolve({ behavior: 'deny', message: 'No answer from the user in time.' });
        }, ANSWER_TIMEOUT_MS);

        pending = {
          sessionName: session.name,
          what,
          destructive,
          resolve,
          settle(allowed, reason) {
            clearTimeout(timer);
            pending = null;
            emit();
            resolve(allowed
              ? { behavior: 'allow' }
              : { behavior: 'deny', message: reason || 'The user said no.' });
          },
        };

        emit();
        say(destructive
          ? `Careful. ${session.name} wants to ${what}. Say yes to allow it.`
          : `${session.name} wants to ${what}. Yes or no?`);
      });
    };
  }

  /* --------------------------------------------------------- sessions -- */

  /** Consume one session's message stream, narrating what matters. */
  async function pump(session) {
    try {
      for await (const msg of session.query) {
        if (msg.type === 'assistant') {
          const text = (msg.message.content || [])
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join(' ')
            .trim();
          if (text) {
            send('ultron:coder-say', { session: session.name, text });
            session.lastText = text;
          }
        } else if (msg.type === 'result') {
          session.status = 'idle';
          emit();
          // Speak only the closing line: the running commentary is on screen.
          if (session.lastText) say(`${session.name}: ${session.lastText.slice(0, 400)}`);
          session.lastText = '';
        }
      }
    } catch (err) {
      session.status = 'error';
      log(`coder ${session.name} failed: ${err.message}`);
      say(`${session.name} stopped: ${err.message}`.slice(0, 200));
      emit();
    }
  }

  /**
   * Open a session. `cwd` must already exist -- creating a project is a
   * separate, explicit step.
   */
  async function start(name, cwd) {
    if (sessions.size >= MAX_SESSIONS) {
      throw new Error(`already running ${sessions.size} sessions`);
    }
    if (!fs.existsSync(cwd)) throw new Error(`${cwd} does not exist`);

    const { query } = await loadSdk();
    const id = randomUUID();
    const input = inputQueue();

    const session = {
      id, name, cwd, input, status: 'idle', lastText: '', query: null,
    };

    session.query = query({
      prompt: input,
      options: {
        cwd,
        sessionId: id,
        pathToClaudeCodeExecutable: findClaude(),
        // 'default' with nothing in allowedTools means nothing is
        // pre-approved, so every tool call reaches canUseTool. ('manual' is a
        // CLI-only value and is rejected by the SDK's PermissionMode union.)
        permissionMode: 'default',
        // Load the project's own CLAUDE.md and settings, but NOT the user's
        // global ones. The first live run inherited a global Stop hook and
        // spent an entire extra turn -- and an extra spoken permission
        // request -- deliberating about filing a wiki entry for a smoke test.
        settingSources: ['project'],
        canUseTool: permissionFor(session),
        includePartialMessages: false,
      },
    });

    sessions.set(id, session);
    focus = id;
    pump(session);
    emit();
    return session;
  }

  /** Create a project directory under the projects root and open a session in it. */
  async function createProject(rawName) {
    const name = String(rawName || '').trim();
    if (!SAFE_NAME_RE.test(name)) throw new Error(`"${name}" is not a usable project name`);

    const slug = name.toLowerCase().replace(/\s+/g, '-');
    const dir = path.join(projectsDir, slug);

    // Resolve and re-check: a spoken name must not be able to escape the root.
    const root = path.resolve(projectsDir);
    if (!path.resolve(dir).startsWith(root + path.sep)) {
      throw new Error('refused a project path outside the projects folder');
    }
    if (fs.existsSync(dir)) throw new Error(`${slug} already exists`);

    fs.mkdirSync(dir, { recursive: true });
    return start(slug, dir);
  }

  return {
    start,
    createProject,

    /** Send a turn to the focused session. */
    ask(text) {
      const session = sessions.get(focus);
      if (!session) return { ok: false, error: 'no session open' };
      session.input.push(text);
      session.status = 'working';
      emit();
      return { ok: true, session: session.name };
    },

    /** Answer the outstanding spoken permission question. */
    answer(allowed, reason) {
      if (!pending) return false;
      pending.settle(Boolean(allowed), reason);
      return true;
    },
    hasPending: () => Boolean(pending),
    pendingWhat: () => (pending ? pending.what : ''),

    /**
     * "Let it work." Auto-approves ordinary tools for a bounded window and
     * reverts on its own -- an open-ended grant is the thing most likely to
     * turn one misheard sentence into an afternoon of unsupervised edits.
     */
    setWorkMode(minutes) {
      const ms = Math.min(Math.max(Number(minutes) || 10, 1) * 60_000, MAX_WORK_MS);
      workUntil = Date.now() + ms;
      emit();
      return Math.round(ms / 60_000);
    },
    endWorkMode() { workUntil = 0; emit(); },
    inWorkMode: () => Date.now() < workUntil,

    focusOn(nameOrId) {
      const want = String(nameOrId || '').toLowerCase();
      const hit = [...sessions.values()].find(
        (s) => s.id === nameOrId || s.name.toLowerCase().includes(want),
      );
      if (!hit) return null;
      focus = hit.id;
      emit();
      return hit.name;
    },

    list: () => [...sessions.values()].map((s) => ({ name: s.name, cwd: s.cwd, status: s.status })),

    stopAll() {
      for (const s of sessions.values()) {
        try { s.input.close(); } catch (err) { /* already gone */ }
      }
      sessions.clear();
      focus = null;
      pending = null;
      workUntil = 0;
    },
  };
}

module.exports = {
  createCoder,
  // exported for tests -- the permission tiers are the security boundary here
  describe,
  isDestructive,
  inputQueue,
  AUTO_TOOLS,
  DESTRUCTIVE_RE,
  SAFE_NAME_RE,
};
