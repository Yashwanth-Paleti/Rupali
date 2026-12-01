// Rupali: laptop action server for a Sarvam Voice Agent.
// You call your Sarvam number, the agent decides what to do, and calls these HTTPS tools
// (through a cloudflared tunnel). Only a fixed allowlist of actions exists. No shell input
// from the caller ever reaches a command line.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findFiles, findFolders, describe, describeFolder, parseQuery, buildIndex } from './files.js';
import { searchWeb, fetchPage, findLink, getLastPage, waitPendingSearch } from './web.js';
import { createMonitor } from './monitor.js';
import { createClassroom } from './classroom.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
for (const line of (fs.existsSync(path.join(ROOT, '.env')) ? fs.readFileSync(path.join(ROOT, '.env'), 'utf8') : '').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const PORT = Number(process.env.PORT || 3710);
const TOKEN = process.env.RUPALI_TOKEN || process.env.JARVIS_TOKEN || '';
const OWNER = (process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const ALLOW_NO_CALLER = String(process.env.ALLOW_NO_CALLER || 'true') === 'true';
const OWNER_CALLER_ID = (process.env.OWNER_CALLER_ID || '').trim().toLowerCase();
const OWNER_HASHES = new Set(OWNER ? (() => {
  const ten = OWNER.slice(-10);
  const forms = [OWNER, `+${OWNER}`, ten, `0${ten}`, `+91${ten}`, `91${ten}`, `+91 ${ten}`];
  return forms.flatMap((f) => ['sha256', 'sha1', 'md5'].map((a) => crypto.createHash(a).update(f).digest('hex')));
})() : []);
let lastCaller = ''; // raw id of the most recent caller, shown only on the local /status page
const NOTES = path.join(os.homedir(), 'Documents', 'Rupali Notes.md');

const activity = []; // newest first, shown on the live page
const recent = new Map(); // "action|input" -> { at, result promise }, for burst de-duplication
const DEDUPE_MS = 1500;
const REPEATABLE = new Set(['press_key', 'media_control', 'type_text', 'click_on_screen']);
function record(entry) {
  activity.unshift({ at: new Date().toLocaleTimeString('en-IN'), ...entry });
  activity.length = Math.min(activity.length, 50);
  console.log(`[${activity[0].at}]`, entry.action, JSON.stringify(entry.input || ''), '->', entry.result);
}

// ---------- safe launchers (fixed executables, argument arrays, no shell) ----------
const run = (file, args) => new Promise((resolve) => {
  const p = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
  p.on('error', () => resolve(false));
  p.unref();
  setTimeout(() => resolve(true), 150);
});
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find((p) => fs.existsSync(p));
function getChromeProfiles() {
  try {
    const ls = path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data', 'Local State');
    if (!fs.existsSync(ls)) return [];
    const cache = JSON.parse(fs.readFileSync(ls, 'utf8'))?.profile?.info_cache || {};
    return Object.entries(cache).map(([dir, info]) => ({ dir, name: info.name || dir, gaia: info.gaia_name || '' }));
  } catch { return []; }
}
function findChromeProfile(hint) {
  const q = String(hint || '').trim().toLowerCase().replace(/\b(chrome|profile|account)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!q) return null;
  const profiles = getChromeProfiles();
  return profiles.find((p) => p.dir.toLowerCase() === q || p.name.toLowerCase() === q || p.gaia.toLowerCase() === q)
    || profiles.find((p) => `${p.name} ${p.gaia} ${p.dir}`.toLowerCase().includes(q))
    || null;
}
const openUrl = (url, profileHint = process.env.CHROME_PROFILE || '') => {
  if (!CHROME) return psEnv('Start-Process $env:RUPALI_URL', { RUPALI_URL: url });
  const prof = findChromeProfile(profileHint);
  return run(CHROME, prof ? [`--profile-directory=${prof.dir}`, url] : [url]);
};
const ps = (cmd) => new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-Command', cmd], { windowsHide: true, timeout: 8000 }, (e, out) => resolve(e ? '' : String(out).trim())));
// Fixed PowerShell scripts. Caller-supplied text only ever travels in env vars (RUPALI_*), never in the script.
const psEnv = (script, vars = {}, { detached = false } = {}) => new Promise((resolve) => {
  const env = { ...process.env, ...vars };
  if (detached) {
    const p = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', script], { detached: true, stdio: 'ignore', windowsHide: true, env });
    p.on('error', () => resolve(false)); p.unref(); return setTimeout(() => resolve(true), 150);
  }
  execFile('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 15000, env }, (e) => resolve(!e));
});
const runScreen = (mode, target = '') => new Promise((resolve) => {
  execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'screen.ps1'), '-Mode', mode], {
    windowsHide: true,
    timeout: 8000,
    env: { ...process.env, RUPALI_TARGET: target },
  }, (e, out) => {
    if (e) return resolve({ ok: false, error: 'Could not read the screen.' });
    try { resolve(JSON.parse(String(out).trim())); } catch { resolve({ ok: false, error: 'Could not read the screen.' }); }
  });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SPEAK = 'Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate=0; $s.Speak($env:RUPALI_TEXT)';
const KEY = (vk, times = 1) => `$dll=Join-Path $env:TEMP 'RupaliWin32.dll'; if(Test-Path $dll){Add-Type -Path $dll}else{Add-Type -OutputAssembly $dll -TypeDefinition 'using System;using System.Runtime.InteropServices;namespace RupaliWin32{public static class Native{[DllImport("user32.dll")]public static extern void keybd_event(byte bVk,byte bScan,uint dwFlags,int dwExtraInfo);}}'}; 1..${times} | % { [RupaliWin32.Native]::keybd_event(${vk},0,0,0); Start-Sleep -Milliseconds 20; [RupaliWin32.Native]::keybd_event(${vk},0,2,0); Start-Sleep -Milliseconds 30 }`;
const MEDIA = {
  play: [KEY(0xB3), 'Toggled play and pause.'], pause: [KEY(0xB3), 'Toggled play and pause.'], resume: [KEY(0xB3), 'Toggled play and pause.'],
  next: [KEY(0xB0), 'Skipped to the next track.'], previous: [KEY(0xB1), 'Went back to the previous track.'], back: [KEY(0xB1), 'Went back to the previous track.'],
  'volume up': [KEY(0xAF, 6), 'Turned the volume up.'], louder: [KEY(0xAF, 6), 'Turned the volume up.'],
  'volume down': [KEY(0xAE, 6), 'Turned the volume down.'], quieter: [KEY(0xAE, 6), 'Turned the volume down.'],
  mute: [KEY(0xAD), 'Toggled mute.'], unmute: [KEY(0xAD), 'Toggled mute.'],
};
const TYPE_SCRIPT = 'Add-Type -AssemblyName System.Windows.Forms; $prev = try { [System.Windows.Forms.Clipboard]::GetText() } catch { "" }; [System.Windows.Forms.Clipboard]::SetText($env:RUPALI_TEXT); Start-Sleep -Milliseconds 100; [System.Windows.Forms.SendKeys]::SendWait("^v" + $(if($env:RUPALI_ENTER -eq "1"){"{ENTER}"}else{""})); Start-Sleep -Milliseconds 120; if ($prev) { try { [System.Windows.Forms.Clipboard]::SetText($prev) } catch {} }';
const KEYS = {
  enter: '{ENTER}', return: '{ENTER}', submit: '{ENTER}', tab: '{TAB}', escape: '{ESC}', esc: '{ESC}',
  space: ' ', backspace: '{BACKSPACE}', up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
  'page up': '{PGUP}', 'scroll up': '{PGUP}', 'page down': '{PGDN}', 'scroll down': '{PGDN}',
  'close tab': '^w', 'new tab': '^t', refresh: '^r', reload: '^r',
  back: '%{LEFT}', forward: '%{RIGHT}', 'address bar': '^l', 'search bar': '^l',
  copy: '^c', paste: '^v', 'select all': '^a', undo: '^z', 'switch window': '%{TAB}', 'alt tab': '%{TAB}',
};
const ROUTINES = {
  work: { say: 'Work mode on. Opening VS Code, Gmail and your calendar.', urls: ['https://mail.google.com', 'https://calendar.google.com'], apps: [['explorer.exe', ['vscode:']]] },
  study: { say: 'Study mode on. Lo-fi music and a fresh notepad.', urls: ['https://www.youtube.com/watch?v=jfKfPfyJRdk'], apps: [['notepad.exe', []]] },
  chill: { say: 'Chill mode on. Playing some music.', urls: ['https://www.youtube.com/results?search_query=arijit+singh+best+songs'], apps: [] },
  news: { say: 'Opening today\'s top news.', urls: ['https://news.google.com/home?hl=en-IN&gl=IN&ceid=IN:en'], apps: [] },
  demo: { say: 'Demo mode. Opening Sarvam and the Rupali console.', urls: ['https://www.sarvam.ai', 'http://localhost:3710'], apps: [] },
};

async function readBattery() {
  const raw = await ps('$b=Get-CimInstance Win32_Battery; if($b){"$($b.EstimatedChargeRemaining)|$($b.BatteryStatus)"}else{"none"}');
  if (!raw || raw === 'none') return null;
  const [pct, st] = raw.split('|');
  return { pct: Number(pct), charging: st === '2' || st === '6' || st === '7' || st === '8' || st === '9' };
}
async function readHealth() {
  const freeMB = Math.round(os.freemem() / 1048576);
  const totalMB = Math.round(os.totalmem() / 1048576);
  const raw = await ps('$cpu=(Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average; $disks=@(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object { @{ id=$_.DeviceID; freeGB=[math]::Round($_.FreeSpace/1GB,1) } }); $top=(Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 1).ProcessName; @{cpu=$cpu; topApp=$top; disks=$disks} | ConvertTo-Json -Compress');
  let extra = {};
  try { extra = raw ? JSON.parse(raw) : {}; } catch {}
  return {
    cpu: typeof extra.cpu === 'number' ? Math.round(extra.cpu) : null,
    freeMB,
    totalMB,
    pctFree: Math.round((freeMB / totalMB) * 100),
    topApp: extra.topApp || '',
    disks: Array.isArray(extra.disks) ? extra.disks : (extra.disks ? [extra.disks] : []),
  };
}
let startAppsCache = { at: 0, list: [] };
async function getStartApps(force = false) {
  if (!force && startAppsCache.list.length && Date.now() - startAppsCache.at < 10 * 60_000) return startAppsCache.list;
  const raw = await ps('Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress');
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    startAppsCache = { at: Date.now(), list: Array.isArray(parsed) ? parsed : [parsed] };
  } catch {}
  return startAppsCache.list;
}
async function findStartApp(query) {
  const q = norm(query);
  if (!q) return null;
  const apps = await getStartApps();
  const qWords = q.split(/\s+/).filter(Boolean);
  return apps.find((a) => a.Name?.toLowerCase() === q)
    || apps.find((a) => a.Name?.toLowerCase().startsWith(q))
    || apps.find((a) => a.Name?.toLowerCase().includes(q))
    || apps.find((a) => qWords.every((w) => a.Name?.toLowerCase().includes(w)))
    || null;
}
// Classroom submission is owner-confirmed on the call (prepare, then confirm) and stays in
// dry-run unless CLASSROOM_SUBMIT is set to attach or live in .env.
const classroom = createClassroom({ root: ROOT, env: process.env });
const monitor = createMonitor({
  root: ROOT,
  env: process.env,
  record: (e) => record(e),
  battery: readBattery,
  health: readHealth,
  onAlert: (msg) => { if (!monitor.status().configured) psEnv(SPEAK, { RUPALI_TEXT: msg }, { detached: true }); },
});
const FOCUS_MUSIC = 'https://www.youtube.com/watch?v=jfKfPfyJRdk';

const SITES = {
  youtube: 'https://www.youtube.com', gmail: 'https://mail.google.com', google: 'https://www.google.com',
  whatsapp: 'https://web.whatsapp.com', linkedin: 'https://www.linkedin.com', github: 'https://github.com',
  maps: 'https://maps.google.com', 'google maps': 'https://maps.google.com', calendar: 'https://calendar.google.com',
  'google calendar': 'https://calendar.google.com', drive: 'https://drive.google.com', 'google drive': 'https://drive.google.com',
  twitter: 'https://x.com', x: 'https://x.com', instagram: 'https://www.instagram.com', amazon: 'https://www.amazon.in',
  flipkart: 'https://www.flipkart.com', irctc: 'https://www.irctc.co.in', cricbuzz: 'https://www.cricbuzz.com',
  chatgpt: 'https://chatgpt.com', claude: 'https://claude.ai', perplexity: 'https://www.perplexity.ai',
  wikipedia: 'https://www.wikipedia.org', sarvam: 'https://indus.sarvam.ai', netflix: 'https://www.netflix.com', spotify: 'https://open.spotify.com',
};
// App name -> [executable, args]. Fixed strings only.
const APPS = {
  notepad: ['notepad.exe', []], calculator: ['calc.exe', []], calc: ['calc.exe', []],
  chrome: ['cmd.exe', ['/c', 'start', '', 'chrome']], browser: ['cmd.exe', ['/c', 'start', '', 'chrome']],
  'vs code': ['explorer.exe', ['vscode:']], vscode: ['explorer.exe', ['vscode:']], 'visual studio code': ['explorer.exe', ['vscode:']], code: ['explorer.exe', ['vscode:']],
  'file explorer': ['explorer.exe', []], explorer: ['explorer.exe', []], files: ['explorer.exe', []],
  downloads: ['explorer.exe', [path.join(os.homedir(), 'Downloads')]], documents: ['explorer.exe', [path.join(os.homedir(), 'Documents')]],
  paint: ['mspaint.exe', []], camera: ['explorer.exe', ['microsoft.windows.camera:']], spotify: ['explorer.exe', ['spotify:']],
  settings: ['explorer.exe', ['ms-settings:']], 'task manager': ['taskmgr.exe', []], terminal: ['cmd.exe', ['/c', 'start', '', 'wt']],
  'command prompt': ['cmd.exe', ['/c', 'start', '', 'cmd']], cmd: ['cmd.exe', ['/c', 'start', '', 'cmd']],
  powershell: ['cmd.exe', ['/c', 'start', '', 'powershell']],
  wifi: ['explorer.exe', ['ms-settings:network-wifi']], 'wi-fi': ['explorer.exe', ['ms-settings:network-wifi']],
  bluetooth: ['explorer.exe', ['ms-settings:bluetooth']], display: ['explorer.exe', ['ms-settings:display']],
  sound: ['explorer.exe', ['ms-settings:sound']], audio: ['explorer.exe', ['ms-settings:sound']],
  'battery settings': ['explorer.exe', ['ms-settings:batterysaver']], 'windows update': ['explorer.exe', ['ms-settings:windowsupdate']],
  'control panel': ['control.exe', []], 'device manager': ['explorer.exe', ['devmgmt.msc']],
  'snipping tool': ['explorer.exe', ['ms-screenclip:']], 'recycle bin': ['explorer.exe', ['shell:RecycleBinFolder']],
  word: ['cmd.exe', ['/c', 'start', '', 'winword']], excel: ['cmd.exe', ['/c', 'start', '', 'excel']],
  powerpoint: ['cmd.exe', ['/c', 'start', '', 'powerpnt']], kivi: ['cmd.exe', ['/c', 'start', '', 'kivi']],
};
const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 300);
const norm = (s) => clean(s).toLowerCase().replace(/^(the|my)\s+/, '').replace(/[.!?]+$/, '');

const FAST_APP_SITES = new Set(['youtube', 'gmail', 'google', 'whatsapp', 'maps', 'google maps', 'calendar', 'google calendar', 'drive', 'google drive', 'twitter', 'x', 'instagram', 'netflix', 'spotify', 'chatgpt', 'claude', 'sarvam']);

async function findYouTubeIds(query) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
  try {
    const html = await (await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-IN,en;q=0.9' },
      signal: AbortSignal.timeout(4500),
    })).text();
    const ids = [...html.matchAll(/"(?:videoRenderer|compactVideoRenderer|gridVideoRenderer)":\s*\{\s*"videoId":\s*"([\w-]{11})"/g)].map((m) => m[1]);
    if (ids.length) return [...new Set(ids)];
    const any = html.match(/"videoId":"([\w-]{11})"/)?.[1];
    if (any) return [any];
  } catch {}
  try {
    const res = await searchWeb(`${query} site:youtube.com/watch`);
    const ids = (res.results || []).map((r) => r.url.match(/[?&]v=([\w-]{11})/)?.[1]).filter(Boolean);
    if (ids.length) return ids;
  } catch {}
  return [];
}
const ACTIONS = {
  async open_website({ input }) {
    const [sitePart = '', profilePart = ''] = clean(input).split('|').map((s) => s.trim());
    const q = norm(sitePart);
    if (!q) return 'Which website should I open?';
    let url = SITES[q];
    if (!url && /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(q)) url = `https://${q}`;
    if (!url && /^https?:\/\/\S+$/i.test(sitePart)) url = sitePart;
    if (!url) return ACTIONS.web_search({ input: clean(input) });
    if (FAST_APP_SITES.has(q)) {
      await openUrl(url, profilePart);
      return `Opened ${q} in Chrome.`;
    }
    const [, page] = await Promise.all([openUrl(url, profilePart), fetchPage(url, 2500).catch(() => null)]);
    const summary = page?.description || page?.text?.slice(0, 260) || '';
    return summary ? `Opened ${page.title || q} in Chrome. ${summary}` : `Opened ${q} in Chrome.`;
  },
  async web_search({ input }) {
    const [queryPart = '', profilePart = ''] = clean(input).split('|').map((s) => s.trim());
    const q = queryPart;
    if (!q) return 'What should I search for?';
    const [, res] = await Promise.all([
      openUrl(`https://www.google.com/search?q=${encodeURIComponent(q)}`, profilePart),
      searchWeb(q).catch(() => null),
    ]);
    if (res?.results?.length) {
      const top = res.results.slice(0, 3).map((x, i) => `${i + 1}. ${x.text}: ${x.snippet}`).join(' ');
      return `Showing Google results for ${q} in Chrome. Top results: ${top}`;
    }
    return `Searching Google for ${q} in Chrome.`;
  },
  async play_youtube({ input }) {
    const q = clean(input);
    if (!q) return 'What should I play?';
    const ids = await findYouTubeIds(q);
    const id = ids[0] || null;
    await openUrl(id ? `https://www.youtube.com/watch?v=${id}` : `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`);
    return id ? `Playing ${q} on YouTube.` : `Opened YouTube results for ${q}.`;
  },
  async open_app({ input }) {
    const q = norm(input);
    if (!q || q === 'none') return 'Which app, folder or operation should I open?';
    const app = APPS[q];
    if (app) {
      const ok = await run(app[0], app[1]);
      return ok ? `Opened ${q}.` : `I tried to open ${q} but it did not start.`;
    }
    if (SITES[q]) return ACTIONS.open_website({ input: q });
    if (/^[a-z]\s*drive$/i.test(q) || /\b(folder|directory|drive)\b/i.test(q)) return ACTIONS.open_folder({ input });
    const startApp = await findStartApp(q);
    if (startApp?.AppID) {
      const ok = await run('explorer.exe', [`shell:AppsFolder\\${startApp.AppID}`]);
      return ok ? `Opened ${startApp.Name}.` : `I tried to open ${startApp.Name} but it did not start.`;
    }
    await buildIndex();
    if (findFolders(q, 1).length) return ACTIONS.open_folder({ input });
    if (findFiles(q, 1).length) return ACTIONS.find_file({ input });
    return `I couldn't find an app, folder or tool named ${q} on your laptop.`;
  },
  async take_note({ input }) {
    const text = clean(input);
    if (!text) return 'What should I write down?';
    fs.mkdirSync(path.dirname(NOTES), { recursive: true });
    if (!fs.existsSync(NOTES)) fs.writeFileSync(NOTES, '# Rupali Notes\n\n');
    fs.appendFileSync(NOTES, `- ${new Date().toLocaleString('en-IN')}: ${text}\n`);
    return `Noted: ${text}.`;
  },
  async read_notes() {
    if (!fs.existsSync(NOTES)) return 'You have no notes yet.';
    const lines = fs.readFileSync(NOTES, 'utf8').split('\n').filter(l => l.startsWith('- ')).slice(-5);
    if (!lines.length) return 'You have no notes yet.';
    return `Your last ${lines.length} notes: ` + lines.map(l => l.replace(/^- [^:]+:\d\d:\d\d(?:\s?[ap]m)?:\s*/i, '').replace(/^- /, '')).join('. ') + '.';
  },
  async show_notes() {
    if (!fs.existsSync(NOTES)) return 'You have no notes yet.';
    await run('notepad.exe', [NOTES]);
    return 'Your notes are open on the screen.';
  },
  async system_status() {
    const raw = await ps('$b=Get-CimInstance Win32_Battery; if($b){"$($b.EstimatedChargeRemaining)|$($b.BatteryStatus)"}else{"none"}');
    const now = new Date();
    const time = now.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
    const date = now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' });
    let battery = 'no battery reading';
    if (raw && raw !== 'none') {
      const [pct, st] = raw.split('|');
      battery = `battery at ${pct} percent, ${st === '2' ? 'charging' : 'on battery power'}`;
    }
    return `It is ${time} on ${date}. The laptop is on, ${battery}.`;
  },
  async system_health() {
    const [h, b] = await Promise.all([readHealth(), readBattery()]);
    const diskText = h.disks.map((d) => `${d.id.replace(':', '')} drive ${d.freeGB} GB free`).join(', ');
    const warnings = [];
    if (typeof h.cpu === 'number' && h.cpu >= 85) warnings.push(`high CPU at ${h.cpu}%`);
    if (h.freeMB <= 700) warnings.push(`low free memory (${h.freeMB} MB)`);
    if (b && !b.charging && b.pct <= 20) warnings.push(`low battery (${b.pct}%)`);
    for (const d of h.disks) if (d.freeGB < 5) warnings.push(`low space on ${d.id} (${d.freeGB} GB)`);
    const summary = `CPU is at ${h.cpu ?? 'unknown'} percent, ${h.freeMB} megabytes of ${h.totalMB} megabytes RAM free${h.topApp ? `, heaviest app is ${h.topApp}` : ''}${diskText ? `, ${diskText}` : ''}.`;
    return warnings.length ? `Heads up, I noticed ${warnings.join(' and ')}. ${summary}` : `Everything looks healthy. ${summary}`;
  },
  async lock_screen() {
    setTimeout(() => run('rundll32.exe', ['user32.dll,LockWorkStation']), 1500);
    return 'Locking your laptop now.';
  },

  // ----- the "wow" set: fixed keys, fixed URLs, or text that is only spoken/displayed -----
  async media_control({ input }) {
    const q = norm(input).replace(/^(the )?(music|song|video)\s*/, '').trim() || 'play';
    const hit = MEDIA[q] || Object.entries(MEDIA).find(([k]) => q.includes(k))?.[1];
    if (!hit) return 'I can play or pause, skip to next or previous, turn the volume up or down, or mute.';
    await psEnv(hit[0]);
    return hit[1];
  },
  async speak_on_laptop({ input }) {
    const text = clean(input);
    if (!text) return 'What should the laptop say?';
    await psEnv(SPEAK, { RUPALI_TEXT: text }, { detached: true });
    return `The laptop is saying: ${text}`;
  },
  async type_text({ input }) {
    const raw = clean(input);
    if (!raw || norm(raw) === 'none') return 'What should I type?';
    const enter = /\|\s*(enter|search|submit)\s*$/i.test(raw);
    const text = raw.replace(/\s*\|\s*(enter|search|submit)\s*$/i, '').trim();
    if (!text) return 'What should I type?';
    const ok = await psEnv(TYPE_SCRIPT, { RUPALI_TEXT: text, RUPALI_ENTER: enter ? '1' : '0' });
    if (!ok) return 'I could not type on the screen.';
    return enter ? `Typed ${text} and pressed enter.` : `Typed ${text}.`;
  },
  async press_key({ input }) {
    const q = norm(input).replace(/_/g, ' ');
    const seq = KEYS[q];
    if (!seq) return `I can press enter, tab, escape, space, scroll down, scroll up, new tab, close tab, refresh, back, or switch window.`;
    const ok = await psEnv('Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($env:RUPALI_KEY)', { RUPALI_KEY: seq });
    return ok ? `Pressed ${q}.` : `I could not press ${q}.`;
  },
  async read_screen() {
    const r = await runScreen('read');
    if (!r.ok) return r.error || 'I could not see an active window on the screen.';
    const names = (r.items || []).slice(0, 12).map((i) => i.name);
    if (!names.length) return `On ${r.window}, I don't see any clickable buttons or fields right now.`;
    return `On ${r.window}, I see: ${names.join(', ')}. Tell me which one to click.`;
  },
  async click_on_screen({ input }) {
    const raw = clean(input);
    if (!raw || norm(raw) === 'none') return 'Which button or item should I click?';
    const [target, ...rest] = raw.split('|').map((s) => s.trim());
    if (!rest.length && /\b(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th)\s+(video|song|result|link)\b/i.test(target)) {
      const scr = await runScreen('url');
      const ytQuery = scr.url?.match(/youtube\.com\/results\?[^#]*search_query=([^&]+)/i)?.[1];
      if (ytQuery) {
        const ids = await findYouTubeIds(decodeURIComponent(ytQuery.replace(/\+/g, ' ')));
        const idxMap = { first: 0, '1st': 0, second: 1, '2nd': 1, third: 2, '3rd': 2, fourth: 3, '4th': 3, fifth: 4, '5th': 4 };
        const ord = target.toLowerCase().match(/\b(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th)\b/)?.[1];
        const vid = ids[idxMap[ord] ?? 0] || ids[0];
        if (vid) {
          await openUrl(`https://www.youtube.com/watch?v=${vid}`);
          return `Playing the ${ord || 'first'} video on YouTube.`;
        }
      }
      return ACTIONS.open_link({ input: target });
    }
    const r = await runScreen('click', target);
    if (!r.ok) return r.error || `I couldn't find ${target} on the screen.`;
    if (rest.length) {
      await sleep(150);
      const typed = await ACTIONS.type_text({ input: rest.join(' | ') });
      return `Clicked ${r.clicked}. ${typed}`;
    }
    return `Clicked ${r.clicked} on ${r.window}.`;
  },
  async read_page({ input }) {
    const q = norm(input);
    const wantsCurrent = !q || ['none', 'current', 'this', 'page', 'site', 'website', 'screen', 'this page', 'this site'].includes(q);
    let url = '';
    let fallbackText = '';
    if (!wantsCurrent) {
      url = SITES[q] || (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(q) ? `https://${q}` : (/^https?:\/\/\S+$/i.test(clean(input)) ? clean(input) : ''));
      if (!url) return ACTIONS.web_search({ input: clean(input) });
      await openUrl(url);
    } else {
      const scr = await runScreen('url');
      if (scr.ok && scr.url) url = scr.url;
      if (scr.ok && scr.text) fallbackText = scr.text;
    }
    if (url) {
      try {
        const page = await fetchPage(url);
        const linkList = page.links.slice(0, 6).map((l) => l.text).join(', ');
        const body = page.description || page.text.slice(0, 900) || fallbackText;
        return `${page.title || url}. ${body}${linkList ? ` Links on page: ${linkList}.` : ''}`;
      } catch {}
    }
    if (fallbackText) return `On the screen: ${fallbackText.slice(0, 900)}`;
    const prev = getLastPage();
    if (prev.text) return `${prev.title}. ${prev.text.slice(0, 900)}`;
    return 'I could not read text from this page.';
  },
  async open_link({ input }) {
    const q = clean(input);
    if (!q || norm(q) === 'none') return 'Which link should I open?';
    await waitPendingSearch();
    if (!getLastPage().links.length) {
      const scr = await runScreen('url');
      if (scr.ok && scr.url) await fetchPage(scr.url).catch(() => null);
    }
    const link = findLink(q);
    if (!link) return ACTIONS.click_on_screen({ input: q });
    const [, page] = await Promise.all([openUrl(link.url), fetchPage(link.url, 4000).catch(() => null)]);
    const body = page?.description || page?.text?.slice(0, 650) || '';
    return body ? `Opened ${page.title || link.text}. ${body}` : `Opened ${link.text}.`;
  },
  async switch_window({ input }) {
    const q = clean(input);
    if (!q || norm(q) === 'none') {
      await psEnv('Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("%{TAB}")');
      return 'Switched to the previous window.';
    }
    const r = await runScreen('focus', q);
    if (!r.ok) return r.error || `I couldn't find a window or tab named ${q}.`;
    return `Switched to ${r.switched}.`;
  },
  async open_profile({ input }) {
    if (!CHROME) return 'Google Chrome is not installed.';
    const raw = clean(input);
    const profiles = getChromeProfiles();
    if (!raw || ['none', 'list', 'all', 'show'].includes(norm(raw))) {
      if (!profiles.length) return 'I could not find any saved Chrome profiles.';
      const names = [...new Set(profiles.map((p) => p.name))];
      return `Your Chrome profiles are: ${names.join(', ')}. Tell me which one to open.`;
    }
    const [profPart = '', sitePart = ''] = raw.split('|').map((s) => s.trim());
    const prof = findChromeProfile(profPart);
    if (!prof) {
      const names = [...new Set(profiles.map((p) => p.name))];
      return `I couldn't find a Chrome profile matching ${profPart}. Available profiles: ${names.join(', ')}.`;
    }
    const siteKey = norm(sitePart);
    const url = SITES[siteKey] || (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(siteKey) ? `https://${siteKey}` : '');
    await run(CHROME, url ? [`--profile-directory=${prof.dir}`, url] : [`--profile-directory=${prof.dir}`]);
    return url ? `Opened ${sitePart} in your ${prof.name} Chrome profile.` : `Opened your ${prof.name} Chrome profile.`;
  },
  async take_screenshot() {
    const dir = path.join(os.homedir(), 'Pictures', 'Rupali');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `screenshot-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.png`);
    const ok = await psEnv('Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left,$b.Top,0,0,$bmp.Size); $bmp.Save($env:RUPALI_PATH)', { RUPALI_PATH: file });
    if (!ok || !fs.existsSync(file)) return 'I could not take the screenshot.';
    return 'Screenshot taken and saved in your Pictures, Rupali folder.';
  },
  async set_timer({ input }) {
    const q = clean(input).toLowerCase();
    const n = Number(q.match(/(\d+(?:\.\d+)?)/)?.[1] || 0);
    if (!n) return 'For how many minutes?';
    const secs = Math.round(/sec/.test(q) ? n : /hour/.test(q) ? n * 3600 : n * 60);
    if (secs > 6 * 3600) return 'I can set timers up to 6 hours.';
    const label = clean(input).replace(/^\s*\d+(?:\.\d+)?\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)?\s*(for|to)?\s*/i, '').trim();
    const msg = label ? `Timer done: ${label}` : 'Your timer is done';
    await psEnv(`Start-Sleep -Seconds ([int]$env:RUPALI_SECS); ${SPEAK}`, { RUPALI_SECS: String(secs), RUPALI_TEXT: msg }, { detached: true });
    const human = secs < 60 ? `${secs} seconds` : `${Math.round(secs / 60)} minutes`;
    return `Timer set for ${human}${label ? ` for ${label}` : ''}. The laptop will speak when it's done.`;
  },
  async draft_email({ input }) {
    const raw = clean(input);
    if (!raw) return 'Who is the email to, and what should it say?';
    const [to = '', subject = '', ...bodyParts] = raw.split('|').map((s) => s.trim());
    const u = new URL('https://mail.google.com/mail/');
    u.searchParams.set('view', 'cm'); u.searchParams.set('fs', '1');
    if (/@/.test(to)) u.searchParams.set('to', to);
    u.searchParams.set('su', subject || (/@/.test(to) ? '' : to));
    u.searchParams.set('body', bodyParts.join(' | '));
    await openUrl(u.toString());
    return 'The email draft is open in Gmail. I have not sent it, check it and press send yourself.';
  },
  async directions({ input }) {
    const q = clean(input);
    if (!q) return 'Where do you want to go?';
    await openUrl(`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(q)}`);
    return `Directions to ${q} are on the screen.`;
  },
  async weather({ input }) {
    const place = !clean(input) || norm(input) === 'none' ? 'Hyderabad' : clean(input);
    await openUrl(`https://www.google.com/search?q=${encodeURIComponent('weather ' + place)}`);
    return `Weather for ${place} is on the screen.`;
  },
  async run_routine({ input }) {
    const q = norm(input).replace(/\s*mode$/, '');
    const r = ROUTINES[q];
    if (!r) return `I know these modes: ${Object.keys(ROUTINES).join(', ')}.`;
    for (const app of r.apps) await run(app[0], app[1]);
    for (const u of r.urls) { await openUrl(u); await sleep(300); }
    return r.say;
  },

  // ----- the two headline tasks -----
  async find_file({ input }) {
    const q = clean(input);
    if (!q || norm(q) === 'none') return 'Which file should I look for?';
    await buildIndex();
    const parsed = parseQuery(q);
    if (parsed.wantFolder || (parsed.driveHint && !/\.[a-z0-9]{2,5}$/i.test(q))) {
      const folderHits = findFolders(q, 3);
      if (folderHits.length) return ACTIONS.open_folder({ input: q });
    }
    const hits = findFiles(q, 3);
    if (!hits.length) {
      const folderHits = findFolders(q, 3);
      if (folderHits.length) return ACTIONS.open_folder({ input: q });
      return `I couldn't find a file or folder matching ${q}.`;
    }
    const best = describe(hits[0]);
    await run('explorer.exe', [hits[0].full]); // opens with its default app; only document/media types are indexed
    const others = hits.length > 1 ? ` I also found ${hits.length - 1} similar file${hits.length > 2 ? 's' : ''}, ask if it's not the right one.` : '';
    return `Opened ${best.file} from ${best.where}, last edited ${best.when}.${others}`;
  },
  async open_folder({ input }) {
    const q = clean(input);
    if (!q || norm(q) === 'none') return 'Which folder should I open?';
    await buildIndex();
    const hits = findFolders(q, 3);
    if (!hits.length) return `I couldn't find a folder matching ${q}.`;
    const best = describeFolder(hits[0]);
    await run('explorer.exe', [hits[0].full]);
    const others = hits.length > 1 ? ` I also found ${hits.length - 1} similar folder${hits.length > 2 ? 's' : ''}, ask if it's not the right one.` : '';
    return `Opened the ${best.name} folder in ${best.where}.${others}`;
  },
  async focus_session({ input }) {
    const raw = clean(input);
    const mins = Math.min(180, Math.max(1, Number(raw.match(/(\d+)\s*(?:min|minute)/i)?.[1] || raw.match(/^(\d+)/)?.[1] || 25)));
    const topic = raw.replace(/\d+\s*(minutes?|mins?)?/i, '').replace(/^\s*(for|on|of)\s+/i, '').replace(/\b(focus|session|study)\b/gi, '').trim();
    let opened = '';
    if (topic && norm(topic) !== 'none') {
      const hit = findFiles(topic, 1)[0];
      if (hit) { await run('explorer.exe', [hit.full]); opened = ` I opened ${describe(hit).file}.`; }
    }
    await openUrl(FOCUS_MUSIC);
    const label = topic && norm(topic) !== 'none' ? topic : 'your focus session';
    setTimeout(async () => {
      await psEnv(SPEAK, { RUPALI_TEXT: `Time is up. ${mins} minutes on ${label} done. Take a short break.` }, { detached: true });
      await monitor.callOwner(`Boss, it's Rupali. Your ${mins} minute focus session on ${label} is done. Great work. Take a five minute break, then tell me if you want another round.`, `focus session done: ${label}`);
    }, mins * 60_000);
    return `Focus session started: ${mins} minute${mins === 1 ? '' : 's'} on ${label}.${opened} Focus music is playing. I'll call you when the time is up.`;
  },

  // ----- deadlines (Rupali calls you before they are due) -----
  async add_deadline({ input }) {
    const r = monitor.add(input);
    return r.error || r.text;
  },
  async list_deadlines() { return monitor.spokenList(); },
  async finish_deadline({ input }) { return monitor.finish(input); },

  // ----- Google Classroom: prepare reads the assignment and file back; confirm only after a yes -----
  async classroom_due() { return classroom.spokenDue(); },
  async submit_assignment({ input }) { return classroom.prepare(input); },
  async confirm_submission() { return classroom.confirm(); },
  async submission_status() { return classroom.submissionStatus(); },
};
const ALIASES = { open_site: 'open_website', website: 'open_website', search: 'web_search', youtube: 'play_youtube', play: 'play_youtube', app: 'open_app', open_task: 'open_app', run_operation: 'open_app', operation: 'open_app', software: 'open_app', program: 'open_app', note: 'take_note', notes: 'read_notes', status: 'system_status', battery: 'system_status', health: 'system_health', check_system: 'system_health', pc_health: 'system_health', system_check: 'system_health', whats_wrong: 'system_health', lock: 'lock_screen', media: 'media_control', volume: 'media_control', say: 'speak_on_laptop', speak: 'speak_on_laptop', type: 'type_text', write: 'type_text', key: 'press_key', shortcut: 'press_key', scroll: 'press_key', screen: 'read_screen', see_screen: 'read_screen', inspect_screen: 'read_screen', read: 'read_page', describe_page: 'read_page', summarize_page: 'read_page', link: 'open_link', follow_link: 'open_link', click: 'click_on_screen', click_button: 'click_on_screen', press_button: 'click_on_screen', tap: 'click_on_screen', fill: 'click_on_screen', enter_text: 'click_on_screen', fill_blank: 'click_on_screen', type_in: 'click_on_screen', switch: 'switch_window', focus_window: 'switch_window', window: 'switch_window', switch_tab: 'switch_window', profile: 'open_profile', chrome_profile: 'open_profile', switch_profile: 'open_profile', screenshot: 'take_screenshot', timer: 'set_timer', email: 'draft_email', maps: 'directions', routine: 'run_routine', mode: 'run_routine', file: 'find_file', open_file: 'find_file', folder: 'open_folder', open_dir: 'open_folder', open_directory: 'open_folder', drive: 'open_folder', focus: 'focus_session', deadline: 'add_deadline', remind: 'add_deadline', deadlines: 'list_deadlines', submitted: 'finish_deadline', done: 'finish_deadline' };

// ---------- auth ----------
function authorise(req, body) {
  const auth = req.headers.authorization || '';
  const given = auth.replace(/^Bearer\s+/i, '') || req.headers['x-rupali-token'] || req.headers['x-jarvis-token'] || body.token || '';
  if (!TOKEN || given.length !== TOKEN.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN))) return 'bad token';
  const raw = String(req.headers['x-caller'] || body.caller || body.user_identifier || '').trim();
  if (!OWNER && !OWNER_CALLER_ID) return null;
  if (!raw) return ALLOW_NO_CALLER ? null : 'no caller number';
  lastCaller = raw;
  // Sarvam passes a hashed caller id, not the number. Accept the configured owner hash, or a
  // hash of the owner's number in a common format; plain numbers are compared on the last 10 digits.
  if (OWNER_CALLER_ID && raw.toLowerCase() === OWNER_CALLER_ID) return null;
  if (/^[0-9a-f]{32,}$/i.test(raw)) return OWNER_HASHES.has(raw.toLowerCase()) ? null : `caller ${raw.slice(0, 6)}… is not the owner`;
  const digits = raw.replace(/\D/g, '');
  if (OWNER && digits.length >= 10 && digits.slice(-10) === OWNER.slice(-10)) return null;
  return `caller …${digits.slice(-2) || raw.slice(-2)} is not the owner`;
}

// ---------- http ----------
const PAGE = fs.readFileSync(path.join(ROOT, 'live.html'), 'utf8');
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // Anything arriving through the Cloudflare tunnel carries cf-connecting-ip. The console and
  // activity feed are for this laptop's screen only; the tunnel exposes just /action and /tools.
  const viaTunnel = Boolean(req.headers['cf-connecting-ip']);
  if (viaTunnel && req.method === 'GET') return json(res, 404, { result: 'Not found' });
  if (req.method === 'GET' && url.pathname === '/status') {
    return json(res, 200, { owner: OWNER ? `…${OWNER.slice(-2)}` : null, lock: Boolean(OWNER || OWNER_CALLER_ID), lastCaller, allowNoCaller: ALLOW_NO_CALLER, actions: Object.keys(ACTIONS), phone: process.env.RUPALI_PHONE || process.env.JARVIS_PHONE || '' });
  }
  if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
  if (req.method === 'GET' && url.pathname === '/activity') return json(res, 200, activity);
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true });

  // Console-only endpoints (this laptop's screen): deadlines and a test call. Never via the tunnel.
  if (url.pathname.startsWith('/monitor')) {
    if (viaTunnel) return json(res, 404, { result: 'Not found' });
    if (req.method === 'GET') return json(res, 200, monitor.status());
    let raw = ''; for await (const c of req) { raw += c; if (raw.length > 5000) break; }
    let b = {}; try { b = JSON.parse(raw || '{}'); } catch {}
    if (url.pathname === '/monitor/add') { const r = monitor.add(`${b.title || ''} | ${b.when || ''}`); return json(res, r.error ? 400 : 200, { result: r.error || r.text }); }
    if (url.pathname === '/monitor/done') return json(res, 200, { result: monitor.finish(b.id) });
    if (url.pathname === '/monitor/test-call') return json(res, 200, await monitor.callOwner(b.message || "Boss, it's Rupali. This is a test of your urgent call. Everything is working.", 'test call'));
    return json(res, 404, { result: 'Unknown endpoint' });
  }

  const m = url.pathname.match(/^\/tools\/([a-z_]+)$/) || (url.pathname === '/action' ? [null, null] : null);
  if (!m) return json(res, 404, { result: 'Unknown endpoint' });

  let body = {};
  if (req.method !== 'GET') {
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 20000) break; }
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = { input: raw }; }
  }
  for (const [k, v] of url.searchParams) if (body[k] === undefined) body[k] = v;

  let name = String(m[1] || body.action || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  name = ALIASES[name] || name;
  const input = body.input ?? body.query ?? body.text ?? body.name ?? body.url ?? body.app ?? body.site ?? body.note ?? '';

  const denied = authorise(req, body);
  if (denied) { record({ action: name || '?', input, result: `REFUSED (${denied})`, refused: true }); return json(res, 401, { result: 'Not authorised.' }); }

  const fn = ACTIONS[name];
  if (!fn) return json(res, 400, { result: `I can't do ${name || 'that'} yet.` });

  // The voice agent can fire the same tool call several times in a burst. Run it once,
  // answer the repeats with the first result (skip dedupe for repeatable UI/media actions).
  const key = `${name}|${norm(input)}`;
  const prev = !REPEATABLE.has(name) && recent.get(key);
  if (prev && Date.now() - prev.at < DEDUPE_MS) {
    const result = await prev.result;
    return json(res, 200, { ok: true, result });
  }
  if (recent.size > 200) for (const [k, v] of recent) if (Date.now() - v.at > DEDUPE_MS) recent.delete(k);
  const pending = fn({ input });
  if (!REPEATABLE.has(name)) {
    recent.set(key, { at: Date.now(), result: pending.catch(() => 'Something went wrong on the laptop.') });
  }

  const callerRaw = String(req.headers['x-caller'] || body.caller || body.user_identifier || '').replace(/\D/g, '');
  const caller = callerRaw ? `…${callerRaw.slice(-2)}` : 'no caller id';
  try {
    const result = await pending;
    record({ action: name, input, result, caller });
    json(res, 200, { ok: true, result });
  } catch (e) {
    record({ action: name, input, result: `ERROR ${e.message}` });
    monitor.reportIssue?.(`${name} failed: ${e.message}`).catch(() => {});
    json(res, 500, { ok: false, result: 'Something went wrong on the laptop.' });
  }
}).listen(PORT, () => {
  console.log(`Rupali action server on http://localhost:${PORT}  owner=${OWNER ? OWNER.slice(0, 4) + '…' : 'NOT SET'}  token=${TOKEN ? 'set' : 'MISSING'}  outbound=${monitor.status().configured ? 'ready' : 'dry-run'}`);
  monitor.start();
  setTimeout(() => buildIndex(true), 2000); // warm the file index so the first "find my file" is fast
  setTimeout(() => getStartApps(true).catch(() => {}), 3000); // warm Start Menu apps so "open any app" is fast
  // Reading Classroom takes a minute or more, so keep a fresh copy ready for calls.
  const warmClassroom = () => classroom.openList({ fresh: true }).catch((e) => console.log('Classroom refresh failed:', e.message.split(/\r?\n/)[0]));
  // Classroom is opt-in: it opens a Chrome window you sign in to once. Set CLASSROOM_SUBMIT in .env to turn it on.
  if (process.env.CLASSROOM_SUBMIT) {
    setTimeout(warmClassroom, 5000);
    setInterval(warmClassroom, 20 * 60_000);
  }
});
