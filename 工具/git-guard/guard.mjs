import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const home = path.dirname(fileURLToPath(import.meta.url));
// 状态目录必须可切换：打包版面板进程和它启动的监视器/状态线程要落在同一个目录
// （%APPDATA%\git-quiet-helper\state）。原先这里是常量，面板一直读安装目录的 .state，
// 监视器写的事务门禁在界面上既看不到也清不掉。
let state = path.resolve(process.env.GIT_GUARD_STATE || path.join(home, '.state'));
export function useStateDir(dir) {
  if (dir) { state = path.resolve(dir); env.GIT_GUARD_STATE = state; }
  return state;
}
const ignoreDirs = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'out', '.next', '.tmp', '.state', 'coverage', '.cache', 'backup', 'backups', '备份']);
const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' };
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[name];
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const key = s => sha(Buffer.from(s));
function identityPath(value) {
  const p = path.normalize(path.resolve(value));
  return process.platform === 'win32' ? p.toLowerCase().replace(/^[a-z]:/, drive => drive.toUpperCase()) : p;
}
function canonical(repo) { return identityPath(fs.realpathSync.native(path.resolve(repo))); }
function repoKey(repo) { return key(canonical(repo)); }
const gitExe = arg('--git-exe', process.env.GIT_GUARD_GIT || 'git');
const pwshArg = arg('--pwsh-exe', process.env.GIT_GUARD_PWSH || '');
env.GIT_GUARD_GIT = gitExe;
env.GIT_GUARD_PWSH = pwshArg;
// 弹窗宿主：显式指定优先；否则优先 PowerShell 7（启动快），没有就退回 Windows 自带的 5.1。
// 只有 5.1 的机器很常见（Windows 自带，pwsh 要另装），硬性要求 7 会让「装完不能弹窗」。
// 解析只做一次，且只在真要弹窗时才跑，不影响首轮快照。
let shellResolved = null;
function shellPath() {
  if (pwshArg) return pwshArg;
  if (shellResolved) return shellResolved;
  const candidates = ['pwsh'];
  if (process.platform === 'win32') {
    candidates.push(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), 'powershell.exe');
  }
  for (const exe of candidates) {
    try {
      const probe = spawnSync(exe, ['-NoProfile', '-Command', 'exit 0'], { windowsHide: true, stdio: 'ignore', timeout: 15000 });
      if (!probe.error && probe.status === 0) { shellResolved = exe; return exe; }
    } catch (e) {}
  }
  shellResolved = 'pwsh';   // 都找不到：保留原行为，前置检查会挡住启动监视
  return shellResolved;
}
export function shellPathForDisplay() { return shellPath(); }
function git(repo, args, options = {}) {
  const p = spawnSync(gitExe, args, { cwd: repo, env: { ...env, ...options.env }, input: options.input, maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 45000 });
  if (p.error || p.status !== 0) throw new Error((p.stderr || '').toString().trim() || p.error?.message || `git ${args[0]} failed (${p.status})`);
  return options.buffer ? p.stdout : p.stdout.toString('utf8').trim();
}
function selectedIndexRecords(repo, index, paths) {
  const wanted = new Set(paths), records = [];
  const bytes = git(repo, ['ls-files', '--stage', '-z'], { env: { GIT_INDEX_FILE: index }, buffer: true });
  for (let start = 0, end; (end = bytes.indexOf(0, start)) >= 0; start = end + 1) {
    const tab = bytes.indexOf(9, start);
    if (tab >= start && tab < end && wanted.has(bytes.subarray(tab + 1, end).toString('utf8'))) records.push(bytes.subarray(start, end + 1));
  }
  return Buffer.concat(records);
}
// 索引条目（mode + sha + stage）与某次提交里同一路径的条目对照，用来判断
// 「索引还停在提交前的旧值」还是「失败之后用户自己重新暂存过」。恢复清理绝不能碰后者。
function indexEntryMap(bytes) {
  const map = new Map();
  for (let start = 0, end; (end = bytes.indexOf(0, start)) >= 0; start = end + 1) {
    const record = bytes.subarray(start, end).toString('utf8');
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    if (meta.length < 3) continue;
    map.set(record.slice(tab + 1), meta[0] + ' ' + meta[1] + ' ' + meta[2]);
  }
  return map;
}
function treeEntryMap(repo, commit, paths) {
  const map = new Map();
  let bytes;
  try { bytes = git(repo, ['ls-tree', '-z', commit, '--'].concat(paths), { buffer: true }); }
  catch (e) { return map; }
  for (let start = 0, end; (end = bytes.indexOf(0, start)) >= 0; start = end + 1) {
    const record = bytes.subarray(start, end).toString('utf8');
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    if (meta.length < 3) continue;
    // 树里的条目没有 stage 概念，对齐时按索引条目的格式补一个 stage 0，否则永远比不相等。
    map.set(record.slice(tab + 1), meta[0] + ' ' + meta[2] + ' 0');
  }
  return map;
}
function isUntrackedWorktree(repo, name, trackedPaths) {
  if (!name.endsWith('/')) return false;
  const relative = name.slice(0, -1), dir = path.join(repo, relative);
  if (trackedPaths.some(p => p === relative || p.startsWith(relative + '/'))) return false;
  try {
    const entry = fs.lstatSync(dir), marker = fs.lstatSync(path.join(dir, '.git'));
    if (!entry.isDirectory() || entry.isSymbolicLink() || (!marker.isDirectory() && !marker.isFile())) return false;
    return canonical(git(dir, ['rev-parse', '--show-toplevel'])) === canonical(dir);
  } catch { return false; }
}
function output(value) { console.log(JSON.stringify(value, null, 2)); }
function save(name, value) { fs.mkdirSync(state, { recursive: true }); const tmp = path.join(state, `${name}.${crypto.randomUUID()}.tmp`); fs.writeFileSync(tmp, JSON.stringify(value)); fs.renameSync(tmp, path.join(state, name)); }
function load(name, fallback = null) { try { return JSON.parse(fs.readFileSync(path.join(state, name), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } }

// ── 活动记录 ────────────────────────────────────────────────
// 状态目录里的 append-only JSONL：面板「活动」页靠它回答「刚刚发生了什么」。
// 提交、弹窗、跳过、稍后、作废、运行标记、清理、失败都会记一条；写入失败不能影响主流程。
function activityPath() { return path.join(state, 'activity.jsonl'); }
export function appendActivity(event) {
  try {
    fs.mkdirSync(state, { recursive: true });
    // 升级、改配置、崩溃重开都会重启监视：10 分钟内重复的「监视启动」不再记，
    // 否则活动页第一屏全是这一条，用户真正要找的记录被挤下去。
    if (event && event.kind === 'monitor-start') {
      const last = readActivity(1)[0];
      if (last && last.kind === 'monitor-start' && Date.now() - Date.parse(last.time) < 600000) return;
    }
    fs.appendFileSync(activityPath(), JSON.stringify({ time: new Date().toISOString(), ...event }) + '\n', 'utf8');
  } catch (e) {}
}
export function readActivity(limit = 200) {
  try {
    const lines = fs.readFileSync(activityPath(), 'utf8').split('\n').filter(Boolean);
    const items = [];
    for (const line of lines.slice(-Math.max(1, limit))) { try { items.push(JSON.parse(line)); } catch (e) {} }
    return items.reverse();               // 新的在前，界面直接渲染
  } catch (e) { return []; }
}
// 运行标记是「外部自动化占住这个仓库」的闸：一直没有 end 就会永远挡住提醒。
// 超过这个时长只标成「疑似残留」提示用户，不自动删——删闸是安全动作，得人点。
const STALE_MARKER_HOURS = 12;
function fmtWhen(ms) { const d = new Date(ms), two = n => String(n).padStart(2, '0'); return `${d.getMonth() + 1}-${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}`; }
function fmtSpan(hours) {
  if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${Math.round(hours % 24)} 小时`;
  if (hours >= 1) return `${Math.round(hours)} 小时`;
  return `${Math.max(1, Math.round(hours * 60))} 分钟`;   // 刚开始的标记不能说成「已 1 小时」
}
// 面板「现在为什么没提醒」：把静默挡在路上的东西逐条说出来。
// 只读状态目录，不拉 git 进程（仓库快照由调用方算好传进来）。
export function stateBlockers(repo, view, options = {}) {
  const now = Date.now(), out = [], repoId = repoKey(repo);
  let runs = {};
  try { runs = load(runName(repo), {}) || {}; } catch (e) {}
  for (const [token, info] of Object.entries(runs)) {
    const started = info && info.started ? Date.parse(info.started) : NaN;
    const hours = Number.isFinite(started) ? Math.max(0, (now - started) / 3600000) : null;
    out.push({
      kind: 'marker', token: token, started: info && info.started || null, hours: hours,
      stale: hours !== null && hours >= STALE_MARKER_HOURS,
      short: '运行标记未结束',
      text: '运行标记 ' + token + ' 未结束' + (hours !== null ? '（已 ' + fmtSpan(hours) + '）' : '') + '，提交和提醒都会被它挡住'
    });
  }
  try { if (fs.existsSync(path.join(state, transactionName(repo)))) out.push({ kind: 'gate', short: '提交未收尾', text: '上次提交收尾没做完，事务门禁还在；先处理掉才会恢复提醒' }); } catch (e) {}
  try { if (load('recovery-' + repoId + '.json')) out.push({ kind: 'recovery', short: '需人工核对', text: '存在提交恢复记录：说明那笔提交的树或父提交与授权不一致，必须人工核对' }); } catch (e) {}
  let snooze = null;
  try { snooze = load('snooze-' + repoId + '.json', null); } catch (e) {}
  if (snooze && Number.isFinite(snooze.until) && now < snooze.until) out.push({ kind: 'snooze', until: snooze.until, short: '稍后提醒中', text: '你选了「稍后提醒」，' + fmtWhen(snooze.until) + ' 前完全不处理' });
  if (view && view.version) {
    let skipped = {}, rejected = {};
    try { skipped = load('skip-' + repoId + '.json', {}) || {}; } catch (e) {}
    try { rejected = load('cooldown-' + repoId + '.json', {}) || {}; } catch (e) {}
    if (skipped[view.version]) out.push({ kind: 'skip', short: '本次不提交', text: '这个版本你选过「本次不提交」；文件再变才会重新提醒' });
    const at = rejected[view.version];
    if (Number.isFinite(at)) {
      const until = at + (Number(options.cooldownSeconds) || 7200) * 1000;
      if (now < until) out.push({ kind: 'cooldown', until: until, short: '冷却中', text: '提醒窗口关过了，' + fmtWhen(until) + ' 之后才会再提醒' });
    }
  }
  // 提交被打断会留下 .git/index.lock，之后所有 git 操作都被挡住；超过 1 分钟才提示，
  // 正常 git 操作只会持有几毫秒，不该闪一下就说「残留」。
  try {
    const lockPath = repoSkeleton(repo).index + '.lock';
    const ageMs = now - fs.statSync(lockPath).mtimeMs;
    if (ageMs > 60000) out.push({ kind: 'lock', path: lockPath, ageMs: ageMs, short: '索引锁未清理', text: '残留的 index.lock（' + Math.round(ageMs / 60000) + ' 分钟前），确认没有其它 git 操作后可以清理' });
  } catch (e) {}
  return out;
}

// 状态目录只增不减会越积越多：清掉早就没用的记录（默认 30 天）。
// 只清「明确过期」的诊断/冷却类文件；事务、恢复、审批、窗口这些还可能有用的，一律不碰。
export function pruneStateFiles(days = 30) {
  const cutoff = Date.now() - Math.max(1, Number(days) || 30) * 86400000, removed = [];
  let names = [];
  try { names = fs.readdirSync(state); } catch (e) { return { removed: removed }; }
  for (const name of names) {
    if (!/^(invalid|attempt|result|cooldown|skip|snooze)-/.test(name)) continue;
    const file = path.join(state, name);
    try { if (fs.statSync(file).mtimeMs < cutoff) { fs.unlinkSync(file); removed.push(name); } } catch (e) {}
  }
  return { removed: removed };
}

// 清理「明确的索引锁文件」。调用方必须先让用户确认此刻没有别的 git 操作在跑，
// 因为删掉正在使用的锁会让那次 git 操作写坏索引。
export function clearIndexLock(repo) {
  const target = canonical(repo);
  const lockPath = repoSkeleton(target).index + '.lock';
  let removed = false;
  try { fs.unlinkSync(lockPath); removed = true; }
  catch (e) { if (e.code !== 'ENOENT') throw new Error('删除索引锁失败：' + e.message); }
  if (removed) appendActivity({ kind: 'lock-clear', repo: target, path: lockPath });
  return { repo: target, path: lockPath, removed: removed };
}
// 钩子不能缓存：core.hooksPath 和钩子文件都可能在同一进程内被改动（测试和用户都会这么干），
// 缓存会让「装了 pre-commit 却没被拦住」这种安全判断失真。
function hooks(repo) {
  let dir;
  try { dir = git(repo, ['config', '--path', '--get', 'core.hooksPath']); } catch { dir = git(repo, ['rev-parse', '--git-path', 'hooks']); }
  dir = path.resolve(repo, dir);
  const names = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction', 'post-rewrite'];
  return names.filter(n => { try { const s = fs.statSync(path.join(dir, n)); return s.isFile() && (process.platform === 'win32' || !!(s.mode & 0o111)); } catch (e) { if (e.code === 'ENOENT') return false; throw e; } });
}
function excluded(repo, name) {
  const absolute = identityPath(path.resolve(repo, name)), statePath = identityPath(state), segments = name.replaceAll('\\', '/').split('/');
  return absolute === statePath || absolute.startsWith(statePath + path.sep) || segments.some(s => ignoreDirs.has(s.toLowerCase()) || /^backup[-_]|[-_]backup$|^备份/.test(s));
}
function fileHash(repo, name) {
  const p = path.join(repo, name);
  try { const s = fs.lstatSync(p); if (!s.isFile() || s.isSymbolicLink()) return 'unsupported'; return sha(fs.readFileSync(p)); }
  catch (e) { if (e.code === 'ENOENT') return 'deleted'; throw e; }
}
// 仓库骨架（仓库根、git 目录、索引路径、拆分索引）在一个进程内不会变。
// 本机每次 git 调用固定开销约 170 毫秒，次数才是主要成本，这里省下 3 次并整体缓存。
const skeletonCache = new Map();
function repoSkeleton(repo) {
  const hit = skeletonCache.get(repo);
  if (hit) return hit;
  const raw = git(repo, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'index', '--shared-index-path']);
  let value = null;
  try {
    const lines = raw.split('\n');
    // rev-parse 的输出顺序由 git 内部决定，不保证等于参数顺序：逐项核对特征，对不上就退回逐项查询
    if (lines.length >= 3 && lines[0] && lines[1] && lines[2]) {
      const top = canonical(lines[0]), gitDir = canonical(lines[1]), index = path.resolve(repo, lines[2]);
      if (top === repo && fs.existsSync(gitDir) && (fs.existsSync(index) || !fs.existsSync(path.join(gitDir, 'index')))) {
        value = { top, gitDir, index, shared: lines.slice(3).join('\n') };
      }
    }
  } catch (e) { value = null; }
  if (!value) {
    value = {
      top: canonical(git(repo, ['rev-parse', '--show-toplevel'])),
      gitDir: canonical(git(repo, ['rev-parse', '--absolute-git-dir'])),
      index: path.resolve(repo, git(repo, ['rev-parse', '--git-path', 'index'])),
      shared: git(repo, ['rev-parse', '--shared-index-path'])
    };
  }
  skeletonCache.set(repo, value);
  return value;
}

export function snapshot(repo, selected) {
  repo = canonical(repo);
  const skel = repoSkeleton(repo);
  if (skel.top !== repo) throw new Error('路径不是 Git 工作树根');
  let head = null; let branch = '';
  const DETACHED = '分离 HEAD 或分支检查失败：当前未在任何分支上，提交会丢失。请先 git switch 回到一个分支，已阻断';
  // 一次 status 顺带取回分支头行，省掉 symbolic-ref 与 show-ref 两次进程
  // 头行形如：## main、## main...origin/main、## No commits yet on main、## HEAD (no branch)
  const raw = git(repo, ['status', '--porcelain=v1', '--branch', '-z', '--untracked-files=all'], { buffer: true });
  const entries = raw.toString('utf8').split('\0');
  const header = entries.length && entries[0].startsWith('## ') ? entries.shift() : '';
  let unborn = false;
  if (header) {
    const rest = header.slice(3);
    // 游离 HEAD 下提交不会落在任何分支上，这里直接阻断，并说明用户该做什么
    if (rest === 'HEAD (no branch)') throw new Error(DETACHED);
    if (rest.startsWith('No commits yet on ')) { unborn = true; branch = rest.slice('No commits yet on '.length).trim(); }
    else { const dots = rest.indexOf('...'); branch = (dots >= 0 ? rest.slice(0, dots) : rest).trim(); }
    // 引用名里不允许空白，出现空白说明头行不是我们能认的形式，交给回退路径
    if (!branch || /\s/.test(branch)) branch = '';
  }
  if (process.env.GIT_GUARD_NO_BRANCH_HEADER) branch = '';   // 供测试强制走回退路径
  if (!branch) {
    // 回退：头行不可解析时逐项查询（多两次进程，只在异常格式下发生）
    let ref;
    try { ref = git(repo, ['symbolic-ref', '-q', 'HEAD']); } catch { throw new Error(DETACHED); }
    branch = ref.replace(/^refs\/heads\//, '');
    const refProbe = spawnSync(gitExe, ['show-ref', '--verify', '--quiet', ref], { cwd: repo, env, windowsHide: true, timeout: 45000 });
    if (refProbe.status === 0) head = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']);
    else if (refProbe.status !== 1) throw new Error('HEAD 检查失败，不能当作未首提交');
  } else if (!unborn) {
    head = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']);
  }
  // 一次 ls-files 同时拿到阶段信息与 skip-worktree 标记：每项形如 "H 100644 <sha> <stage>\t<path>"
  const listed = git(repo, ['ls-files', '--stage', '-v', '-z'], { buffer: true }).toString('utf8').split('\0').filter(Boolean);
  const stageEntries = listed.map(x => x.slice(2));
  const trackedPaths = stageEntries.map(x => x.slice(x.indexOf('\t') + 1));
  const changes = []; const reasons = [], nestedWorktrees = [];
  // 忽略目录只对「未跟踪」的文件生效：仓库里已经跟踪的 dist/build 产物是用户的真实内容，
  // 静默丢掉会让这些改动既不提醒、也永远提交不了（0.8.20 修）。
  const trackedSet = new Set(trackedPaths);
  const ignored = function (name) { return !trackedSet.has(name) && excluded(repo, name); };
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i]; if (!item) continue;
    const code = item.slice(0, 2), name = item.slice(3);
    if (/[RC]/.test(code)) { const from = entries[++i]; if (!ignored(name) || !ignored(from)) { reasons.push('重命名或复制状态暂不支持'); changes.push({ code, path: name, from, hash: fileHash(repo, name) }); } continue; }
    if (ignored(name)) continue;
    if (code === '??' && isUntrackedWorktree(repo, name, trackedPaths)) { nestedWorktrees.push(name.slice(0, -1)); continue; }
    const hash = fileHash(repo, name); if (hash === 'unsupported') reasons.push(`不支持的文件类型：${name}`);
    changes.push({ code, path: name, hash });
  }
  // 同一路径可能同时出现两条：典型是 git rm --cached（索引里删掉、工作区变成未跟踪）。
  // 合并成一条，否则批准范围重复，validate 会永远报「提交范围为空、重复」把仓库卡死。
  const merged = new Map();
  for (const item of changes) {
    const prev = merged.get(item.path);
    if (!prev) { merged.set(item.path, item); continue; }
    // 留「工作区还有内容」的那条（?? / M），它才是真正要提交的内容；纯删除状态会误导人
    if (prev.code === 'D ' && item.code !== 'D ') merged.set(item.path, item);
  }
  if (merged.size !== changes.length) {
    changes.length = 0; changes.push(...merged.values());
    // 这类状态含糊：索引里已删、工作区还留着。工具不能替用户决定「恢复跟踪」还是「彻底移除」，
    // 但必须把话说清楚，否则用户只会看到看不懂的「提交范围…重复」。
    reasons.push('同一路径既被从索引删除、又还留在工作区（git rm --cached 后常见）：请先手工决定 git add 恢复跟踪，还是提交这个删除');
  }
  const paths = selected || changes.map(x => x.path);
  if (!Array.isArray(paths)) throw new Error('提交范围必须是文件路径数组');
  const selectedPaths = new Set(paths), changedPaths = new Set(changes.map(x => x.path));
  if ((selected && paths.length === 0) || selectedPaths.size !== paths.length || paths.some(p => typeof p !== 'string' || !changedPaths.has(p))) reasons.push('提交范围为空、重复或包含未展示改动');
  for (const c of changes.filter(x => selectedPaths.has(x.path))) {
    if (c.code !== '??' && c.code[0] !== ' ' && c.code[1] !== ' ') reasons.push(`部分暂存或冲突：${c.path}`);
    if (/[U]/.test(c.code)) reasons.push(`冲突状态：${c.path}`);
  }
  const foundHooks = hooks(repo); if (foundHooks.length) reasons.push(`存在提交相关 hook：${foundHooks.join(', ')}`);
  if (listed.some(x => x[0] === 'S' || x[0] === x[0].toLowerCase())) reasons.push('存在 skip-worktree 或 assume-unchanged，已阻断');
  if (skel.shared) reasons.push('拆分索引暂不支持');
  if (stageEntries.some(x => x.startsWith('160000 '))) reasons.push('含子模块的仓库暂不支持');
  const gitDir = skel.gitDir;
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) if (fs.existsSync(path.join(gitDir, marker))) reasons.push(`Git 操作进行中：${marker}`);
  const index = skel.index;
  let indexHash = 'missing'; try { indexHash = sha(fs.readFileSync(index)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const view = { repo, gitDir, head, branch, indexHash, changes, paths, reasons, hooks: foundHooks, nestedWorktrees };
  return { ...view, version: sha(Buffer.from(JSON.stringify(view))) };
}
export function scan(root) {
  const repos = [], errors = [];
  function walk(dir) {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { errors.push({ path: dir, error: e.message }); return; }
    if (entries.some(x => x.name === '.git' && (x.isDirectory() || x.isFile()))) {
      try { const s = snapshot(dir); repos.push({ repo: s.repo, branch: s.branch, head: s.head, changes: s.changes.length, reasons: s.reasons, nestedWorktrees: s.nestedWorktrees }); } catch (e) { errors.push({ path: dir, error: e.message }); }
    }
    for (const entry of entries) if (entry.isDirectory() && !entry.isSymbolicLink() && !ignoreDirs.has(entry.name)) walk(path.join(dir, entry.name));
  }
  walk(path.resolve(root)); return { root: path.resolve(root), repos, errors, status: errors.length ? '检查失败' : repos.length ? '发现仓库' : '未发现仓库' };
}
function runName(repo) { return `run-${repoKey(repo)}.json`; }

// 提交做完但收尾没做完就断电/被强杀时，会留下事务门禁，之后这个仓库的提交全部被挡住。
// 清除属安全关键操作：只读诊断先证明「那笔提交确实落在 HEAD 历史里」，才允许清理。
export function recoveryReport(repo) {
  repo = canonical(repo);
  const transactionFile = path.join(state, transactionName(repo));
  const recoveryFile = path.join(state, `recovery-${repoKey(repo)}.json`);
  const runLockFile = path.join(state, runName(repo) + '.lock');
  const transaction = load(transactionName(repo)), recovery = load(`recovery-${repoKey(repo)}.json`);
  const report = {
    repo, stateDir: state, transactionFile, transaction, recoveryFile, recovery,
    runLock: fs.existsSync(runLockFile), runMarkers: Object.keys(runState(repo)).length,
    canClear: false, reason: ''
  };
  if (recovery) { report.reason = '存在提交恢复记录：说明该笔提交的树或父提交与授权不一致，必须人工核对，工具不自动处理'; return report; }
  // 没有事务就到此为止：界面每次轮询都会查一次，这条路必须不拉 git 进程
  if (!transaction) {
    report.canClear = report.runLock;
    report.reason = report.runLock ? '没有未收尾的事务，只剩一个空的运行锁，可以清理' : '没有未收尾的事务，无需处理';
    return report;
  }
  // worktree / 拆分索引下真实索引不在 <repo>/.git/index，锁路径必须跟着索引走
  let indexLock = path.join(repo, '.git', 'index.lock');
  try { indexLock = repoSkeleton(repo).index + '.lock'; } catch (e) {}
  if (fs.existsSync(indexLock)) {
    let ageMs = 0;
    try { ageMs = Date.now() - fs.statSync(indexLock).mtimeMs; } catch (e) {}
    report.indexLock = indexLock;
    report.indexLockStale = ageMs > 60000;
    report.reason = report.indexLockStale
      ? '检测到 ' + Math.round(ageMs / 60000) + ' 分钟前的 index.lock（多半是提交被打断留下的）；确认没有其它 git 操作后，可在「活动」页点清理'
      : '检测到 index.lock，说明此刻有提交正在进行；请先停止监视并确认没有 git 操作再试';
    return report;
  }
  let head = '';
  try { head = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']); } catch (e) { head = ''; }
  if (transaction.commit) {
    try { git(repo, ['cat-file', '-e', transaction.commit + '^{commit}']); }
    catch (e) { report.reason = '事务记录里的提交对象已不存在，需人工核对'; return report; }
    let reachable = false;
    try { git(repo, ['merge-base', '--is-ancestor', transaction.commit, 'HEAD']); reachable = true; } catch (e) { reachable = false; }
    if (!reachable) { report.reason = `提交 ${String(transaction.commit).slice(0, 7)} 不在当前 HEAD 的历史里，无法证明它已生效，需人工核对`; return report; }
    report.canClear = true;
    report.reason = `提交 ${String(transaction.commit).slice(0, 7)} 已在当前分支历史里，可以清理残留并修正索引`;
    return report;
  }
  if (head && head === transaction.previousHead) {
    report.canClear = true;
    report.reason = '事务还没产生提交且 HEAD 未变化，可以清理残留';
    return report;
  }
  report.reason = '事务没有记录提交，但 HEAD 已经变化，无法判断，需人工核对';
  return report;
}

export function clearRecovery(repo, options = {}) {
  const report = recoveryReport(repo);
  if (!report.canClear) throw new Error(report.reason);
  const target = canonical(repo);
  const removed = [];
  // 只在该笔提交确实落地、而索引可能还停在提交前时，才把索引对齐到 HEAD。
  // 关键：失败之后用户可能已经重新暂存/修改过同一路径，这部分绝不能被 HEAD 覆盖。
  // 事务里记了提交前的索引条目，逐个路径比一次，只修「仍是提交前旧值」的那些。
  let repaired = true;
  if (report.transaction && report.transaction.commit && Array.isArray(report.transaction.paths) && report.transaction.paths.length) {
    const paths = report.transaction.paths;
    try {
      const skeleton = repoSkeleton(target);
      const head = treeEntryMap(target, report.transaction.commit, paths);
      const current = indexEntryMap(selectedIndexRecords(target, skeleton.index, paths));
      const before = typeof report.transaction.indexBefore === 'string'
        ? indexEntryMap(Buffer.from(report.transaction.indexBefore, 'base64'))
        : null;
      const stale = [], kept = [], unknown = [];
      for (const p of paths) {
        const now = current.get(p) || '', want = head.get(p) || '';
        if (now === want) continue;                          // 已经和提交一致，无需修
        if (!before) { unknown.push(p); continue; }           // 旧事务没有基线，不敢猜
        if (now === (before.get(p) || '')) stale.push(p);     // 仍是提交前旧值：安全对齐
        else kept.push(p);                                    // 提交后被改过/重新暂存：保持原样
      }
      if (unknown.length) {
        report.indexRepaired = false;
        report.indexError = '这次事务没有记录提交前的索引基线，无法确认这些路径是否被重新暂存，未改动索引：' + unknown.join('、');
        repaired = false;
      } else {
        if (stale.length) {
          git(target, ['reset', '-q', 'HEAD', '--'].concat(stale));
          const after = indexEntryMap(selectedIndexRecords(target, skeleton.index, stale));
          const bad = stale.filter(p => (after.get(p) || '') !== (head.get(p) || ''));
          if (bad.length) throw new Error('索引对齐后仍有差异：' + bad.join('、'));
          report.indexRepaired = true;
          report.indexRepairedPaths = stale;
        } else report.indexRepaired = true;
        if (kept.length) report.indexKeptPaths = kept;
      }
    } catch (e) {
      report.indexRepaired = false;
      report.indexError = e.message;
      repaired = false;
    }
  }
  // 索引没修好就不能解除门禁：否则旧索引会被当成新的反向改动提交上去，用户还以为已经清理成功。
  if (!repaired) return { ...report, cleared: false };
  const candidates = [report.transactionFile, path.join(state, runName(target) + '.lock')];
  if (report.transaction && report.transaction.attemptFile) candidates.push(report.transaction.attemptFile);
  for (const file of candidates) {
    if (!file) continue;
    if (!path.resolve(file).startsWith(path.resolve(state) + path.sep)) continue;
    try { if (fs.existsSync(file)) { fs.unlinkSync(file); removed.push(path.basename(file)); } } catch (e) {}
  }
  // 事务文件删不掉就等于门禁还在，不能谎报清理成功。
  if (report.transactionFile && fs.existsSync(report.transactionFile)) {
    return { ...report, cleared: false, indexError: '事务文件无法删除，门禁仍然有效：' + report.transactionFile };
  }
  appendActivity({ kind: 'recover', repo: target, repaired: report.indexRepairedPaths || [], kept: report.indexKeptPaths || [] });
  return { ...report, cleared: true, removed: removed };
}
function transactionName(repo) { return `transaction-${repoKey(repo)}.json`; }
function runState(repo) { return load(runName(repo), {}); }
export function busy(repo) { return fs.existsSync(path.join(state, transactionName(repo))) || fs.existsSync(path.join(state, runName(repo) + '.lock')) || Object.keys(runState(repo)).length > 0; }
export function marker(repo, action, token) {
  if (!token) throw new Error('必须指定运行标记 token');
  fs.mkdirSync(state, { recursive: true });
  repo = canonical(repo);
  const name = runName(repo), lock = path.join(state, name + '.lock');
  fs.closeSync(fs.openSync(lock, 'wx'));
  try {
    const all = load(name, {});
    if (action === 'begin') all[token] = { started: new Date().toISOString() }; else if (action === 'end') { if (!all[token]) throw new Error('运行标记不存在'); delete all[token]; } else throw new Error('未知标记操作');
    save(name, all); appendActivity({ kind: action === 'begin' ? 'marker-begin' : 'marker-end', repo, token }); return { repo, busy: Object.keys(all).length > 0 };
  } finally { fs.unlinkSync(lock); }
}
export function createApproval(repo, paths, message = '保存本地修改') {
  if (!Array.isArray(paths) || !paths.length) throw new Error('必须明确指定非空文件范围');
  if (typeof message !== 'string' || !message.trim() || /[\r\n]/.test(message)) throw new Error('提交说明不能为空且须为单行');
  return { ...snapshot(repo, paths), message, id: crypto.randomUUID() };
}
// 提交身份是纯前置条件：缺了它 git commit 必然失败。提前拦下，避免白白写下事务门禁把后续提交全部卡死。
export function ensureIdentity(repo) {
  try { git(canonical(repo), ['var', 'GIT_AUTHOR_IDENT']); }
  catch (e) { throw new Error('Git 还没有配置提交身份，无法提交。先执行：git config --global user.name "你的名字"，再执行 git config --global user.email "你的邮箱"'); }
}


// 版本号里含 .git/index 的哈希，而 git 只要刷新一次 stat 缓存就会改它（这是常态，不是用户改动）。
// 所以版本变化时还要看内容到底变没变：文件状态码、路径、内容哈希、HEAD、分支都没变，就不该作废确认。
function approvalScope(a) {
  const paths = Array.isArray(a && a.paths) ? a.paths : [];
  return new Set(paths.length ? paths : (a && a.changes || []).map(x => x.path));
}
// 只比这份确认真正覆盖的文件：弹窗上列的是哪几个文件，就只对哪几个负责。
// 以前拿整仓改动比，用户在同一个仓库里改了别的文件，这份确认就被判失效——
// 但提交本来也只提交列出的那些路径（提交树由 workIndex 单独构建），无关文件变不变都不影响结果。
export function sameContent(a, b) {
  if (!a || !b) return false;
  if (a.repo !== b.repo || a.head !== b.head || a.branch !== b.branch) return false;
  const scope = approvalScope(a);
  const key = x => x.code + '\0' + x.path + '\0' + x.hash;
  const pick = list => (list || []).filter(x => scope.has(x.path)).map(key).sort().join('\n');
  return pick(a.changes) === pick(b.changes);
}
// 给用户看清楚「是哪个文件变了」，而不是只丢一句「有修改」
export function contentDiff(a, b) {
  const scope = approvalScope(a);
  const key = x => x.code + '\0' + x.path + '\0' + x.hash;
  const before = new Map((a && a.changes || []).filter(x => scope.has(x.path)).map(x => [x.path, key(x)]));
  const after = new Map((b && b.changes || []).filter(x => scope.has(x.path)).map(x => [x.path, key(x)]));
  const changed = [];
  for (const [path, k] of before) { const now = after.get(path); if (now === undefined) changed.push(`${path}（已还原或移出）`); else if (now !== k) changed.push(path); }
  for (const path of after.keys()) if (!before.has(path)) changed.push(path);
  return changed;
}

export function validate(approval) {
  if (!Array.isArray(approval.paths) || !approval.paths.length) throw new Error('必须明确指定非空文件范围');
  ensureIdentity(approval.repo);
  if (approval.id) {
    const invalid = load(`invalid-${approval.id}.json`);
    if (invalid) {
      const where = invalid.detail ? `（${invalid.detail}）` : '';
      throw new Error(`弹窗后观察到修改${where}，旧确认失效`);
    }
  }
  if (fs.existsSync(path.join(state, transactionName(approval.repo)))) throw new Error(`前次提交事务尚未完成，门禁保持：${path.join(state, transactionName(approval.repo))}`);
  if (load(`recovery-${repoKey(approval.repo)}.json`)) throw new Error('前次提交需要人工检查索引恢复记录');
  const s = snapshot(approval.repo, approval.paths);
  if (s.version !== approval.version && !sameContent(approval, s)) throw new Error('版本已变化，旧确认失效');
  if (s.reasons.length) throw new Error(s.reasons.join('；'));
  if (busy(s.repo)) throw new Error('运行标记尚未结束或协调锁未释放');
  return s;
}
function preflightIndex(index) {
  const parent = path.dirname(index), probes = [];
  try {
    fs.accessSync(parent, fs.constants.W_OK);
    try {
      const stat = fs.lstatSync(index);
      if (!stat.isFile() || !(stat.mode & 0o222)) throw new Error('索引不是普通可写文件或处于只读状态');
      fs.accessSync(index, fs.constants.W_OK);
      const fd = fs.openSync(index, 'r+'); fs.closeSync(fd);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const prefix = path.join(parent, `git-guard-publish-probe-${crypto.randomUUID()}`);
    for (const suffix of ['.a', '.b']) { const name = prefix + suffix; fs.closeSync(fs.openSync(name, 'wx')); probes.push(name); }
    fs.renameSync(probes[0], probes[1]);
    fs.unlinkSync(probes[1]); probes.length = 0;
  } catch (e) { throw new Error(`索引只读或不可发布，未创建提交：${e.message}`); }
  finally { for (const name of probes) try { fs.unlinkSync(name); } catch {} }
}
export function commit(approval) {
  // validate 内部已经取过快照并校验过版本与阻断原因，这里直接复用：
  // 两次快照之间没有任何写操作，重算一次只是多花约 1 秒。
  const before = validate(approval);
  const repo = before.repo;
  // 必须和 validate() 用同一把尺子：version 里含索引哈希，外部 git 进程刷新一次 stat（内容没变）
  // 就会让 version 变化。这里若严格比对，弹窗会一直显示可提交、点下去却永远失败。
  if (before.version !== approval.version && !sameContent(approval, before)) throw new Error('版本已变化，旧确认失效');
  if (before.reasons.length) throw new Error(before.reasons.join('；'));
  if (busy(repo)) throw new Error('运行标记尚未结束');
  if (!approval.message || /[\r\n]/.test(approval.message)) throw new Error('提交说明不能为空且须为单行');
  const index = repoSkeleton(repo).index;
  const lock = index + '.lock'; let locked = false, runLocked = false, committed = null, preserve = false, commitCreated = false, indexPublished = false;
  fs.mkdirSync(state, { recursive: true });
  const id = crypto.randomUUID(), workIndex = path.join(state, `work-${id}.index`), nextIndex = path.join(state, `next-${id}.index`);
  const runLock = path.join(state, runName(repo) + '.lock');
  const attempt = `attempt-${key(`${repo}:${approval.id || approval.version}:${approval.message}`)}.json`;
  const transaction = transactionName(repo), transactionFile = path.join(state, transaction);
  // 记下「提交前这些路径在真实索引里的条目」：恢复清理时只有当前条目仍等于它，
  // 才说明索引没被人动过、可以安全对齐到 HEAD；否则说明失败后有人重新暂存过。
  const indexBefore = selectedIndexRecords(repo, index, approval.paths).toString('base64');
  const transactionRecord = { status: 'prepared', repo, previousHead: before.head, branch: before.branch, approvalId: approval.id, paths: approval.paths, message: approval.message, nextIndex, workIndex, indexBefore, attemptFile: path.join(state, attempt), time: new Date().toISOString() };
  let transactionOwned = false, transactionReady = false;
  try {
    fs.closeSync(fs.openSync(runLock, 'wx')); runLocked = true;
    if (Object.keys(runState(repo)).length) throw new Error('运行标记尚未结束');
    fs.closeSync(fs.openSync(lock, 'wx')); locked = true;
    preflightIndex(index);
    // 这里原本会再做一次完整快照比对版本。它守的窗口只有「拿到锁到开始暂存」这几毫秒，
    // 而下面第 340 行的快照是在暂存之后、发布索引之前做的内容级比对，覆盖同一风险且更严格；
    // 本机一次快照约 0.5 秒，这一步纯属重复，去掉不降低安全性。
    fs.writeFileSync(path.join(state, attempt), JSON.stringify({ status: 'started', repo, previousHead: before.head, paths: approval.paths, nextIndex }), { flag: 'wx' });
    if (before.head) git(repo, ['read-tree', before.head], { env: { GIT_INDEX_FILE: workIndex } }); else git(repo, ['read-tree', '--empty'], { env: { GIT_INDEX_FILE: workIndex } });
    const pathInput = Buffer.from(approval.paths.join('\0') + '\0');
    git(repo, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: { GIT_INDEX_FILE: workIndex }, input: pathInput });
    if (fs.existsSync(index)) fs.copyFileSync(index, nextIndex); else git(repo, ['read-tree', '--empty'], { env: { GIT_INDEX_FILE: nextIndex } });
    git(repo, ['update-index', '--force-remove', '-z', '--stdin'], { env: { GIT_INDEX_FILE: nextIndex }, input: pathInput });
    const records = selectedIndexRecords(repo, workIndex, approval.paths);
    if (records.length) git(repo, ['update-index', '-z', '--index-info'], { env: { GIT_INDEX_FILE: nextIndex }, input: records });
    const expectedTree = git(repo, ['write-tree'], { env: { GIT_INDEX_FILE: workIndex } });
    // 加回去的内容和现有提交完全一样时，git commit 会以「没有可提交的内容」失败；
    // 而事务门禁在这行之前就落盘了，失败后会永久挡住这个仓库。提前判定成普通拒绝。
    if (before.head) {
      let headTree = '';
      try { headTree = git(repo, ['rev-parse', before.head + '^{tree}']); } catch (e) { headTree = ''; }
      if (headTree && headTree === expectedTree) throw new Error('这些改动与已提交内容一致，没有需要提交的内容（可能只是索引状态变化，请手工确认）');
    }
    fs.copyFileSync(nextIndex, lock);
    const prepared = fs.openSync(lock, 'r+'); try { fs.fsyncSync(prepared); } finally { fs.closeSync(prepared); }
    preflightIndex(index);
    const current = snapshot(repo, approval.paths);
    if ((current.version !== approval.version && !sameContent(approval, current)) || (approval.id && fs.existsSync(path.join(state, `invalid-${approval.id}.json`)))) throw new Error('准备提交期间版本已变化');
    // 版本号只覆盖文件内容；hook 与阻断原因不在这个比对维度里。
    // 不单独看它们的话，「初始检查通过后临时放一个 pre-commit」就能绕过门禁并且真的执行。
    const hooksBefore = Array.isArray(approval.hooks) ? approval.hooks : [];
    const hooksNow = Array.isArray(current.hooks) ? current.hooks : [];
    const newHooks = hooksNow.filter(name => hooksBefore.indexOf(name) < 0);
    if (newHooks.length) throw new Error(`准备提交期间仓库新增了提交 hook：${newHooks.join('、')}，已阻断`);
    if (current.reasons.length) throw new Error(`准备提交期间出现阻断原因：${current.reasons.join('；')}`);
    const gate = fs.openSync(transactionFile, 'wx'); transactionOwned = true;
    try { fs.writeFileSync(gate, JSON.stringify(transactionRecord)); fs.fsyncSync(gate); } finally { fs.closeSync(gate); }
    transactionReady = true; preserve = true;
    git(repo, ['commit', '-m', approval.message], { env: { GIT_INDEX_FILE: workIndex } });
    commitCreated = true;
    const id = git(repo, ['rev-parse', 'HEAD']); committed = id;
    save(transaction, { ...transactionRecord, status: 'committed', commit: id });
    // 树和父提交一次取回：本机每次 git 调用约 180 毫秒，能合并就合并
    const object = git(repo, ['cat-file', '-p', id]);
    const actualTree = (/^tree ([0-9a-f]{40,64})$/m.exec(object) || [])[1];
    const parents = Array.from(object.matchAll(/^parent ([0-9a-f]{40,64})$/gm), m => m[1]);
    if (actualTree !== expectedTree || JSON.stringify(parents) !== JSON.stringify(before.head ? [before.head] : [])) throw new Error(`提交 ${id} 的树或父提交与授权不一致，需人工检查`);
    try { fs.renameSync(lock, index); locked = false; indexPublished = true; }
    catch (e) { throw new Error(`提交 ${id} 已创建，但索引更新失败：${e.message}；未自动回退`); }
    const result = { repo, commit: id, paths: approval.paths, time: new Date().toISOString() }; save(attempt, { status: 'completed', ...result }); save(`result-${repoKey(repo)}.json`, result);
    appendActivity({ kind: 'commit', repo, commit: id, count: approval.paths.length, message: approval.message, approvalId: approval.id || null });
    fs.unlinkSync(transactionFile); transactionOwned = false; preserve = false;
    // 提交成功、事务也已删除，attempt 只剩「万一崩溃」的诊断价值；留着会一提交一条越积越多
    try { fs.unlinkSync(path.join(state, attempt)); } catch (e) {}
    return result;
  } catch (e) {
    if (commitCreated) {
      preserve = true;
      const name = `recovery-${repoKey(repo)}.json`;
      const record = { status: indexPublished ? 'committed-result-pending' : 'committed-index-pending', repo, commit: committed, previousHead: before.head, nextIndex, indexPublished, error: e.message, time: new Date().toISOString() };
      try { save(transaction, { ...transactionRecord, ...record }); } catch {}
      let recoveryWritten = true;
      try { save(name, record); } catch (writeError) { recoveryWritten = false; record.recoveryWriteError = writeError.message; }
      const message = indexPublished ? '提交已生成，结果记录待核对' : '提交已生成，索引待恢复';
      throw Object.assign(new Error(`${message}；提交号 ${committed || '未知，请核对 HEAD'}；恢复候选 ${nextIndex}`), { code: 'COMMIT_RECOVERY_REQUIRED', ...record, recoveryFile: path.join(state, name), recoveryWritten, transactionFile });
    }
    // 提交进程失败、但 HEAD 没有前进：说明这次提交根本没发生（GPG 签名失败、磁盘满、
    // 杀毒软件拦写等）。这种情况没有需要人工核对的东西，自动清掉门禁；
    // 只有 HEAD 真的变了（例如 post-commit hook 失败）才保留，那种必须人看。
    if (!commitCreated && transactionReady) {
      let headNow = '';
      try { headNow = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']); } catch (e2) { headNow = ''; }
      if (headNow === (before.head || '')) {
        try { fs.unlinkSync(transactionFile); } catch (e2) {}
        try { fs.unlinkSync(path.join(state, attempt)); } catch (e2) {}
        transactionOwned = false; transactionReady = false; preserve = false;
        const first = String(e.message || '').split(/\r?\n/).filter(Boolean)[0] || '未知错误';
        const hint = /gpg|sign/i.test(String(e.message))
          ? '。这个仓库要求 GPG 签名，工具不代签；请在仓库里关掉 commit.gpgsign，或手工提交'
          : '';
        throw new Error('提交没有发生（' + first + '），已自动清理事务' + hint);
      }
    }
    if (transactionReady) throw new Error(`${e.message}；未完成事务门禁保持，请先核对：${transactionFile}`);
    throw e;
  } finally {
    if (locked) try { fs.unlinkSync(lock); } catch {}
    if (runLocked) try { fs.unlinkSync(runLock); } catch {}
    if (transactionOwned && !transactionReady) try { fs.unlinkSync(transactionFile); } catch {}
    if (!preserve) for (const p of [workIndex, nextIndex, workIndex + '.lock', nextIndex + '.lock']) try { fs.unlinkSync(p); } catch {}
  }
}
// 停手时间按「改动文件最后一次被写的时刻」算，而不是监视器启动那一刻。
// 否则每次重启（升级、开机、崩溃后重开）都会把已经停手几小时的仓库重新计时，
// 用户看到的就是「明明早该提醒了，却一直不提醒」。
export function lastTouched(repo, changes, now = Date.now()) {
  let newest = 0;
  for (const item of changes || []) {
    if (!item || typeof item.path !== 'string') continue;
    try {
      const st = fs.statSync(path.join(repo, item.path));
      if (st.mtimeMs > newest) newest = st.mtimeMs;
    } catch (e) { /* 文件刚被删掉或没有权限：跳过，不影响其它文件 */ }
  }
  if (!newest) return now;
  return Math.min(newest, now);   // 时钟偏移到未来时不能让人立刻被弹窗
}

export class Tracker {
  constructor(idleMs = 600000, cooldownMs = 7200000) { this.idleMs = idleMs; this.cooldownMs = cooldownMs; this.items = new Map(); }
  observe(repo, version, now = Date.now()) {
    repo = canonical(repo); const old = this.items.get(repo);
    if (!old || old.version !== version) this.items.set(repo, {
      version, since: now,
      rejected: old?.rejected || {}, skipped: old?.skipped || {}, snoozeUntil: old?.snoozeUntil || 0
    });
    return this.items.get(repo);
  }
  changed(repo, now = Date.now()) { const s = this.items.get(canonical(repo)); if (s) s.since = now; }
  reject(repo, version, now = Date.now()) { const s = this.items.get(canonical(repo)); if (s) s.rejected[version] = now; }
  // 「本次不提交」：这个版本就问这一次，文件一变（版本变）自然会重新问
  skip(repo, version) { const s = this.items.get(canonical(repo)); if (s) s.skipped[version] = true; }
  // 「一段时间不打扰」：到点前该仓库完全不处理，而不是只跳过当前版本
  snooze(repo, until) { const s = this.items.get(canonical(repo)); if (s) s.snoozeUntil = Math.max(s.snoozeUntil || 0, until); }
  ready(repo, isBusy, now = Date.now(), idleMs = this.idleMs) {
    const s = this.items.get(canonical(repo));
    if (!s || isBusy || now - s.since < idleMs) return false;
    if (s.snoozeUntil && now < s.snoozeUntil) return false;
    if (s.skipped[s.version]) return false;
    return s.rejected[s.version] === undefined || now - s.rejected[s.version] >= this.cooldownMs;
  }
}
// 提交说明默认带时间：回头看历史时，一眼能分清「我手写的」和「工具自动收的」。
// 再带上文件数——扫 git log 时能直接看出这次吞了多少，不用点进去数。
export function defaultMessage(date = new Date(), count = 0) {
  const pad = (n) => String(n).padStart(2, '0');
  const body = `${date.getMonth() + 1}月${date.getDate()}日${pad(date.getHours())}:${pad(date.getMinutes())}：自动提交`;
  return count > 0 ? `${body}（${count} 个文件）` : body;
}
// 弹窗上的「稍后再说」按钮要写清楚是多久，时长来配置而不是写死，免得按钮上的字和实际行为对不上。
function snoozeLabel(seconds) {
  if (seconds >= 3600) { const h = seconds / 3600; return `${Number.isInteger(h) ? h : h.toFixed(1)} 小时内不打扰`; }
  return `${Math.max(1, Math.round(seconds / 60))} 分钟内不打扰`;
}
// 自动提交没有人先看清单，所以一次性改动过大时降级为弹窗，避免「回来发现几百个文件被一个提交吞了」。
const AUTO_MAX_FILES = 500;

function recordAutoCommit(entry) {
  try {
    const file = path.join(state, 'auto-commits.jsonl');
    fs.mkdirSync(state, { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
    if (fs.statSync(file).size > 262144) {
      const kept = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-200);
      fs.writeFileSync(file, kept.join('\n') + '\n');
    }
  } catch (e) {}
}

export function startMonitor(config = {}, notify) {
  for (const name of ['idleSeconds', 'cooldownSeconds', 'pollSeconds']) if (config[name] !== undefined && (!Number.isFinite(config[name]) || config[name] <= 0)) throw new Error(`无效参数：${name}`);
  if (config.mode !== undefined && ['remind', 'notify', 'silent'].indexOf(config.mode) < 0) throw new Error(`未知模式：${config.mode}`);
  if (config.projects !== undefined && config.projects !== null) {
    if (!Array.isArray(config.projects)) throw new Error('无效参数：projects');
    for (const p of config.projects) {
      if (!p || typeof p.path !== 'string' || !p.path.trim()) throw new Error('项目缺少路径');
      if (p.enabled !== undefined && typeof p.enabled !== 'boolean') throw new Error(`项目启用状态无效：${p.path}`);
      if (p.branch !== undefined && p.branch !== null && (typeof p.branch !== 'string' || (p.branch !== '' && !/^[A-Za-z0-9._/-]+$/.test(p.branch)))) throw new Error(`项目分支无效：${p.path}`);
      // 模式、说明、停手时长都是全局的。老配置里可能还留着项目级的同名字段，
      // 这里有意不校验也不使用，避免旧文件因为残留字段而启动失败。
    }
  }
  fs.mkdirSync(state, { recursive: true });
  pruneStateFiles(30);
  appendActivity({ kind: 'monitor-start', projects: (Array.isArray(config.projects) ? config.projects.filter(p => p && p.enabled !== false).length : 0) });
  const cooldownSeconds = config.cooldownSeconds ?? 7200;
  const tracker = new Tracker((config.idleSeconds ?? 600) * 1000, cooldownSeconds * 1000), watchers = new Map(), open = new Map();
  const warned = new Set(), lastError = new Map();
  let timer, wake, stopped = false;
  function requestCheck() { if (!stopped && !wake) wake = setTimeout(() => { wake = null; round(); }, 100); }
  // 应用重启（升级、崩溃重开）时，屏幕上可能还挂着上次的窗口——那些窗口是独立进程，不随应用退出。
  // 这里把仍然有效的审批接手过来当成「已有一个窗口在等」，否则重启一次就再叠一个，
  // 挂机一晚上会攒出一堆窗口压在同一片区域。
  let adopted = false;
  function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (e) { return e.code === 'EPERM'; }   // 存在但没权限，也算活着
  }
  function adoptOpenApprovals(entries) {
    adopted = true;
    const repos = new Set(entries.map(e => e.repo));
    let names = [];
    try { names = fs.readdirSync(state); } catch (e) { return; }
    for (const name of names) {
      if (!/^approval-.*\.json$/.test(name)) continue;
      let a;
      try { a = load(name); } catch (e) { continue; }
      if (!a || !a.id) continue;
      // 只有窗口进程还活着才算「有人正在看」。文件残留但窗口早关了（应用退出、崩溃、
      // 用户直接关窗）不能占着名额，否则那个仓库会永远等一个不存在的窗口，再也不提醒。
      const pidFile = `window-${a.id}.json`;
      const live = load(pidFile);
      if (!live || !pidAlive(live.pid)) {
        // 窗口已经不在：清掉残留的审批与记录，让这个版本按正常流程重新提醒
        try { fs.unlinkSync(path.join(state, name)); } catch (e) {}
        try { fs.unlinkSync(path.join(state, pidFile)); } catch (e) {}
        continue;
      }
      if (!a.repo || !repos.has(a.repo) || open.has(a.repo)) continue;
      // 窗口还开着，但内容可能已经变了：变了就不接手，让它自己提示失效
      // 记下窗口 PID：它不是本进程的子进程，拿不到 exit 事件，只能靠轮询感知退出，
      // 否则用户关掉旧窗口后 open 永远为真，这个仓库就再也不提醒了。
      try { validate(a); open.set(a.repo, { ...a, adoptedPid: live.pid, proposedAt: Date.parse(live.time) || Date.now() }); } catch (e) {}
    }
  }
  function invalidate(repo, detail, source) {
    tracker.changed(repo);
    const a = open.get(repo);
    const why = source || 'unknown';
    // 每次作废都留一行来源，出问题才追得下去：轮询发现内容变了、文件监听、还是解析仓库失败
    if (a) console.error(`[作废] ${repo} 来源=${why} 细节=${detail || '(未记录)'}`);
    if (a) { save(`invalid-${a.id}.json`, { reason: '弹窗期间观察到修改', detail: detail || '', source: why, time: new Date().toISOString() }); appendActivity({ kind: 'invalidate', repo, detail: detail || '', source: why }); }
  }
  // 文件监听只用来「提醒去看一眼」，不作最终判决：
  // 它给不出内容，只能证明「这个文件被碰过」，写一遍相同内容也会触发。
  // 所以覆盖范围内的变动交回轮询按内容哈希判断，覆盖范围外的连复查都不用。
  // 停手计时两种情况都要重置——用户还在动这个仓库，就不算停手。
  function watcherChanged(repo, name) {
    tracker.changed(repo);
    const a = open.get(repo);
    if (!a) return;
    if (name && !approvalScope(a).has(name)) return;
    requestCheck();
  }
  // 退出码是窗口把「哪种拒绝」传回来的唯一通道：3 = 本次不提交，4 = 一段时间不打扰。
  // 其它情况（提交成功、提交失败、直接关窗、接管来的旧窗口退出）沿用旧行为：
  // 这个版本先记一次冷却，避免立刻又弹。
  function finishProposal(repo, a, code) {
    open.delete(repo);
    // 窗口已经结束，这份审批文件再没有使用方；不删就会在状态目录里越积越多。
    try { fs.unlinkSync(path.join(state, `window-${a.id}.json`)); } catch (e) {}
    try { fs.unlinkSync(path.join(state, `approval-${a.id}.json`)); } catch (e) {}
    // 「确认失效」记录只服务于这一次弹窗；弹窗收尾后它就是垃圾
    try { fs.unlinkSync(path.join(state, `invalid-${a.id}.json`)); } catch (e) {}
    const item = tracker.items.get(repo);
    // 用当前观测到的版本记拒绝：弹窗打开期间索引可能刷新过，用旧版本记不上冷却。
    const version = item && item.version ? item.version : a.version;
    const count = Array.isArray(a.changes) ? a.changes.length : null;
    if (code === 3) {
      tracker.skip(repo, version);
      save(`skip-${repoKey(repo)}.json`, item?.skipped || { [version]: true });
      appendActivity({ kind: 'skip', repo, count: count });
      return;
    }
    if (code === 4) {
      const until = Date.now() + cooldownSeconds * 1000;
      tracker.snooze(repo, until);
      save(`snooze-${repoKey(repo)}.json`, { until });
      appendActivity({ kind: 'snooze', repo, until: until, count: count });
      return;
    }
    // 提交成功的窗口退出码也是 0：用 result-<repo>.json 的落盘时间区分，
    // 否则会把「刚确认提交」也记成一次「直接关窗」，活动页看起来像失败。
    let committed = false;
    try { committed = a.proposedAt ? fs.statSync(path.join(state, `result-${repoKey(repo)}.json`)).mtimeMs >= a.proposedAt : false; } catch (e) {}
    if (!committed) appendActivity({ kind: 'close', repo, count: count });
    tracker.reject(repo, version);
    save(`cooldown-${repoKey(repo)}.json`, item?.rejected || { [version]: Date.now() });
  }
  function propose(repo, s, message) {
    const a = { ...s, message, snoozeText: snoozeLabel(cooldownSeconds), id: crypto.randomUUID() }, f = `approval-${a.id}.json`;
    // 记下弹窗出现的时刻：窗口退出时靠它和 result-<repo>.json 的落盘时间区分「提交成功」与「直接关窗」。
    a.proposedAt = Date.now();
    save(f, a); open.set(repo, a);
    appendActivity({ kind: 'prompt', repo, count: Array.isArray(s.changes) ? s.changes.length : null, approvalId: a.id });
    if (notify) { notify(a, (code) => finishProposal(repo, a, code)); return; }
    // -ExecutionPolicy Bypass：执行策略为 Restricted/AllSigned 的机器、以及从 zip 解压出来带网络标记的
    // 脚本，不加这一句会「弹窗永远不出现而且不报错」。
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', path.join(home, 'window.ps1'), '-Approval', path.join(state, f), '-NodeExe', process.execPath];
    // 仅测试用：让弹窗自己按下指定按钮并退出，全程隐藏，避免验证时在屏幕上闪窗
    const selftest = process.env.GIT_GUARD_SELFTEST;
    if (selftest) args.push('-SelfTest', selftest, '-SelfTestExit');
    const child = spawn(shellPath(), args, { windowsHide: true, stdio: 'ignore', env });
    // 记下窗口进程，重启时据此判断「屏幕上是否真的还有一个窗口在等」
    if (child.pid) save(`window-${a.id}.json`, { pid: child.pid, repo: repo, time: new Date().toISOString() });
    child.on('error', () => { open.delete(repo); tracker.items.delete(repo); });
    child.on('exit', (code) => finishProposal(repo, a, code));
  }
  function round() {
    if (stopped) return;
    const explicit = Array.isArray(config.projects) ? config.projects.filter(p => p && p.enabled !== false) : [];
    let entries, errors;
    if (explicit.length) {
      entries = []; errors = [];
      for (const p of explicit) {
        try { entries.push({ repo: canonical(p.path), settings: p }); }
        catch (e) { errors.push({ path: p.path, error: e.message }); }
      }
    } else {
      // 只监视显式添加的项目。以前这里会回退去扫一个「扫描根目录」，
      // 结果是第一次运行就可能对整台机器上的仓库弹窗；现在没项目就什么都不做。
      entries = []; errors = [];
    }
    if (!adopted) adoptOpenApprovals(entries);
    // 接手的旧窗口不是本进程的子进程：每轮轮询 PID，退了就按「直接关窗」收尾，
    // 把 open 释放出来，否则那个仓库会被一个已经不存在的窗口永久占住。
    for (const [repo, a] of open) {
      if (a && a.adoptedPid && !pidAlive(a.adoptedPid)) finishProposal(repo, a, 0);
    }
    const seen = new Set(entries.map(x => x.repo));
    // 这一轮没能解析出仓库路径（盘符忙、被杀毒软件锁住等），只是「没看到」，不等于「变了」。
    // 作废确认必须有证据：真正的内容变化由轮询比对发现，提交前 commit() 还会再校验一次。
    for (const [repo, watcher] of watchers) if (!seen.has(repo) || (errors.length > 0 && !explicit.length)) {
      watcher.close(); watchers.delete(repo); tracker.items.delete(repo);
      if (errors.length) console.error(`[跳过] ${repo} 本轮无法解析路径，确认保留：${errors.map(e => e.error).join('; ')}`);
    }
    for (const entry of entries) {
      const repo = entry.repo, settings = entry.settings;
      try {
        const s = snapshot(repo);
        // 版本没变就不必重新统计文件时间；变了才按「最新改动时刻」重新计时
        const prior = tracker.items.get(repo);
        const observed = (!prior || prior.version !== s.version)
          ? tracker.observe(repo, s.version, lastTouched(repo, s.changes))
          : tracker.observe(repo, s.version);
        lastError.delete(repo);
        Object.assign(observed.rejected, load(`cooldown-${repoKey(repo)}.json`, {}));
        Object.assign(observed.skipped, load(`skip-${repoKey(repo)}.json`, {}));
        const snoozed = load(`snooze-${repoKey(repo)}.json`, null);
        if (snoozed && Number.isFinite(snoozed.until)) observed.snoozeUntil = Math.max(observed.snoozeUntil || 0, snoozed.until);
        // 内容没变、只是 git 刷新了索引（版本号变但内容相同）时，作废弹窗只会让人白点一次
        if (open.has(repo) && !sameContent(open.get(repo), s)) {
          const diff = contentDiff(open.get(repo), s);
          invalidate(repo, diff.slice(0, 3).join('、') + (diff.length > 3 ? ` 等 ${diff.length} 个文件` : ''), 'poll');
        }
        if (!watchers.has(repo)) {
          try {
            const w = fs.watch(repo, { recursive: true }, (event, name) => {
              const n = String(name || '').replaceAll('\\', '/');
              // .git 内部一律忽略：监视器自己每轮都跑 git status，它会创建并删除 .git/index.lock，
              // 以前这条判断是「命中 .git 就失效」，于是每轮轮询都被自己的动作清零——
              // 停手计时永远到不了，有未提交改动的仓库永远不提醒，已弹出的确认也会被判失效。
              // 真实的提交/切分支由 30 秒轮询比对版本号发现，不依赖这个目录。
              if (!n) watcherChanged(repo, '');
              else if (/(^|\/)\.git(\/|$)/.test(n)) { /* .git 内部改动不算工作区改动 */ }
              else if (!excluded(repo, n)) watcherChanged(repo, n);
            });
            w.on('error', (e) => { console.error(`[监听失效] ${repo}：${String(e && e.message || '')}（改用轮询，确认保留）`); w.close(); watchers.delete(repo); tracker.items.delete(repo); }); watchers.set(repo, w);
          } catch { tracker.items.delete(repo); continue; }
        }
        // 分支只认项目自己的设置（留空即跟随当前分支），没有全局默认分支这回事
        // 「一段时间不打扰」是真的一条都不处理：连自动模式也不动它，否则用户点的是「别烦我」，
        // 结果后台照样提交，等于没停
        if (observed.snoozeUntil && Date.now() < observed.snoozeUntil) continue;
        const required = (settings && settings.branch) || '';
        if (required && s.branch !== required) continue;
        const idleMs = ((settings && Number(settings.idleSeconds)) || config.idleSeconds || 600) * 1000;
        if (s.changes.length && tracker.ready(repo, busy(repo), Date.now(), idleMs) && !open.has(repo)) {
          // 没配身份就弹窗只会让人白点一次并留下门禁，这里直接跳过并提示一次
          try { ensureIdentity(repo); }
          catch (e) {
            if (!warned.has(repo)) { warned.add(repo); console.error(`${repo}: ${e.message}`); }
            tracker.changed(repo);
            continue;
          }
          // 说明与模式都是全局的：一个项目设一次只会增加点击量
          const message = defaultMessage(new Date(), s.changes.length);
          const mode = config.mode || 'remind';
          const tooBig = s.changes.length > AUTO_MAX_FILES;
          if (mode === 'remind' || tooBig) {
            if (tooBig && !warned.has(repo + ':cap')) {
              warned.add(repo + ':cap');
              console.error(`${repo}: 本次有 ${s.changes.length} 个文件改动，超过自动提交上限 ${AUTO_MAX_FILES}，已改为弹窗确认`);
              recordAutoCommit({ mode, repo, skipped: true, count: s.changes.length, note: `超过自动提交上限 ${AUTO_MAX_FILES}，改为弹窗` });
              appendActivity({ kind: 'auto-cap', repo, count: s.changes.length });
            }
            propose(repo, s, message);
          } else {
            // 自动模式没有人先看清单，于是完全依赖引擎自身的门禁：validate 不通过就不提交
            const a = { ...s, message, id: crypto.randomUUID() };
            try {
              validate(a);
              const result = commit(a);
              recordAutoCommit({ mode, repo, commit: result.commit, count: s.changes.length, message });
            } catch (e) {
              if (!warned.has(repo + ':auto-fail')) { warned.add(repo + ':auto-fail'); console.error(`${repo}: 自动提交失败：${e.message}`); }
              recordAutoCommit({ mode, repo, error: e.message, count: s.changes.length });
              appendActivity({ kind: 'auto-fail', repo, detail: e.message, count: s.changes.length });
              tracker.reject(repo, s.version);
            }
          }
        }
      } catch (e) {
        tracker.items.delete(repo);
        // 同一个仓库的老问题反复刷屏没有意义，只在说法变化时记一次
        if (lastError.get(repo) !== e.message) { lastError.set(repo, e.message); console.error(`${repo}: ${e.message}`); }
      }
    }
    if (errors.length) console.error(JSON.stringify(errors));
  }
  const stateWatcher = fs.watch(state, (event, name) => { if (/^run-.*\.json$/.test(String(name))) requestCheck(); });
  stateWatcher.on('error', () => { tracker.items.clear(); });
  round(); timer = setInterval(round, (config.pollSeconds ?? 30) * 1000);
  return { tracker, check: round, close() { stopped = true; appendActivity({ kind: 'monitor-stop' }); clearInterval(timer); clearTimeout(wake); stateWatcher.close(); for (const w of watchers.values()) w.close(); } };
}
function arg(name, fallback) { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]; }
async function main() {
  const command = process.argv[2];
  // 默认扫当前目录：写死别人的盘符路径，换台机器就指到不存在的地方
  if (command === 'scan' || command === 'once') output(scan(arg('--root', process.cwd())));
  else if (command === 'snapshot') output(snapshot(arg('--repo'), arg('--paths') ? JSON.parse(fs.readFileSync(arg('--paths'), 'utf8')) : undefined));
  else if (command === 'begin' || command === 'end') output(marker(arg('--repo'), command, arg('--token')));
  else if (command === 'recover') { const repo = arg('--repo'); output(process.argv.includes('--clear') ? clearRecovery(repo) : recoveryReport(repo)); }
  else if (command === 'recovery') { const repo = arg('--repo'), name = `recovery-${repoKey(repo)}.json`, transaction = transactionName(repo); output({ recoveryFile: path.join(state, name), record: load(name), transactionFile: path.join(state, transaction), transaction: load(transaction) }); }
  else if (command === 'prepare') {
    if (!arg('--paths')) throw new Error('必须通过 --paths 提供精确文件数组 JSON');
    const a = createApproval(arg('--repo'), JSON.parse(fs.readFileSync(arg('--paths'), 'utf8')), arg('--message', '保存本地修改'));
    const name = `approval-${a.id}.json`; save(name, a); output({ approvalFile: path.join(state, name), ...a });
  }
  else if (command === 'commit' || command === 'validate') {
    const bytes = fs.readFileSync(arg('--approval'));
    if (arg('--expected-sha') && sha(bytes) !== arg('--expected-sha')) throw new Error('展示的授权文件已变化');
    const a = JSON.parse(bytes.toString('utf8'));
    output(command === 'commit' ? commit(a) : { valid: true, version: validate(a).version });
  }
  else if (command === 'monitor') startMonitor(arg('--config') ? JSON.parse(fs.readFileSync(arg('--config'), 'utf8')) : {});
  else throw new Error('命令：scan、once、snapshot、begin、end、prepare、validate、commit、recovery、monitor');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => {
  if (e.code === 'COMMIT_RECOVERY_REQUIRED') { output({ status: e.status, message: e.message, commit: e.commit, repo: e.repo, indexPublished: e.indexPublished, indexCandidate: e.nextIndex, recoveryFile: e.recoveryFile, recoveryWritten: e.recoveryWritten, transactionFile: e.transactionFile }); process.exitCode = 2; }
  else { console.error(e.message); process.exitCode = 1; }
});
