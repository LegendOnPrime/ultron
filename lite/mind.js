'use strict';

/**
 * The brain: one long-lived Claude session, spoken to and spoken back.
 *
 * There is no router, no intent regex and no local model. Claude decides what
 * the user meant and has the full Claude Code toolset to act on it -- Bash,
 * the filesystem, web search, plus every skill, plugin and MCP server the user
 * already has configured.
 *
 * ONE session for the whole run, fed through an async-iterable queue. That is
 * what makes "start my dev server" still be in context when the next sentence is
 * "how's it doing" -- a fresh one-shot per utterance would be an amnesiac that
 * re-derives everything and forgets it again.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { inputQueue, isDestructive, describe } = require('../src/coder');

/** A spoken answer has to arrive while the user is still in the room. */
const ANSWER_TIMEOUT_MS = 90_000;

/** Speech is linear and cannot be skimmed; a wall of prose read aloud is worse
    than a summary. The full text still goes to the terminal. */
const MAX_SPOKEN = 700;

function findClaude() {
  if (process.env.ULTRON_CLAUDE_BIN) return process.env.ULTRON_CLAUDE_BIN;
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
    path.join(os.homedir(), '.local', 'bin', 'claude'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || undefined;   // undefined = SDK's bundled copy
}

/**
 * Strip markup before it reaches a speech synthesiser, which pronounces
 * backticks and asterisks literally. Adapted from src/brain.js.
 */
function despeak(text) {
  return String(text == null ? '' : text)
    .replace(/```[\s\S]*?```/g, ' ')            // code fences are unspeakable
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$|[.,!?])/g, '$1$2')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')              // bullets read as stray hyphens
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')    // links: keep words, drop the url
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function clip(text, max = MAX_SPOKEN) {
  const s = String(text == null ? '' : text).trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * @param {object} deps
 * @param {(text:string)=>void} deps.say      speak a line
 * @param {(text:string)=>void} deps.log      terminal line
 * @param {(text:string)=>void} [deps.onReply] full reply text, for the console
 * @param {string} [deps.cwd]                 workspace root
 */
function createMind(deps) {
  const say = deps.say || (() => {});
  const log = deps.log || (() => {});
  const onReply = deps.onReply || (() => {});
  const cwd = deps.cwd || os.homedir();

  let sdk = null;
  let input = null;
  let stream = null;
  let pending = null;        // a destructive action awaiting a spoken yes/no
  let busy = false;

  async function loadSdk() {
    if (!sdk) sdk = await import('@anthropic-ai/claude-agent-sdk');
    return sdk;
  }

  /**
   * Free rein, except destructive.
   *
   * Ordinary writes and commands run immediately -- that is the whole point of
   * talking to it. Anything that can destroy work is read back verbatim and
   * waits for a spoken yes, because the input path is a microphone in a room
   * and whisper turned "Claude Code" into "blood coat" earlier today.
   */
  async function canUseTool(toolName, toolInput) {
    if (!isDestructive(toolName, toolInput)) return { behavior: 'allow' };

    const what = describe(toolName, toolInput);
    if (pending) {
      return { behavior: 'deny', message: 'Another confirmation is already waiting.' };
    }

    log(`  [confirm] ${what}`);
    say(`Careful. This will ${what}. Say yes to allow it.`);

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending = null;
        say('No answer, so I did not do it.');
        resolve({ behavior: 'deny', message: 'No answer from the user in time.' });
      }, ANSWER_TIMEOUT_MS);

      pending = {
        what,
        settle(allowed) {
          clearTimeout(timer);
          pending = null;
          resolve(allowed
            ? { behavior: 'allow' }
            : { behavior: 'deny', message: 'The user said no.' });
        },
      };
    });
  }

  /** Consume the session stream forever, speaking each completed turn. */
  async function pump() {
    let latest = '';
    try {
      for await (const msg of stream) {
        if (msg.type === 'assistant') {
          const text = (msg.message.content || [])
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join(' ')
            .trim();
          if (text) latest = text;
        } else if (msg.type === 'result') {
          busy = false;
          const spoken = clip(despeak(latest));
          if (spoken) {
            onReply(latest);
            say(spoken);
          }
          latest = '';
        }
      }
    } catch (err) {
      busy = false;
      log(`mind stopped: ${err.message}`);
      say(`I hit an error: ${err.message}`.slice(0, 160));
    }
  }

  return {
    async start() {
      const { query } = await loadSdk();
      input = inputQueue();

      stream = query({
        prompt: input,
        options: {
          cwd,
          pathToClaudeCodeExecutable: findClaude(),
          /* Nothing pre-approved: every tool call reaches canUseTool, which
             allows all but the destructive ones. */
          permissionMode: 'default',
          /* settingSources is deliberately OMITTED -- the SDK then loads user,
             project and local settings exactly like the CLI. That is what
             brings the user's skills, plugins and MCP servers along; pinning
             it to ['project'] (as src/coder.js does) would silently cut off
             every one of them. Problem hooks are disabled via env in main.js
             instead, which is the narrow fix rather than the blunt one. */
          skills: 'all',
          canUseTool,
          includePartialMessages: false,
        },
      });

      pump();                                   // runs for the life of the app
      return true;
    },

    /** A spoken sentence. Returns false if it was consumed as a confirmation. */
    ask(text) {
      const line = String(text || '').trim();
      if (!line) return false;

      if (pending) {
        if (/^\s*(?:yes|yeah|yep|yup|sure|do it|go ahead|proceed|affirmative|confirm)\b/i.test(line)) {
          pending.settle(true);
          return true;
        }
        if (/^\s*(?:no|nope|don'?t|stop|cancel|abort|never\s*mind|nevermind)\b/i.test(line)) {
          pending.settle(false);
          say('Cancelled.');
          return true;
        }
        // Anything else is not consent. Deny, and let the words become the
        // next instruction rather than vanishing.
        pending.settle(false);
      }

      busy = true;
      input.push(line);
      return false;
    },

    isBusy: () => busy,
    hasPending: () => Boolean(pending),

    stop() {
      try { if (input) input.close(); } catch (err) { /* already closed */ }
    },
  };
}

module.exports = { createMind, despeak, clip, findClaude };
