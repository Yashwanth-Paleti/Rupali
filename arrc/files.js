// Voice file & folder search: find the document or folder the owner names and open it.
// Only document/media types and non-system folders are indexed, so programs and scripts are never opened.
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const ROOTS = ['Desktop', 'Documents', 'Downloads', 'OneDrive', 'Pictures']
  .map((r) => path.join(HOME, r)).filter((p) => fs.existsSync(p));
export const OPENABLE = new Set(['.pdf', '.docx', '.doc', '.pptx', '.ppt', '.xlsx', '.xls', '.csv', '.txt', '.md', '.png', '.jpg', '.jpeg', '.mp4', '.mov']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', 'AppData', '$RECYCLE.BIN', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', 'site-packages']);
const SKIP_DRIVE_ROOT_DIRS = new Set(['Windows', 'Program Files', 'Program Files (x86)', 'ProgramData', 'Users', 'PerfLogs', 'inetpub', 'Recovery', 'System Volume Information', 'Config.Msi', 'MSOCache', 'Drivers']);
const STOP = new Set([
  'my', 'the', 'a', 'an', 'file', 'files', 'document', 'documents', 'doc', 'docs',
  'folder', 'folders', 'directory', 'directories', 'dir', 'drive',
  'open', 'show', 'find', 'please', 'in', 'on', 'at', 'from', 'under', 'inside',
  'of', 'for', 'to', 'latest', 'last', 'recent', 'pdf', 'word',
  'mera', 'meri', 'mere', 'ka', 'ki', 'ke', 'kholo', 'dikhao', 'wala', 'wali',
]);
const MAX_FILES = 60000;
const MAX_FOLDERS = 25000;
const MAX_DEPTH = 6;
const DRIVE_FOLDER_DEPTH = 3;
const REFRESH_MS = 10 * 60_000;

let fileIndex = [];
let folderIndex = [];
let indexedAt = 0;
let building = null;

function getDriveRoots() {
  const drives = [];
  for (let code = 67; code <= 90; code++) { // C:\ through Z:\
    const root = `${String.fromCharCode(code)}:\\`;
    try { if (fs.existsSync(root)) drives.push(root); } catch {}
  }
  return drives;
}

async function walkFilesAndFolders(dir, depth, maxDepth, filesOut, foldersOut, skipSet) {
  if (depth > maxDepth || (filesOut && filesOut.length >= MAX_FILES) || (!filesOut && foldersOut.length >= MAX_FOLDERS)) return;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  const subdirs = [];
  const files = [];
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('~$')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || (skipSet && skipSet.has(e.name))) continue;
      if (foldersOut && foldersOut.length < MAX_FOLDERS) {
        foldersOut.push({ full, name: e.name.toLowerCase(), depth });
      }
      subdirs.push(full);
    } else if (filesOut && OPENABLE.has(path.extname(e.name).toLowerCase())) {
      files.push(full);
    }
  }
  if (filesOut && files.length) {
    await Promise.all(files.map(async (full) => {
      try { const st = await fsp.stat(full); filesOut.push({ full, name: path.basename(full).toLowerCase(), mtime: st.mtimeMs }); } catch {}
    }));
  }
  for (const d of subdirs) await walkFilesAndFolders(d, depth + 1, maxDepth, filesOut, foldersOut, null);
}

// Non-blocking: always answers from the current index and refreshes it in the background.
export function buildIndex(force = false) {
  if ((force || Date.now() - indexedAt > REFRESH_MS) && !building) {
    const filesOut = [];
    const foldersOut = [];
    building = (async () => {
      for (const r of ROOTS) {
        foldersOut.push({ full: r, name: path.basename(r).toLowerCase(), depth: 0 });
        await walkFilesAndFolders(r, 1, MAX_DEPTH, filesOut, foldersOut, null);
      }
      for (const drv of getDriveRoots()) {
        await walkFilesAndFolders(drv, 1, DRIVE_FOLDER_DEPTH, null, foldersOut, SKIP_DRIVE_ROOT_DIRS);
      }
      const seenFiles = new Set();
      fileIndex = filesOut.filter((f) => !seenFiles.has(f.full) && seenFiles.add(f.full));
      const seenFolders = new Set();
      folderIndex = foldersOut.filter((f) => !seenFolders.has(f.full.toLowerCase()) && seenFolders.add(f.full.toLowerCase()));
      indexedAt = Date.now();
    })().finally(() => { building = null; });
  }
  return building || Promise.resolve();
}
export const indexSize = () => fileIndex.length;

const words = (s) => String(s).toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, ' ').split(' ').filter((w) => w && !STOP.has(w));
const stem = (w) => (w.length >= 4 && w.endsWith('s') ? w.slice(0, -1) : w);

export function parseQuery(rawQuery) {
  let text = String(rawQuery || '').trim();
  let driveHint = null;
  let wantFolder = /\b(folder|folders|directory|directories|dir)\b/i.test(text);

  const directMatch = text.match(/\b([a-z]):[\\/]([^\s"<>|?*].*)?/i);
  if (directMatch) {
    driveHint = directMatch[1].toUpperCase();
    const rest = (directMatch[2] || '').trim();
    if (rest && fs.existsSync(`${driveHint}:\\${rest}`)) {
      return { directPath: `${driveHint}:\\${rest}`, driveHint, wantFolder, cleanQuery: rest };
    }
  }

  const drvMatch = text.match(/\b(?:(?:in|on|from|under|inside)\s+)?([a-z])\s+drive\b/i)
    || text.match(/\b([a-z]):(?:\\|\/)?(?:\s|$)/i);
  if (drvMatch) {
    driveHint = drvMatch[1].toUpperCase();
    text = text.replace(drvMatch[0], ' ');
  }

  return { directPath: null, driveHint, wantFolder, cleanQuery: text.trim() };
}

function scoreName(entryName, q, codes) {
  const base = entryName.replace(/\.[^.]+$/, '');
  const flat = base.replace(/[^a-z0-9]/g, '');
  if (codes.some((c) => !flat.includes(c))) return null;
  const nameWords = words(base);
  const nameStems = nameWords.map(stem);
  let score = 0;
  let matched = 0;
  for (const w of q) {
    const sw = stem(w);
    if (nameWords.includes(w) || nameStems.includes(sw)) { score += 3; matched++; }
    else if (flat.includes(w) || (sw.length >= 4 && flat.includes(sw))) { score += 2; matched++; }
    else if (w.length >= 4 && nameWords.some((n) => n.startsWith(w.slice(0, 4)))) { score += 1; matched++; }
  }
  const minMatched = q.length === 1 ? 1 : Math.ceil(q.length * 0.6);
  if (matched < minMatched || score < Math.min(3, q.length * 2)) return null;
  if (q.every((w) => flat.includes(stem(w)))) score += 2;
  if (q.join('') === flat) score += 3;
  return score;
}

export function findFiles(query, limit = 3) {
  buildIndex();
  const parsed = parseQuery(query);
  if (parsed.directPath) {
    try {
      const st = fs.statSync(parsed.directPath);
      if (st.isFile()) return [{ full: parsed.directPath, name: path.basename(parsed.directPath).toLowerCase(), mtime: st.mtimeMs, score: 100 }];
    } catch {}
  }
  const q = words(parsed.cleanQuery);
  if (!q.length) return [];
  const codes = q.filter((w) => /\d/.test(w) && /[a-z]/.test(w)); // course codes like em5120 must match
  const now = Date.now();
  return fileIndex
    .map((f) => {
      if (parsed.driveHint && !f.full.toUpperCase().startsWith(`${parsed.driveHint}:\\`)) return null;
      let score = scoreName(f.name, q, codes);
      if (score === null) return null;
      score += Math.max(0, 1.5 - (now - f.mtime) / 86_400_000 / 30); // gentle preference for recent files
      return { ...f, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || b.mtime - a.mtime)
    .slice(0, limit);
}

export function findFolders(query, limit = 3) {
  buildIndex();
  const parsed = parseQuery(query);
  if (parsed.directPath) {
    try {
      if (fs.statSync(parsed.directPath).isDirectory()) {
        return [{ full: parsed.directPath, name: path.basename(parsed.directPath).toLowerCase(), depth: 1, score: 100 }];
      }
    } catch {}
  }
  const q = words(parsed.cleanQuery);
  if (!q.length && parsed.driveHint) {
    const drvRoot = `${parsed.driveHint}:\\`;
    return fs.existsSync(drvRoot) ? [{ full: drvRoot, name: `${parsed.driveHint} drive`, depth: 0, score: 50 }] : [];
  }
  if (!q.length) return [];
  const codes = q.filter((w) => /\d/.test(w) && /[a-z]/.test(w));
  return folderIndex
    .map((f) => {
      if (parsed.driveHint && !f.full.toUpperCase().startsWith(`${parsed.driveHint}:\\`)) return null;
      const score = scoreName(f.name, q, codes);
      if (score === null) return null;
      return { ...f, score: score + Math.max(0, 1 - f.depth * 0.2) };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || a.depth - b.depth)
    .slice(0, limit);
}

function whereLabel(fullPath) {
  const rel = path.relative(HOME, path.dirname(fullPath));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    ? rel.split(path.sep).slice(0, 2).join(' / ') || 'your home folder'
    : `${path.parse(fullPath).root[0].toUpperCase()} drive`;
}

export function describe(f) {
  const days = Math.floor((Date.now() - f.mtime) / 86_400_000);
  const when = days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
  return { file: path.basename(f.full), where: whereLabel(f.full), when };
}

export function describeFolder(f) {
  if (/^[a-z]:\\$/i.test(f.full)) return { name: `${f.full[0].toUpperCase()} drive`, where: 'your computer' };
  return { name: path.basename(f.full), where: whereLabel(f.full) };
}
