'use strict';

/**
 * Obsidian vault -> graph scanner.
 *
 * Walks a vault, extracts wikilinks, and resolves them into a note/edge
 * graph the HUD can render 1:1. Strictly read-only: nothing in here ever
 * opens a file for writing.
 *
 * Standalone:  node scripts/vault-graph.js [vaultRoot]
 */

const fs = require('fs');
const path = require('path');

/* --------------------------------------------------------------- config -- */

/** Directories that are vault plumbing, not notes. */
const SKIP_DIRS = new Set(['.obsidian', '.git', '.trash', 'node_modules', '.smart-env']);

/** Frontmatter + H1 live at the top; 8 KB is far more than either needs. */
const HEAD_BYTES = 8 * 1024;

/**
 * Link extraction cap. Deliberately much larger than HEAD_BYTES: this vault's
 * hub note (index.md, ~103 KB) carries most of its links past the 8 KB mark,
 * so an 8 KB link scan would silently delete most of the graph. 512 KB still
 * bounds the 310 KB log.md and keeps the whole scan well under a second.
 */
const LINK_BYTES = 512 * 1024;

/** Folder key -> node colour. Folders outside the palette fall back. */
const PALETTE = {
  'wiki/projects': '#FF9628',
  'wiki/skills': '#3CD2FF',
  'wiki/queries': '#9A5AFF',
  'wiki/domains': '#46FF96',
  'wiki/entities': '#FF5A78',
  'wiki/concepts': '#78AAFF',
  'wiki/sources': '#FFD166',
  'wiki/school': '#B48EFF',
  wiki: '#FFFFFF',
  'raw/articles': '#7A8AA8',
  '(root)': '#E8EDF7'
};

const FALLBACK_COLOR = '#6E7A90';
const ROOT_GROUP = '(root)';
const UNRESOLVED_SAMPLE_MAX = 20;

/* ---------------------------------------------------------------- utils -- */

function toPosix(p) { return p.split(path.sep).join('/'); }

/** Human label for a folder key: "wiki/projects" -> "Projects". */
function groupLabel(key) {
  if (key === ROOT_GROUP) return 'Root';
  const last = key.split('/').pop();
  return last.charAt(0).toUpperCase() + last.slice(1);
}

/** Read at most `maxBytes` from a file without ever buffering the whole thing. */
function readHead(absPath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(absPath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const read = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/* ---------------------------------------------------------------- parse -- */

/**
 * Minimal YAML frontmatter reader -- enough for `title:` and the two tag
 * shapes this vault uses (`tags: [a, b]` and a `- a` block list). Not a
 * general YAML parser and does not pretend to be one.
 */
function parseFrontmatter(text) {
  const empty = { data: {}, bodyOffset: 0 };
  if (!/^---\r?\n/.test(text)) return empty;

  const lines = text.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---' || lines[i].trim() === '...') { end = i; break; }
  }
  if (end === -1) return empty;

  const data = {};
  let listKey = null;

  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const item = line.match(/^\s*-\s+(.*)$/);
    if (item && listKey) {
      const value = unquote(item[1].trim());
      if (value) data[listKey].push(value);
      continue;
    }

    const pair = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!pair) continue;

    const key = pair[1];
    const rest = pair[2].trim();
    listKey = null;

    if (!rest) {                                   // block list opens next line
      data[key] = [];
      listKey = key;
    } else if (rest.startsWith('[')) {             // inline flow list
      data[key] = rest.replace(/^\[|\]$/g, '')
        .split(',')
        .map((v) => unquote(v.trim()))
        .filter(Boolean);
    } else {
      data[key] = unquote(rest);
    }
  }

  // +1 for the closing delimiter line itself.
  const bodyOffset = lines.slice(0, end + 1).join('\n').length + 1;
  return { data, bodyOffset };
}

function unquote(value) {
  return value.replace(/^["']|["']$/g, '').trim();
}

/**
 * Blank out fenced blocks and inline code spans. The vault's CLAUDE.md
 * documents `[[filename]]` syntax inside code samples; those are prose about
 * links, not links, and must not become edges.
 */
function stripCode(text) {
  return text
    .replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
    .replace(/(`{1,2})[\s\S]*?\1/g, '');
}

function firstHeading(body) {
  const match = body.match(/^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m);
  return match ? match[1].trim() : '';
}

/**
 * Pull every wikilink target. Handles [[t]], [[t|Display]], [[t#heading]],
 * [[t#heading|Display]], ![[t]] embeds, and [[t#^blockref]].
 */
function extractLinkTargets(text) {
  const out = [];
  const re = /!?\[\[([^\[\]\n]+?)\]\]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    let target = m[1].split('|')[0];        // drop display alias
    target = target.split('#')[0];          // drop heading / block anchor
    target = target.replace(/\\/g, '/').trim();
    if (target) out.push(target);
  }
  return out;
}

/* ----------------------------------------------------------------- walk -- */

function walk(root) {
  const found = [];
  const stack = [root];

  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(abs);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        found.push(abs);
      }
    }
  }

  return found.sort();
}

/* ----------------------------------------------------------------- scan -- */

/**
 * Scan `vaultRoot` and return the full graph.
 *
 * @returns {{vaultPath: string, scannedAt: string, notes: Array, groups: Array, stats: Object}}
 */
function scanVault(vaultRoot) {
  const started = Date.now();
  const root = path.resolve(vaultRoot);

  const notes = [];
  const byId = new Map();          // lowercase id       -> note
  const byBasename = new Map();    // lowercase basename -> [note, ...]

  for (const abs of walk(root)) {
    const rel = toPosix(path.relative(root, abs));
    const id = rel.replace(/\.md$/i, '');
    const name = id.split('/').pop();
    const folder = id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : ROOT_GROUP;

    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }

    const head = readHead(abs, HEAD_BYTES);
    const { data: fm, bodyOffset } = parseFrontmatter(head);

    let tags = [];
    if (Array.isArray(fm.tags)) tags = fm.tags.map(String);
    else if (typeof fm.tags === 'string' && fm.tags) {
      tags = fm.tags.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
    }

    const title = (typeof fm.title === 'string' && fm.title)
      || firstHeading(head.slice(bodyOffset))
      || name;

    const note = {
      id,
      path: rel,
      name,
      title,
      folder,
      group: folder,
      sizeBytes: stat.size,
      mtime: stat.mtimeMs,
      tags,
      links: [],
      backlinks: [],
      orphan: true,
      _abs: abs,
      _bodyOffset: bodyOffset
    };

    notes.push(note);
    byId.set(id.toLowerCase(), note);
    const bkey = name.toLowerCase();
    if (!byBasename.has(bkey)) byBasename.set(bkey, []);
    byBasename.get(bkey).push(note);
  }

  /* ------------------------------------------------------ link resolution */

  const unresolved = new Map();    // raw target -> occurrences
  const linkSets = new Map();      // note id    -> Set of resolved target ids

  for (const note of notes) {
    const raw = note.sizeBytes <= LINK_BYTES
      ? readHead(note._abs, note.sizeBytes)
      : readHead(note._abs, LINK_BYTES);

    const body = stripCode(raw.slice(note._bodyOffset));
    const targets = extractLinkTargets(body);

    const resolved = new Set();
    for (const target of targets) {
      const hit = resolveTarget(target, byId, byBasename);
      if (!hit) {
        unresolved.set(target, (unresolved.get(target) || 0) + 1);
        continue;
      }
      if (hit.id !== note.id) resolved.add(hit.id);   // self-links are not edges
    }
    linkSets.set(note.id, resolved);
  }

  let edgeCount = 0;
  for (const note of notes) {
    note.links = Array.from(linkSets.get(note.id)).sort();
    edgeCount += note.links.length;
  }

  const backlinkSets = new Map(notes.map((n) => [n.id, new Set()]));
  for (const note of notes) {
    for (const target of note.links) backlinkSets.get(target).add(note.id);
  }
  for (const note of notes) {
    note.backlinks = Array.from(backlinkSets.get(note.id)).sort();
    note.orphan = note.links.length === 0 && note.backlinks.length === 0;
    delete note._abs;
    delete note._bodyOffset;
  }

  /* ---------------------------------------------------------------- groups */

  const counts = new Map();
  for (const note of notes) counts.set(note.group, (counts.get(note.group) || 0) + 1);

  const groups = Array.from(counts.entries())
    .map(([id, count]) => ({
      id,
      label: groupLabel(id),
      color: PALETTE[id] || FALLBACK_COLOR,
      count
    }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  /* ----------------------------------------------------------------- stats */

  let unresolvedCount = 0;
  for (const n of unresolved.values()) unresolvedCount += n;

  const unresolvedSample = Array.from(unresolved.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, UNRESOLVED_SAMPLE_MAX)
    .map(([target, count]) => ({ target, count }));

  return {
    vaultPath: toPosix(root),
    scannedAt: new Date().toISOString(),
    notes,
    groups,
    stats: {
      noteCount: notes.length,
      edgeCount,
      unresolvedCount,
      unresolvedSample,
      orphanCount: notes.filter((n) => n.orphan).length,
      scanMs: Date.now() - started
    }
  };
}

/**
 * Resolve one wikilink target, in Obsidian's own order of preference:
 *   1. exact vault-relative path
 *   2. path + `.md`
 *   3. unique basename           -- covers bare `[[hydra]]` style links
 *   4. unique partial-path suffix -- covers `[[sources/llm-wiki-pattern]]`,
 *      where the basename alone is ambiguous but the partial path is not
 *
 * Anything still ambiguous resolves to nothing: guessing would fabricate
 * edges. Matching is case-insensitive because the vault lives on Windows.
 */
function resolveTarget(target, byId, byBasename) {
  const clean = target.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!clean) return null;

  const lower = clean.toLowerCase();
  if (byId.has(lower)) return byId.get(lower);

  const stripped = lower.replace(/\.md$/i, '');
  if (byId.has(stripped)) return byId.get(stripped);

  const base = stripped.split('/').pop();
  const candidates = byBasename.get(base);
  if (!candidates || !candidates.length) return null;
  if (candidates.length === 1) return candidates[0];

  if (stripped.includes('/')) {
    const suffix = `/${stripped}`;
    const matches = candidates.filter((n) => n.id.toLowerCase().endsWith(suffix));
    if (matches.length === 1) return matches[0];
  }

  return null;
}

/* ------------------------------------------------------------ standalone -- */

function main() {
  const root = process.argv[2] || process.cwd();
  if (!fs.existsSync(root)) {
    console.error(`vault-graph: no such directory: ${root}`);
    process.exit(1);
  }

  const graph = scanVault(root);
  const s = graph.stats;

  console.log(`vault        ${graph.vaultPath}`);
  console.log(`scannedAt    ${graph.scannedAt}`);
  console.log(`noteCount    ${s.noteCount}`);
  console.log(`edgeCount    ${s.edgeCount}`);
  console.log(`unresolved   ${s.unresolvedCount}`);
  console.log(`orphanCount  ${s.orphanCount}`);
  console.log(`scanMs       ${s.scanMs}`);

  console.log('\ngroups');
  for (const g of graph.groups) {
    console.log(`  ${g.id.padEnd(16)} ${String(g.count).padStart(3)}  ${g.color}  ${g.label}`);
  }

  console.log('\nunresolved sample');
  for (const u of s.unresolvedSample) {
    console.log(`  ${String(u.count).padStart(3)}x  ${u.target}`);
  }

  console.log('\ntop hubs (out / in)');
  const hubs = graph.notes.slice()
    .sort((a, b) => (b.links.length + b.backlinks.length) - (a.links.length + a.backlinks.length))
    .slice(0, 10);
  for (const n of hubs) {
    console.log(`  ${String(n.links.length).padStart(3)} / ${String(n.backlinks.length).padStart(3)}  ${n.id}`);
  }
}

module.exports = { scanVault, PALETTE, FALLBACK_COLOR, ROOT_GROUP };

if (require.main === module) main();
