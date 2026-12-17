// Тонкая обёртка над GitHub REST API: чтение/запись файлов приватного репозитория с данными
// и запуск GitHub Action с Gemini-анализом.

export const DEFAULT_REPO = 'sat1k100500-design/nash-budget-data';
export const DATA_PATH = 'data/budget.json';
export const WORKFLOW = 'gemini.yml';
const API = 'https://api.github.com';

export function getCfg() {
  try { return JSON.parse(localStorage.getItem('nb.cfg') || '{}'); } catch { return {}; }
}
export function setCfg(c) {
  try { localStorage.setItem('nb.cfg', JSON.stringify(c)); } catch { /* приватный режим */ }
}
export const connected = () => { const c = getCfg(); return !!(c.token && c.repo); };

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

async function gh(path, opts = {}) {
  const c = getCfg();
  const res = await fetch(API + path, {
    ...opts,
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${c.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch { /* пусто */ }
    const err = new Error(`GitHub ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

const repo = () => getCfg().repo;

export async function readFile(path) {
  const j = await gh(`/repos/${repo()}/contents/${path}`);
  return { text: b64decode(j.content), sha: j.sha };
}
export async function writeFile(path, text, sha, message) {
  const j = await gh(`/repos/${repo()}/contents/${path}`, {
    method: 'PUT',
    body: JSON.stringify({ message, content: b64encode(text), ...(sha ? { sha } : {}) }),
  });
  return j.content.sha;
}
export async function listDir(path) {
  try { return await gh(`/repos/${repo()}/contents/${path}`); } catch (e) { if (e.status === 404) return []; throw e; }
}
export async function defaultBranch() {
  return (await gh(`/repos/${repo()}`)).default_branch || 'main';
}
export async function dispatchWorkflow() {
  const ref = await defaultBranch();
  await gh(`/repos/${repo()}/actions/workflows/${WORKFLOW}/dispatches`, { method: 'POST', body: JSON.stringify({ ref }) });
}
export async function latestRun() {
  const j = await gh(`/repos/${repo()}/actions/workflows/${WORKFLOW}/runs?per_page=1`);
  return j.workflow_runs?.[0] || null;
}
