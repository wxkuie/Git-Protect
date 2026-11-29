import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const folder = path.dirname(fileURLToPath(import.meta.url));
const base = fs.mkdtempSync(path.resolve('.tmp/git-guard-tests-'));
process.env.GIT_GUARD_STATE = path.join(base, 'state');
process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
const { snapshot, commit, scan, marker, busy, Tracker, createApproval, validate, startMonitor, defaultMessage, sameContent, contentDiff, recoveryReport, clearRecovery, useStateDir, stateBlockers, readActivity, pruneStateFiles, clearIndexLock, appendActivity } = await import('./guard.mjs');
const { inspectPrereqs, pickGitAsset, pickPowerShellMsi, pickMirrorGitTag, mirrorGitAsset } = await import('./prereq.mjs');
let number = 0;
function run(cwd, cmd, args, extra = {}) { const p = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ...extra }, windowsHide: true, timeout: 45000 }); if (p.status !== 0) throw new Error(`${cmd}: ${p.error?.message || p.stderr || p.stdout}`); return p.stdout.trim(); }
function git(repo, ...args) { return run(repo, 'git', args); }
// 有些调用故意返回非零退出码（拒绝意图就靠它传），不能走会抛错的 run
function spawnRaw(cwd, cmd, args) { return spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env }, windowsHide: true, timeout: 45000 }); }
function fixture(initial = true) {
  const repo = path.join(base, `repo ${++number} 中文`); fs.mkdirSync(repo);
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid');
  if (initial) { fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n'); fs.writeFileSync(path.join(repo, 'b.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base'); }
  return repo;
}
function write(repo, name, text) { fs.writeFileSync(path.join(repo, name), text); }
function approve(repo, paths) { return { ...snapshot(repo, paths), message: 'fixture commit' }; }
const evidence = {};
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function record(name, value) { evidence[name] = value; fs.writeFileSync(path.join(base, 'rework-evidence.json'), JSON.stringify(evidence, null, 2)); }
test('新增、删除、中文空格及保留其他暂存', () => {
  const r = fixture(); write(r, 'b.txt', 'staged\n'); git(r, 'add', '--', 'b.txt'); fs.unlinkSync(path.join(r, 'a.txt')); write(r, '新 文件.txt', 'new\n');
  write(r, 'b.txt', 'unselected work\n');
  const a = approve(r, ['a.txt', '新 文件.txt']); const before = git(r, 'show', ':b.txt'); const result = commit(a);
  assert.equal(fs.existsSync(path.join(process.env.GIT_GUARD_STATE, 'transaction-' + digest(a.repo) + '.json')), false);
  assert.match(result.commit, /^[0-9a-f]{40,64}$/); assert.equal(git(r, 'show', 'HEAD:新 文件.txt'), 'new'); assert.equal(git(r, 'show', ':b.txt'), before); assert.equal(git(r, 'show', 'HEAD:b.txt'), 'base');
  assert.throws(() => git(r, 'show', 'HEAD:a.txt'));
  assert.equal(fs.readFileSync(path.join(r, 'b.txt'), 'utf8'), 'unselected work\n');
  assert.throws(() => commit(a), /版本已变化/);
});
test('首提交', () => { const r = fixture(false); write(r, '首 次.txt', 'first'); const a = approve(r); assert.equal(a.head, null); const c = commit(a); assert.ok(c.commit); assert.equal(git(r, 'show', 'HEAD:首 次.txt'), 'first'); });
test('部分暂存和 hook 阻断且保持索引', () => {
  const r = fixture(); write(r, 'a.txt', 'stage'); git(r, 'add', 'a.txt'); write(r, 'a.txt', 'later'); const index = git(r, 'show', ':a.txt'); let a = approve(r); assert.match(a.reasons.join(), /部分暂存/); assert.throws(() => commit(a), /部分暂存/); assert.equal(git(r, 'show', ':a.txt'), index);
  write(r, 'a.txt', 'stage'); const hooksDir = path.join(r, 'custom hooks'); fs.mkdirSync(hooksDir); git(r, 'config', 'core.hooksPath', 'custom hooks'); fs.writeFileSync(path.join(hooksDir, 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); a = approve(r); assert.match(a.reasons.join(), /hook/); assert.throws(() => commit(a), /hook/);
});
test('同状态内容变化使确认失效并重计', () => {
  const r = fixture(); write(r, 'a.txt', 'one'); const a = approve(r); const t = new Tracker(600, 7200); t.observe(r, a.version, 0); write(r, 'a.txt', 'two'); const b = snapshot(r); assert.notEqual(a.version, b.version); t.observe(r, b.version, 500); assert.equal(t.ready(r, false, 700), false); assert.equal(t.ready(r, false, 1100), true); assert.throws(() => commit(a), /版本已变化/); t.reject(r, b.version, 1100); assert.equal(t.ready(r, false, 1200), false);
});
test('运行标记持续阻断及重复锁', () => {
  const r = fixture(); write(r, 'a.txt', 'changed'); const a = approve(r); marker(r, 'begin', 'one'); assert.equal(busy(r), true); assert.throws(() => commit(a), /运行标记/); marker(r, 'end', 'one'); const lock = path.join(r, '.git', 'index.lock'); fs.writeFileSync(lock, 'other'); assert.throws(() => commit(a), /EEXIST/); assert.equal(fs.readFileSync(lock, 'utf8'), 'other');
});
test('身份缺失时失败，索引与工作树保持', () => {
  const r = fixture(false); git(r, 'config', '--unset', 'user.name'); git(r, 'config', '--unset', 'user.email'); write(r, 'a.txt', 'work'); const a = approve(r); const prior = fs.existsSync(path.join(r, '.git', 'index')); assert.throws(() => commit(a)); assert.equal(fs.readFileSync(path.join(r, 'a.txt'), 'utf8'), 'work'); assert.equal(fs.existsSync(path.join(r, '.git', 'index')), prior);
});
test('扫描区分无仓库、检查失败并排除依赖目录', () => {
  const empty = path.join(base, 'empty'); fs.mkdirSync(empty); assert.equal(scan(empty).status, '未发现仓库'); assert.equal(scan(path.join(base, 'missing')).status, '检查失败');
  const hidden = path.join(empty, 'node_modules'); fs.mkdirSync(hidden); fs.writeFileSync(path.join(hidden, '.git'), 'gitdir: missing'); assert.equal(scan(empty).repos.length, 0);
});
test('真实隐藏 WinForms 三个按钮与退出码映射', () => {
  // 拒绝分两种意图：只是这次不提交，还是这段时间别烦我。窗口用退出码把它告诉监视进程。
  const expect = { confirm: ['committed', 0], cancel: ['skipped', 3], snooze: ['snoozed', 4] };
  for (const action of Object.keys(expect)) {
    const r = fixture(); write(r, 'a.txt', action); const a = approve(r); const f = path.join(base, `approval-${action}.json`); fs.writeFileSync(f, JSON.stringify(a)); const old = git(r, 'rev-parse', 'HEAD');
    const result = run(folder, 'pwsh', ['-NoProfile', '-STA', '-File', path.join(folder, 'window.ps1'), '-Approval', f, '-SelfTest', action, '-NodeExe', process.execPath]);
    assert.equal(JSON.parse(result), expect[action][0]);
    assert.equal(git(r, 'rev-parse', 'HEAD') === old, action !== 'confirm');
    const coded = spawnRaw(folder, 'pwsh', ['-NoProfile', '-STA', '-File', path.join(folder, 'window.ps1'), '-Approval', f, '-SelfTest', action, '-SelfTestExit', '-NodeExe', process.execPath]);
    assert.equal(coded.status, expect[action][1], action + ' 的退出码');
  }
});
test('本次不提交只跳过一个版本，一段时间不打扰到期前不再问', () => {
  const t = new Tracker(1000, 7200000), r = fixture();
  const v1 = snapshot(r).version; t.observe(r, v1);
  t.skip(r, v1);
  assert.equal(t.ready(r, false, Date.now() + 60000, 1000), false, '同一版本不再问，也不受冷却时间影响');
  const v2 = v1 + '-changed'; t.observe(r, v2);
  assert.equal(t.ready(r, false, Date.now() + 60000, 1000), true, '文件变了就该重新问');
  t.snooze(r, Date.now() + 3600000);
  assert.equal(t.ready(r, false, Date.now() + 60000, 1000), false, '不打扰期间不处理');
  assert.equal(t.ready(r, false, Date.now() + 7200000, 1000), true, '到点后恢复');
});
test('默认提交说明带本地时间，并标明文件数', () => {
  assert.equal(defaultMessage(new Date(2026, 10, 25, 9, 5)), '11月25日09:05：自动提交');
  assert.equal(defaultMessage(new Date(2026, 0, 1, 0, 0)), '1月1日00:00：自动提交');
  assert.equal(defaultMessage(new Date(2026, 10, 25, 9, 5), 3), '11月25日09:05：自动提交（3 个文件）');
  assert.equal(defaultMessage(new Date(2026, 10, 25, 9, 5), 0), '11月25日09:05：自动提交', '没有文件数时不拼空括号');
});
test('.git 文件工作树及已有完全暂存', () => {
  const r = fixture(); const linked = path.join(base, 'linked 中文 空格');
  git(r, 'worktree', 'add', '-qb', 'linked-test', linked); assert.equal(fs.statSync(path.join(linked, '.git')).isFile(), true);
  write(linked, 'a.txt', 'staged'); git(linked, 'add', 'a.txt'); const a = createApproval(linked, ['a.txt'], 'worktree commit'); commit(a);
  assert.equal(git(linked, 'show', 'HEAD:a.txt'), 'staged'); assert.equal(git(linked, 'status', '--porcelain'), '');
});
test('自身状态、构建和备份不影响指纹', () => {
  const r = fixture(); write(r, 'a.txt', 'dirty'); const a = snapshot(r);
  for (const dir of ['.state', 'node_modules', 'dist', '备份', 'backup-2026']) { fs.mkdirSync(path.join(r, dir)); write(r, `${dir}/log.txt`, 'generated'); }
  const b = snapshot(r); assert.equal(a.version, b.version); assert.equal(b.paths.includes('.state/log.txt'), false);
});
test('精确范围 prepare/validate/commit 非交互入口', () => {
  const r = fixture(); write(r, 'a.txt', 'cli'); write(r, 'b.txt', 'keep'); const paths = path.join(base, 'scope.json'); fs.writeFileSync(paths, JSON.stringify(['a.txt']));
  const a = JSON.parse(run(folder, process.execPath, [path.join(folder, 'guard.mjs'), 'prepare', '--repo', r, '--paths', paths, '--message', 'exact scope']));
  assert.equal(JSON.parse(run(folder, process.execPath, [path.join(folder, 'guard.mjs'), 'validate', '--approval', a.approvalFile])).valid, true);
  const result = JSON.parse(run(folder, process.execPath, [path.join(folder, 'guard.mjs'), 'commit', '--approval', a.approvalFile])); assert.ok(result.commit);
  assert.equal(git(r, 'show', 'HEAD:b.txt'), 'base'); assert.equal(fs.readFileSync(path.join(r, 'b.txt'), 'utf8'), 'keep');
});
test('运行结束即时检查、事件变动撤销旧授权', async () => {
  const r = fixture(); write(r, 'a.txt', 'ready'); marker(r, 'begin', 'writer'); let accept;
  const shown = new Promise(resolve => { accept = resolve; });
  // 现在只监视显式列出的项目（不再有「扫描根目录」回退）
  const m = startMonitor({ projects: [{ path: r, enabled: true }], idleSeconds: 600, pollSeconds: 1800 }, (a, done) => accept({ a, done }));
  try {
    m.tracker.items.get(snapshot(r).repo).since = Date.now() - 601000;
    marker(r, 'end', 'writer');
    let timeout; const result = await Promise.race([shown, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('end 未触发即时检查')), 20000); })]); clearTimeout(timeout);
    // 同一个文件被重新写入、但内容一模一样：没变化就是没变化，确认必须继续有效。
    // 老行为是「监听一响就作废」，写回相同内容也会误杀——这正是用户遇到的假失效。
    write(r, 'a.txt', 'ready'); await new Promise(resolve => setTimeout(resolve, 900));
    validate(result.a);
    // 内容真的变了，才允许作废
    write(r, 'a.txt', 'changed'); await new Promise(resolve => setTimeout(resolve, 900));
    assert.throws(() => validate(result.a), /旧确认失效/); result.done();
  } finally { m.close(); }
});
test('停手计时按文件最后改动算：重启后不会让早已停手的仓库重新等一轮', async () => {
  const r = fixture();
  write(r, 'a.txt', '停了很久的改动');
  // 文件三小时前就写完了；监视器却是「刚刚」启动的
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(path.join(r, 'a.txt'), old, old);
  let accept;
  const shown = new Promise(resolve => { accept = resolve; });
  // 停手阈值仍是 10 分钟：若按监视器启动时刻计时，这里至少要等 10 分钟才会提醒
  const m = startMonitor({ projects: [{ path: r, enabled: true }], idleSeconds: 600, pollSeconds: 1800 }, (a, done) => accept({ a, done }));
  try {
    let timeout;
    const result = await Promise.race([
      shown,
      new Promise((resolve, reject) => { timeout = setTimeout(() => reject(new Error('按启动时刻计时了，重启后又要等满一轮')), 6000); })
    ]);
    clearTimeout(timeout);
    assert.ok(result.a.changes.length > 0);
    result.done();
  } finally { m.close(); }
});

test('监视自己的 git status 不算改动：已弹出的确认仍然有效', async () => {
  const r = fixture();
  write(r, 'a.txt', '待提交的改动');
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(path.join(r, 'a.txt'), old, old);
  let accept;
  const shown = new Promise(resolve => { accept = resolve; });
  // pollSeconds=1：弹窗后监视还会跑好几轮，每轮都会执行 git status（会创建 .git/index.lock）
  const m = startMonitor({ projects: [{ path: r, enabled: true }], idleSeconds: 600, pollSeconds: 1 }, (a, done) => accept({ a, done }));
  try {
    let timeout;
    const { a, done } = await Promise.race([shown, new Promise((resolve, reject) => { timeout = setTimeout(() => reject(new Error('没有弹窗')), 15000); })]);
    clearTimeout(timeout);
    // 复现「监视器自己跑 git status」：它会重写 .git/index（只改 mtime 就够触发事件）
    // 和创建删除 .git/index.lock。这些都不是工作区改动，不该让确认失效。
    const now = new Date();
    fs.utimesSync(path.join(r, '.git', 'index'), now, now);
    fs.writeFileSync(path.join(r, '.git', 'index.lock'), '');
    await new Promise(resolve => setTimeout(resolve, 400));
    fs.unlinkSync(path.join(r, '.git', 'index.lock'));
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(fs.existsSync(path.join(base, `invalid-${a.id}.json`)), false, '.git 里的动静不该让确认失效');
    assert.ok(validate(a));   // 不会抛「弹窗后观察到修改，旧确认失效」
    done();
  } finally { m.close(); }
});

test('重启后接手仍然有效的旧弹窗，不重复叠窗口', async () => {
  const r = fixture();
  write(r, 'a.txt', '待提交');
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(path.join(r, 'a.txt'), old, old);
  const cfg = { projects: [{ path: r, enabled: true }], idleSeconds: 600, pollSeconds: 1 };
  let accept;
  const shown = new Promise(resolve => { accept = resolve; });
  // 第一次：弹窗，模拟「人不回应」，窗口一直挂着
  const m1 = startMonitor(cfg, (a, done) => accept({ a, done }));
  let timeout;
  const first = await Promise.race([shown, new Promise((resolve, reject) => { timeout = setTimeout(() => reject(new Error('第一次没有弹窗')), 15000); })]);
  clearTimeout(timeout);
  // 模拟窗口进程还活着（真实场景里是独立的 pwsh 进程，不随应用退出）
  fs.writeFileSync(path.join(process.env.GIT_GUARD_STATE, `window-${first.a.id}.json`), JSON.stringify({ pid: process.pid, repo: first.a.repo }));
  m1.close();   // 应用退出，但窗口进程还在屏幕上
  // 第二次启动（模拟重启重开）：不应再弹一个
  let again = 0;
  const m2 = startMonitor(cfg, (a, done) => { again++; });
  try {
    await new Promise(resolve => setTimeout(resolve, 3000));
    assert.equal(again, 0, '重启后不该为同一个仓库再弹一个窗口');
    // 旧窗口还能用：这段时间没有被判失效
    assert.ok(validate(first.a));
    first.done();
  } finally { m2.close(); }
});


test('残留的审批文件不带活窗口时不再占用名额', async () => {
  const r = fixture();
  write(r, 'a.txt', '待提交');
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(path.join(r, 'a.txt'), old, old);
  // 造一个「窗口已经关掉」的残留审批：PID 指向一个不存在的进程
  const stale = { id: 'dead-window-approval', repo: r.replace(/\\/g, '/'), paths: ['a.txt'], changes: [], message: 'x', version: 'x' };
  fs.writeFileSync(path.join(process.env.GIT_GUARD_STATE, `approval-${stale.id}.json`), JSON.stringify(stale));
  fs.writeFileSync(path.join(process.env.GIT_GUARD_STATE, `window-${stale.id}.json`), JSON.stringify({ pid: 999999, repo: stale.repo }));
  let fired = 0;
  const m = startMonitor({ projects: [{ path: r, enabled: true }], idleSeconds: 600, pollSeconds: 1 }, (a, done) => { fired++; done && done(); });
  try {
    await new Promise(resolve => setTimeout(resolve, 4000));
    assert.ok(fired > 0, '窗口早就关了的残留审批不该挡住新的提醒');
    assert.equal(fs.existsSync(path.join(process.env.GIT_GUARD_STATE, `approval-${stale.id}.json`)), false, '残留审批文件应被清掉');
  } finally { m.close(); }
});

test('窗口自查：有效审批通过，失效审批带回原因', () => {
  const r = fixture();
  write(r, 'a.txt', '待提交');
  const s = snapshot(r);
  const a = { ...s, message: 'x', id: crypto.randomUUID() };
  fs.mkdirSync(process.env.GIT_GUARD_STATE, { recursive: true });
  const file = path.join(process.env.GIT_GUARD_STATE, `approval-${a.id}.json`);
  fs.writeFileSync(file, JSON.stringify(a));
  const win = path.join(folder, 'window.ps1');
  // 有效：这条路径正是窗口每 3 秒做的复查
  const okRun = spawnRaw(folder, 'pwsh', ['-NoProfile', '-STA', '-File', win, '-Approval', file, '-NodeExe', process.execPath, '-SelfTestTimer']);
  const ok = JSON.parse(okRun.stdout.trim());
  assert.equal(ok.ok, true, '有效审批的复查必须通过：' + ok.text);
  assert.equal(okRun.status, 0);
  // 失效：授权之后工作区又变了，复查必须失败并带回原因
  write(r, 'a.txt', '授权之后又改了');
  const staleFile = path.join(process.env.GIT_GUARD_STATE, `approval-stale-${a.id}.json`);
  fs.writeFileSync(staleFile, JSON.stringify(a));
  const badRun = spawnRaw(folder, 'pwsh', ['-NoProfile', '-STA', '-File', win, '-Approval', staleFile, '-NodeExe', process.execPath, '-SelfTestTimer']);
  const bad = JSON.parse(badRun.stdout.trim());
  assert.equal(bad.ok, false, '失效审批的复查必须失败');
  assert.equal(badRun.status, 1, '复查失败时要给出非零退出码');
  assert.match(bad.text, /失效|变化|过期/, '失败时要带上人能看懂的原因');
});

test('环境自查识别缺 git、缺 pwsh、缺提交身份', () => {
  const all = { exec: () => ({ ok: true, out: 'git version 2.40.0' }) };
  // pwsh 那条命令要返回主版本号，其它返回版本串
  const fakeFull = { exec: (f, a) => (a.some(x => String(x).includes('PSVersionTable')) ? { ok: true, out: '7' } : { ok: true, out: 'git version 2.40.0' }) };
  const good = inspectPrereqs(fakeFull);
  assert.equal(good.ok, true, '全齐时应当 ok');
  assert.deepEqual(good.missing, []);

  const noGit = inspectPrereqs({ exec: (f) => (f === 'git' ? { ok: false, out: '' } : { ok: true, out: '7' }) });
  assert.equal(noGit.ok, false);
  assert.deepEqual(noGit.missing, ['git']);
  // git 都没有时不再追问提交身份（没有意义）
  assert.equal(noGit.items.some(i => i.id === 'identity'), false);

  // 完全没有 PowerShell：才算缺
  const noPwsh = inspectPrereqs({ exec: (f, a) => (f === 'pwsh' || f === 'powershell.exe' ? { ok: false, out: '' } : { ok: true, out: 'x' }) });
  assert.deepEqual(noPwsh.missing, ['pwsh']);
  assert.equal(noPwsh.items.find(i => i.id === 'pwsh').fix, 'download');

  // 只有 Windows 自带的 5.1：够用，不该再拦人（弹窗脚本两个宿主都兼容）
  const onlyLegacy = inspectPrereqs({ exec: (f, a) => (f === 'pwsh' ? { ok: false, out: '' } : (f === 'powershell.exe' ? { ok: true, out: '5' } : { ok: true, out: 'x' })) });
  assert.equal(onlyLegacy.ok, true, '只有 5.1 时应当可用');
  assert.match(onlyLegacy.items.find(i => i.id === 'pwsh').detail, /Windows PowerShell 5/);

  // Git 太旧：--pathspec-from-file 要 2.25，否则每次提交都失败，要提前说清
  const oldGit = inspectPrereqs({ exec: (f, a) => (f === 'git' && a[0] === '--version' ? { ok: true, out: 'git version 2.24.0.windows.1' } : { ok: true, out: '7' }) });
  assert.equal(oldGit.ok, false);
  assert.deepEqual(oldGit.missing, ['git']);
  assert.match(oldGit.items.find(i => i.id === 'git').detail, /太旧/);

  // 身份只配在仓库本地（公司常见）：不该判成没配
  const repoLocal = inspectPrereqs({
    exec: (f, a) => {
      if (a.some(x => String(x).includes('PSVersionTable'))) return { ok: true, out: '7' };
      if (f === 'git' && a[0] === '--version') return { ok: true, out: 'git version 2.53.0.windows.1' };
      if (f === 'git' && a[0] === '-C' && a.includes('user.name')) return { ok: true, out: 'Repo User' };
      if (f === 'git' && a[0] === '-C' && a.includes('user.email')) return { ok: true, out: 'repo@example.invalid' };
      return { ok: false, out: '' };     // 全局身份为空
    },
    projects: ['D:/project/1']
  });
  assert.equal(repoLocal.ok, true, '仓库本地身份也要算数');
  assert.match(repoLocal.items.find(i => i.id === 'identity').detail, /仓库本地/);

  const noId = inspectPrereqs({ exec: (f, a) => (a.includes('config') ? { ok: false, out: '' } : (a.some(x => String(x).includes('PSVersionTable')) ? { ok: true, out: '7' } : { ok: true, out: 'x' })) });
  assert.deepEqual(noId.missing, ['identity']);
  const idItem = noId.items.find(i => i.id === 'identity');
  assert.equal(idItem.fix, 'config');
  assert.equal(idItem.commands.length, 2);
});

test('安装包挑法：Git 取 64 位安装器，PowerShell 取最新带 MSI 的稳定版', () => {
  const gitRel = { assets: [
    { name: 'Git-2.56.1-32-bit.exe', browser_download_url: 'u32', size: 1 },
    { name: 'Git-2.56.1-64-bit.exe', browser_download_url: 'u64', size: 2 },
    { name: 'PortableGit.7z.exe', browser_download_url: 'portable', size: 3 }
  ] };
  assert.equal(pickGitAsset(gitRel).url, 'u64');
  assert.equal(pickGitAsset({ assets: [] }), null);

  // 最新版常常只发 zip，要往更早的稳定版退
  const rels = [
    { tag_name: 'v7.7.0', draft: false, prerelease: false, assets: [{ name: 'PowerShell-7.7.0-win-x64.zip', browser_download_url: 'zip' }] },
    { tag_name: 'v7.7.0-rc.1', draft: false, prerelease: true, assets: [{ name: 'PowerShell-7.7.0-rc.1-win-x64.msi', browser_download_url: 'rc' }] },
    { tag_name: 'v7.6.10', draft: false, prerelease: false, assets: [{ name: 'PowerShell-7.6.10-win-x64.msi', browser_download_url: 'msi', size: 9 }] }
  ];
  const ps = pickPowerShellMsi(rels);
  assert.equal(ps.url, 'msi', '要跳过只有 zip 的最新版，也要跳过预发布');
  assert.equal(ps.version, 'v7.6.10');
});


test('GitHub 连不上时退国内镜像，按目录列表挑最新版本', () => {
  const listing = [
    { name: 'v2.55.0.windows.3/', type: 'dir' },
    { name: 'v2.56.1.windows.1/', type: 'dir' },
    { name: 'v2.56.1.windows.10/', type: 'dir' },
    { name: 'portable/', type: 'dir' },
    { name: 'readme.md', type: 'file' }
  ];
  const tag = pickMirrorGitTag(listing);
  assert.equal(tag, 'v2.56.1.windows.10', '按出现顺序取最后一个版本目录，不能按字符串排序');
  const asset = mirrorGitAsset(tag);
  assert.equal(asset.name, 'Git-2.56.1-64-bit.exe');
  assert.match(asset.url, /^https:\/\/registry\.npmmirror\.com\/-\/binary\/git-for-windows\/v2\.56\.1\.windows\.10\//);
  assert.equal(pickMirrorGitTag([]), null);
  assert.equal(pickMirrorGitTag(null), null);
  assert.equal(pickMirrorGitTag([{ name: 'v1.0.0/' }]), null, '不完整的版本号不算');
});


test('改无关文件不作废确认，改批准的文件才作废并说清是哪个', async () => {
  const r = fixture(); write(r, 'a.txt', 'approved'); write(r, 'b.txt', 'other');
  const a = { ...snapshot(r, ['a.txt']), message: 'scope test' };
  // 只改了 b.txt（不在批准范围内）——这份确认仍然有效，提交也只提交 a.txt
  write(r, 'b.txt', 'other changed');
  assert.equal(sameContent(a, snapshot(r, ['a.txt'])), true, '无关文件变化不该作废确认');
  // 批准的那个文件被改了，才必须作废，并且提示里要带出文件名
  write(r, 'a.txt', 'approved changed');
  const now = snapshot(r, ['a.txt']);
  assert.equal(sameContent(a, now), false, '批准的文件变了必须作废');
  assert.deepEqual(contentDiff(a, now), ['a.txt']);
});

test('监听无关文件不作废确认，只有确认覆盖的文件变了才作废', async () => {
  const r = fixture(); write(r, 'a.txt', 'approved');
  const got = [];
  const m = startMonitor({ projects: [{ path: r, enabled: true }], idleSeconds: 600, pollSeconds: 1800 }, (a) => got.push(a));
  try {
    const repo = snapshot(r).repo;
    m.tracker.items.get(repo).since = Date.now() - 601000;
    for (let i = 0; i < 80 && !got.length; i++) { await new Promise(res => setTimeout(res, 100)); m.check(); }
    assert.equal(got.length, 1, '应先弹出一份确认');
    const a = got[0];
    assert.deepEqual(a.paths, ['a.txt'], '这份确认只覆盖 a.txt');
    // 在同一个仓库里新建别的文件：不该作废这份确认
    write(r, 'b.txt', 'unrelated work');
    await new Promise(res => setTimeout(res, 400));
    validate(a);
    // 确认覆盖的那个文件真的改了，才必须作废，并说清是哪个文件
    write(r, 'a.txt', 'approved changed');
    await new Promise(res => setTimeout(res, 400));
    assert.throws(() => validate(a), /旧确认失效/);
    assert.throws(() => validate(a), /a\.txt/);
  } finally { m.close(); }
});

test('外部 git 刷新索引 stat（内容没变）时确认仍有效且能提交', async () => {
  const r = fixture(); write(r, 'a.txt', 'ready');
  const a = createApproval(r, ['a.txt'], 'stat refresh');
  // 模拟：编辑器/IDE 碰过一个「不在提交范围里、内容也没改」的已跟踪文件，随后外部 git status 刷新索引 stat
  const old = new Date('2001-01-01T00:00:00Z');
  fs.utimesSync(path.join(r, 'b.txt'), old, old);
  spawnRaw(r, 'git', ['status', '--porcelain']);
  const after = snapshot(r, ['a.txt']);
  assert.notEqual(after.version, a.version, '前提：索引确实被刷新，version 应当变化');
  assert.equal(sameContent(a, after), true, '内容没变');
  validate(a);                        // 弹窗每 3 秒做的就是这个：必须通过
  commit(a);                          // 以前这里会抛「版本已变化，旧确认失效」
  assert.equal(git(r, 'log', '-1', '--pretty=%s'), 'stat refresh');
});

test('包名必须固定：它决定用户配置目录，改名会让老配置看起来丢了', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, 'git-quiet-helper',
    'Electron 用 package.json 的 name 推导 %APPDATA% 目录；改名等于换一个空配置目录，用户会以为设置被删了');
});

test('默认 hook 存在时隐藏窗口确认按钮阻断', () => {
  const r = fixture(); write(r, 'a.txt', 'hook'); const hook = path.join(r, '.git', 'hooks', 'pre-commit'); fs.writeFileSync(hook, '#!/bin/sh\necho bad > hook-ran\n', { mode: 0o755 }); const a = approve(r); assert.match(a.reasons.join(), /hook/);
  const f = path.join(base, 'blocked.json'); fs.writeFileSync(f, JSON.stringify(a)); const old = git(r, 'rev-parse', 'HEAD');
  const result = run(folder, 'pwsh', ['-NoProfile', '-STA', '-File', path.join(folder, 'window.ps1'), '-Approval', f, '-SelfTest', 'confirm', '-NodeExe', process.execPath]);
  assert.equal(JSON.parse(result), ''); assert.equal(git(r, 'rev-parse', 'HEAD'), old); assert.equal(fs.existsSync(path.join(r, 'hook-ran')), false);
});
test('Windows 大小写别名共用身份、运行标记、协调锁与冷却', () => {
  const r = fixture(), alias = process.platform === 'win32' ? r.toUpperCase() : r;
  const realStat = fs.statSync(r), aliasStat = fs.statSync(alias);
  assert.equal(realStat.dev, aliasStat.dev); assert.equal(realStat.ino, aliasStat.ino);
  write(r, 'a.txt', 'case-sensitive authorization');
  const a = createApproval(r, ['a.txt'], 'case alias test'), aliased = snapshot(alias, ['a.txt']);
  assert.equal(a.repo, aliased.repo); assert.equal(a.version, aliased.version);
  const head = git(r, 'rev-parse', 'HEAD'), indexFile = path.join(r, '.git', 'index'), index = fs.readFileSync(indexFile);
  marker(alias, 'begin', 'case-writer');
  try { assert.equal(busy(r), true); assert.throws(() => commit(a), /运行标记/); }
  finally { marker(r, 'end', 'case-writer'); }
  marker(r, 'begin', 'reverse-case-writer');
  try { assert.equal(busy(alias), true); assert.throws(() => commit({ ...a, repo: alias }), /运行标记/); }
  finally { marker(alias, 'end', 'reverse-case-writer'); }
  const lock = path.join(process.env.GIT_GUARD_STATE, 'run-' + digest(a.repo) + '.json.lock');
  fs.writeFileSync(lock, 'fixture-owned coordination lock', { flag: 'wx' });
  try {
    assert.equal(busy(alias), true); assert.throws(() => commit({ ...a, repo: alias }), /协调锁/);
    assert.throws(() => marker(alias, 'begin', 'blocked'), /EEXIST/);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'fixture-owned coordination lock');
  } finally { fs.unlinkSync(lock); }
  const tracker = new Tracker(600, 7200); tracker.observe(alias, a.version, 0);
  assert.equal(tracker.ready(r, false, 600), true); tracker.reject(r, a.version, 600);
  assert.equal(tracker.ready(alias, false, 601), false); assert.equal(tracker.items.size, 1);
  assert.equal(git(r, 'rev-parse', 'HEAD'), head); assert.deepEqual(fs.readFileSync(indexFile), index);
  record('case-alias', { repo: r, alias, canonicalRepo: a.repo, samePhysicalDirectory: true, version: a.version, headBefore: head, headAfter: head, indexBefore: digest(index), indexAfter: digest(fs.readFileSync(indexFile)), busyAndLockBlocked: true, sharedCooldown: true });
});
test('索引只读在创建提交前阻断，HEAD、索引和其他部分暂存不变', () => {
  const r = fixture(); write(r, 'a.txt', 'confirmed'); write(r, 'b.txt', 'staged-other'); git(r, 'add', 'b.txt'); write(r, 'b.txt', 'unselected-work');
  const a = createApproval(r, ['a.txt'], 'readonly test'), indexFile = path.join(r, '.git', 'index');
  const head = git(r, 'rev-parse', 'HEAD'), index = fs.readFileSync(indexFile), mode = fs.statSync(indexFile).mode;
  fs.chmodSync(indexFile, 0o444);
  try {
    assert.throws(() => commit(a), /索引只读或不可发布，未创建提交/);
    assert.equal(git(r, 'rev-parse', 'HEAD'), head); assert.deepEqual(fs.readFileSync(indexFile), index);
    assert.equal(git(r, 'show', ':b.txt'), 'staged-other'); assert.equal(fs.readFileSync(path.join(r, 'b.txt'), 'utf8'), 'unselected-work');
    assert.equal(fs.readFileSync(path.join(r, 'a.txt'), 'utf8'), 'confirmed'); assert.equal(fs.existsSync(indexFile + '.lock'), false);
    record('readonly-index', { repo: r, headBefore: head, headAfter: head, indexBefore: digest(index), indexAfter: digest(fs.readFileSync(indexFile)), blockedBeforeCommit: true, unselectedPartialStagePreserved: true });
  } finally { fs.chmodSync(indexFile, mode); }
});
test('发布故障注入返回提交号、保留候选并阻断别名重试，真实 GUI 显示待恢复', () => {
  for (const mode of ['cli', 'gui']) {
    const r = fixture(); write(r, 'a.txt', 'confirmed-' + mode); write(r, 'b.txt', 'staged-other'); git(r, 'add', 'b.txt'); write(r, 'b.txt', 'unselected-work');
    const a = createApproval(r, ['a.txt'], 'publish failure ' + mode), indexFile = path.join(r, '.git', 'index'), index = fs.readFileSync(indexFile);
    const approval = path.join(base, 'publish-' + mode + '.json'), preload = path.join(base, 'inject-' + mode + '.mjs');
    fs.writeFileSync(approval, JSON.stringify(a));
    fs.writeFileSync(preload, "import fs from 'node:fs'; import path from 'node:path';\nconst target = " + JSON.stringify(path.resolve(indexFile).toLowerCase()) + ";\nconst rename = fs.renameSync; fs.renameSync = function(from, to) { if (path.resolve(to).toLowerCase() === target) { throw Object.assign(new Error('fixture final index publication EPERM'), { code: 'EPERM' }); } return rename.apply(this, arguments); };\n");
    const extra = { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href };
    let details, cliExit;
    if (mode === 'cli') {
      const p = spawnSync(process.execPath, [path.join(folder, 'guard.mjs'), 'commit', '--approval', approval], { cwd: folder, env: { ...process.env, ...extra }, encoding: 'utf8', windowsHide: true, timeout: 45000 });
      assert.equal(p.status, 2, p.stderr || p.stdout); cliExit = p.status; details = JSON.parse(p.stdout);
      assert.equal(details.status, 'committed-index-pending'); assert.match(details.message, /提交已生成，索引待恢复/);
    } else {
      details = JSON.parse(run(folder, 'pwsh', ['-NoProfile', '-STA', '-File', path.join(folder, 'window.ps1'), '-Approval', approval, '-SelfTest', 'confirm', '-SelfTestDetails', '-NodeExe', process.execPath], extra));
      assert.equal(details.outcome, 'committed-index-pending'); assert.match(details.status, /提交已生成，索引待恢复/);
      assert.equal(details.confirmEnabled, false); assert.equal(details.handleCreated, true);
    }
    const head = git(r, 'rev-parse', 'HEAD'); assert.notEqual(head, a.head); assert.equal(git(r, 'show', 'HEAD:a.txt'), 'confirmed-' + mode);
    assert.deepEqual(fs.readFileSync(indexFile), index); assert.equal(git(r, 'show', ':b.txt'), 'staged-other');
    assert.equal(fs.readFileSync(path.join(r, 'b.txt'), 'utf8'), 'unselected-work');
    const recovery = JSON.parse(run(folder, process.execPath, [path.join(folder, 'guard.mjs'), 'recovery', '--repo', r]));
    const alias = process.platform === 'win32' ? r.toUpperCase() : r;
    assert.deepEqual(JSON.parse(run(folder, process.execPath, [path.join(folder, 'guard.mjs'), 'recovery', '--repo', alias])), recovery);
    assert.equal(recovery.record.commit, head); assert.equal(recovery.record.status, 'committed-index-pending');
    assert.equal(fs.existsSync(recovery.record.nextIndex), true);
    assert.equal(run(r, 'git', ['show', ':a.txt'], { GIT_INDEX_FILE: recovery.record.nextIndex }), 'confirmed-' + mode);
    assert.equal(run(r, 'git', ['show', ':b.txt'], { GIT_INDEX_FILE: recovery.record.nextIndex }), 'staged-other');
    assert.throws(() => validate(a), /事务尚未完成|恢复记录/); assert.throws(() => commit({ ...a, repo: alias }), /事务尚未完成|恢复记录/);
    if (mode === 'gui') { assert.ok(details.status.includes(head)); assert.ok(details.status.includes(recovery.recoveryFile)); assert.ok(details.status.includes(recovery.record.nextIndex)); }
    record('publication-failure-' + mode, { repo: r, previousHead: a.head, commit: head, indexBefore: digest(index), indexAfter: digest(fs.readFileSync(indexFile)), recoveryFile: recovery.recoveryFile, indexCandidate: recovery.record.nextIndex, candidateSelectedAndOtherStageVerified: true, aliasRetryBlocked: true, cliExit, gui: mode === 'gui' ? details : undefined });
  }
});
test('安装入口拒绝非 PowerShell 7 宿主且未调用任务注册', () => {
  const installer = path.join(folder, 'install-task.ps1').replaceAll("'", "''");
  const script = "$script:registered = $false; function Register-ScheduledTask { $script:registered = $true; throw 'unexpected registration' }; $PSVersionTable.PSVersion = [version]'5.1'; try { & '" + installer + "'; throw 'installer did not block' } catch { if ($_.Exception.Message -notlike '*PowerShell 7*') { throw }; @{ message=$_.Exception.Message; registered=$script:registered } | ConvertTo-Json -Compress }";
  const result = JSON.parse(run(folder, 'pwsh', ['-NoProfile', '-Command', script]));
  assert.equal(result.registered, false); assert.match(result.message, /PowerShell 7/);
  record('powershell-host-guard', { simulatedVersion: '5.1 under PowerShell 7', ...result });
});
test('合法未跟踪嵌套 Git 工作树独立扫描，普通 skills 文件仍进入父仓库', () => {
  const r = fixture(), nested = path.join(r, 'skills', 'awesome-design-html'), linked = path.join(r, 'skills', 'linked 中文');
  fs.mkdirSync(nested, { recursive: true }); git(nested, 'init', '-q'); git(nested, 'config', 'user.name', 'Fixture'); git(nested, 'config', 'user.email', 'fixture@example.invalid');
  write(nested, 'child.txt', 'child base'); git(nested, 'add', '.'); git(nested, 'commit', '-qm', 'child base');
  git(nested, 'worktree', 'add', '-qb', 'nested-linked', linked); write(nested, 'child.txt', 'child dirty'); write(linked, 'linked.txt', 'linked new');
  write(r, 'skills/notes.txt', 'ordinary skills file'); write(r, 'a.txt', 'parent change');
  const parent = snapshot(r); assert.deepEqual(parent.reasons, []);
  assert.deepEqual(parent.nestedWorktrees.sort(), ['skills/awesome-design-html', 'skills/linked 中文']);
  assert.equal(parent.paths.some(p => p.startsWith('skills/awesome-design-html') || p.startsWith('skills/linked 中文')), false);
  assert.equal(parent.paths.includes('skills/notes.txt'), true);
  const found = scan(r); assert.deepEqual(found.errors, []); assert.equal(found.repos.length, 3);
  assert.equal(found.repos.filter(x => x.changes === 1).length, 2);
  const childIndex = fs.readFileSync(path.join(nested, '.git', 'index')), childHead = git(nested, 'rev-parse', 'HEAD');
  const result = commit(createApproval(r, parent.paths, 'parent only'));
  assert.equal(git(r, 'show', 'HEAD:skills/notes.txt'), 'ordinary skills file');
  assert.equal(git(r, 'ls-tree', 'HEAD', '--', 'skills/awesome-design-html', 'skills/linked 中文'), '');
  assert.equal(git(nested, 'rev-parse', 'HEAD'), childHead); assert.deepEqual(fs.readFileSync(path.join(nested, '.git', 'index')), childIndex);
  assert.equal(fs.readFileSync(path.join(nested, 'child.txt'), 'utf8'), 'child dirty');
  assert.equal(fs.readFileSync(path.join(linked, 'linked.txt'), 'utf8'), 'linked new');
  record('nested-worktrees', { repo: r, nestedWorktrees: parent.nestedWorktrees, parentPaths: parent.paths, scannedRepos: found.repos.map(x => x.repo), commit: result.commit, nestedIndexAndHeadUnchanged: true });
});
test('已跟踪 gitlink 子模块仍阻断', () => {
  const r = fixture(), head = git(r, 'rev-parse', 'HEAD');
  git(r, 'update-index', '--add', '--cacheinfo', '160000,' + head + ',skills/tracked-module'); write(r, 'a.txt', 'changed');
  const index = fs.readFileSync(path.join(r, '.git', 'index')), a = createApproval(r, ['a.txt'], 'must block submodule');
  assert.match(a.reasons.join(), /含子模块/); assert.throws(() => commit(a), /含子模块/);
  assert.equal(git(r, 'rev-parse', 'HEAD'), head); assert.deepEqual(fs.readFileSync(path.join(r, '.git', 'index')), index);
  record('tracked-submodule-blocked', { repo: r, head, reasons: a.reasons, indexUnchanged: true });
});
test('方括号及前导短横文件名按字面执行，不匹配其他改动', () => {
  const r = fixture(); write(r, '[ab].txt', 'literal bracket'); write(r, '-[xy] 中文.txt', 'literal dash');
  write(r, 'a.txt', 'unselected work'); write(r, 'b.txt', 'unselected staged'); git(r, 'add', 'b.txt'); write(r, 'b.txt', 'unselected partial work');
  const a = createApproval(r, ['[ab].txt', '-[xy] 中文.txt'], 'literal names'); const result = commit(a);
  const names = git(r, 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', result.commit).split('\0').filter(Boolean).sort();
  assert.deepEqual(names, ['-[xy] 中文.txt', '[ab].txt']);
  assert.equal(git(r, 'show', 'HEAD:a.txt'), 'base'); assert.equal(git(r, 'show', 'HEAD:b.txt'), 'base');
  assert.equal(git(r, 'show', ':b.txt'), 'unselected staged'); assert.equal(fs.readFileSync(path.join(r, 'b.txt'), 'utf8'), 'unselected partial work');
  assert.equal(fs.readFileSync(path.join(r, 'a.txt'), 'utf8'), 'unselected work');
  record('literal-paths', { repo: r, paths: a.paths, committedNames: names, commit: result.commit, otherPartialStagePreserved: true });
});
test('超过 Windows 32K 的真实合法文件清单经 stdin 完成增改删并保留其他暂存', () => {
  const r = fixture(), dir = '长清单 合法目录', paths = []; fs.mkdirSync(path.join(r, dir));
  for (let i = 0; i < 2600; i++) {
    const name = `${dir}/file-${String(i).padStart(4, '0')}-[literal]-long-path-segment-中文 空格.txt`;
    paths.push(name); write(r, name, 'before ' + i);
  }
  git(r, 'add', '--', dir); git(r, 'commit', '-qm', 'long-list baseline');
  for (let i = 0; i < paths.length; i++) { if (i % 2 === 0) fs.unlinkSync(path.join(r, paths[i])); else write(r, paths[i], 'after ' + i); }
  for (let i = 0; i < 64; i++) { const name = `${dir}/new-${i}-[literal]-long-path-segment-中文 空格.txt`; paths.push(name); write(r, name, 'new ' + i); }
  write(r, 'b.txt', 'other staged'); git(r, 'add', '--', 'b.txt'); write(r, 'b.txt', 'other partial work');
  const quotedUtf16Units = paths.reduce((sum, name) => sum + name.length + 3, 0);
  assert.ok(quotedUtf16Units > 32767); assert.ok(paths.length > 2472);
  const a = createApproval(r, paths, 'stdin long list'); assert.deepEqual(a.reasons, []); const result = commit(a);
  const committedNames = git(r, 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', result.commit).split('\0').filter(Boolean);
  assert.deepEqual(committedNames.sort(), [...paths].sort());
  assert.equal(git(r, 'show', 'HEAD:b.txt'), 'base'); assert.equal(git(r, 'show', ':b.txt'), 'other staged');
  assert.equal(fs.readFileSync(path.join(r, 'b.txt'), 'utf8'), 'other partial work');
  assert.equal(git(r, 'show', 'HEAD:' + paths[1]), 'after 1');
  const treeNames = git(r, 'ls-tree', '-rz', '--name-only', 'HEAD').split('\0').filter(Boolean);
  assert.deepEqual(treeNames.sort(), ['a.txt', 'b.txt', ...paths.filter((_, i) => i >= 2600 || i % 2 === 1)].sort());
  assert.equal(git(r, 'show', 'HEAD:' + paths.at(-1)), 'new 63');
  record('long-list-stdin', { repo: r, pathCount: paths.length, quotedUtf16Units, maxAbsolutePathLength: Math.max(...paths.map(name => path.join(r, name).length)), deleted: 1300, modified: 1300, added: 64, actualCommittedCount: committedNames.length, commit: result.commit, otherPartialStagePreserved: true });
});
test('索引发布与恢复落盘双故障后，新 ID 与大小写别名仍被提交前持久门禁阻断', () => {
  for (const mode of ['cli', 'gui']) {
    const r = fixture(); write(r, 'a.txt', 'double-fault-' + mode); write(r, 'b.txt', 'other staged'); git(r, 'add', 'b.txt'); write(r, 'b.txt', 'other work');
    const a = createApproval(r, ['a.txt'], 'double failure ' + mode), indexFile = path.join(r, '.git', 'index'), index = fs.readFileSync(indexFile);
    const transactionFile = path.join(process.env.GIT_GUARD_STATE, 'transaction-' + digest(a.repo) + '.json');
    const approval = path.join(base, 'double-' + mode + '.json'), preload = path.join(base, 'double-inject-' + mode + '.mjs'), gateProof = path.join(base, 'gate-proof-' + mode + '.json');
    fs.writeFileSync(approval, JSON.stringify(a));
    fs.writeFileSync(preload, "import fs from 'node:fs'; import path from 'node:path'; import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';\nconst target = " + JSON.stringify(path.resolve(indexFile).toLowerCase()) + "; const gate = " + JSON.stringify(transactionFile) + "; const proof = " + JSON.stringify(gateProof) + "; const originalSpawn = cp.spawnSync; cp.spawnSync = function(exe,args,options) { if (args[0] === 'commit') { const record = JSON.parse(fs.readFileSync(gate,'utf8')); fs.writeFileSync(proof,JSON.stringify(record)); } return originalSpawn.apply(this,arguments); }; syncBuiltinESMExports();\nconst rename=fs.renameSync; fs.renameSync=function(from,to) { const dest=path.resolve(to); if(dest.toLowerCase()===target || /^recovery-.*\\.json$/.test(path.basename(dest))) throw Object.assign(new Error('fixture index and recovery publication EPERM'),{code:'EPERM'}); return rename.apply(this,arguments); };\n");
    const extra = { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href }; let details;
    if (mode === 'cli') {
      const p = spawnSync(process.execPath, [path.join(folder, 'guard.mjs'), 'commit', '--approval', approval], { cwd: folder, env: { ...process.env, ...extra }, encoding: 'utf8', windowsHide: true, timeout: 45000 });
      assert.equal(p.status, 2, p.stderr || p.stdout); details = JSON.parse(p.stdout); assert.equal(details.recoveryWritten, false); assert.equal(fs.existsSync(details.recoveryFile), false);
    } else {
      details = JSON.parse(run(folder, 'pwsh', ['-NoProfile', '-STA', '-File', path.join(folder, 'window.ps1'), '-Approval', approval, '-SelfTest', 'confirm', '-SelfTestDetails', '-NodeExe', process.execPath], extra));
      assert.equal(details.outcome, 'committed-index-pending'); assert.match(details.status, /恢复记录未落盘，持久事务门禁保持/);
      assert.ok(details.status.includes(transactionFile)); assert.equal(details.confirmEnabled, false); assert.equal(details.handleCreated, true);
    }
    const head = git(r, 'rev-parse', 'HEAD'), pending = JSON.parse(fs.readFileSync(transactionFile, 'utf8')), beforeCommit = JSON.parse(fs.readFileSync(gateProof, 'utf8'));
    assert.equal(beforeCommit.status, 'prepared'); assert.equal(beforeCommit.previousHead, a.head); assert.deepEqual(beforeCommit.paths, ['a.txt']);
    assert.equal(pending.commit, head); assert.equal(pending.status, 'committed-index-pending'); assert.notEqual(head, a.head); assert.deepEqual(fs.readFileSync(indexFile), index);
    write(r, 'c.txt', 'new approval must block'); const fresh = createApproval(r, ['c.txt'], 'new id blocked'); assert.notEqual(fresh.id, a.id);
    const alias = process.platform === 'win32' ? r.toUpperCase() : r;
    assert.throws(() => validate(fresh), /事务尚未完成/); assert.throws(() => commit({ ...fresh, repo: alias }), /事务尚未完成/);
    assert.equal(busy(r), true); assert.equal(busy(alias), true); assert.equal(git(r, 'rev-list', '--count', 'HEAD'), '2');
    const inspection = JSON.parse(run(folder, process.execPath, [path.join(folder, 'guard.mjs'), 'recovery', '--repo', alias]));
    assert.equal(inspection.record, null); assert.equal(inspection.transactionFile, transactionFile); assert.equal(inspection.transaction.commit, head);
    assert.equal(fs.existsSync(pending.nextIndex), true); assert.equal(run(r, 'git', ['show', ':b.txt'], { GIT_INDEX_FILE: pending.nextIndex }), 'other staged');
    if (mode === 'gui') assert.ok(details.status.includes(head));
    record('persistent-transaction-gate-' + mode, { repo: r, commit: head, transactionFile, gateProof, recoveryWritten: false, freshIdRejected: fresh.id, aliasBlocked: true, indexUnchanged: true, gui: mode === 'gui' ? details : undefined });
  }
});
test('安装 settings 明确无限执行时长，Mock 不访问任务计划服务', () => {
  const installer = path.join(folder, 'install-task.ps1').replaceAll("'", "''");
  const script = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $global:gitGuardFixtureSettings=$null; function New-ScheduledTaskAction { param($Execute,$Argument) @{Execute=$Execute;Argument=$Argument} }; function New-ScheduledTaskTrigger { param([switch]$AtLogOn,$User) @{} }; function New-ScheduledTaskPrincipal { param($UserId,$LogonType,$RunLevel) @{} }; function New-ScheduledTaskSettingsSet { param($MultipleInstances,[TimeSpan]$ExecutionTimeLimit) $global:gitGuardFixtureSettings=@{multipleInstances=$MultipleInstances;executionTimeLimitTicks=$ExecutionTimeLimit.Ticks}; @{} }; function Register-ScheduledTask { param($TaskName,$Action,$Trigger,$Principal,$Settings,$Description) }; & '" + installer + "'; $global:gitGuardFixtureSettings | ConvertTo-Json -Compress";
  const result = JSON.parse(run(folder, 'pwsh', ['-NoProfile', '-Command', script]));
  assert.equal(result.executionTimeLimitTicks, 0); assert.equal(result.multipleInstances, 'IgnoreNew');
  record('unlimited-task-duration', { ...result, mockedOnly: true });
});
console.log(`隔离夹具：${base}`);

test('自启动开关：写配置、调宿主、浏览器模式如实说不支持', async () => {
  const { startPanel } = await import('./panel.mjs');
  // startPanel 会把 guard 的状态目录切到 dataDir/state；测完必须还原，
  // 否则后面的用例会把事务/审批写到别的目录里。
  const originalState = process.env.GIT_GUARD_STATE;
  try {
  const dir = fs.mkdtempSync(path.join(base, 'panel-'));
  const calls = [];
  const panel = await startPanel({
    port: 0, dataDir: dir, autoStartMonitor: false,
    setAutoStart: async (on) => { calls.push(on); return { openAtLogin: on }; }
  });
  try {
    const status = await (await fetch(panel.url + 'api/status')).json();
    assert.equal(status.autoStartSupported, true);
    assert.deepEqual(calls, [false], '启动时按配置对齐一次（默认关闭）');
    const post = (body) => fetch(panel.url + 'api/autostart', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const on = await (await post({ enabled: true })).json();
    assert.equal(on.ok, true); assert.equal(on.openAtLogin, true);
    assert.deepEqual(calls, [false, true]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).autoStart, true, '配置要落盘');
    const bad = await post({ enabled: 'yes' });
    assert.equal(bad.status, 400, '非布尔值要拦住');
  } finally { panel.stop(); }

  // 浏览器模式：没有宿主钩子，必须如实回 supported:false，不能假装成功
  const plain = await startPanel({ port: 0, dataDir: fs.mkdtempSync(path.join(base, 'panel-')), autoStartMonitor: false });
  try {
    const status = await (await fetch(plain.url + 'api/status')).json();
    assert.equal(status.autoStartSupported, false);
    const r = await (await fetch(plain.url + 'api/autostart', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true })
    })).json();
    assert.equal(r.supported, false);
    assert.ok(r.note && r.note.indexOf('浏览器') >= 0);
  } finally { plain.stop(); }
  } finally {
    useStateDir(originalState);
  }
});

test('自动提交通知只对新的 notify 提交触发一次', async () => {
  // 测试在 工具/git-guard/，通知模块在 electron/，跨两层
  const notifyUrl = pathToFileURL(path.join(folder, '..', '..', 'electron', 'notify.mjs')).href;
  const { watchAutoCommits } = await import(notifyUrl);
  const file = path.join(fs.mkdtempSync(path.join(base, 'notify-')), 'auto-commits.jsonl');
  fs.writeFileSync(file, JSON.stringify({ time: 't0', mode: 'notify', commit: 'old', count: 1 }) + '\n');
  const got = [];
  const w = watchAutoCommits({ file: file, intervalMs: 30, onCommit: (e) => got.push(e.commit) });
  try {
    w.poll();
    assert.deepEqual(got, [], '启动前的历史提交不该弹通知');
    fs.appendFileSync(file, JSON.stringify({ time: 't1', mode: 'notify', commit: 'aaa', count: 2, repo: 'D:/x/proj' }) + '\n');
    w.poll();
    assert.deepEqual(got, ['aaa']);
    w.poll();
    assert.deepEqual(got, ['aaa'], '同一条记录不该重复通知');
    fs.appendFileSync(file, JSON.stringify({ time: 't2', mode: 'silent', commit: 'bbb' }) + '\n');
    fs.appendFileSync(file, JSON.stringify({ time: 't3', mode: 'notify', error: 'boom' }) + '\n');
    w.poll();
    assert.deepEqual(got, ['aaa'], '静默模式与失败记录都不通知');
    fs.appendFileSync(file, JSON.stringify({ time: 't4', mode: 'notify', commit: 'ccc' }) + '\n');
    w.poll();
    assert.deepEqual(got, ['aaa', 'ccc']);
  } finally { w.stop(); }
});

test('恢复清理只对齐仍停在提交前的索引项，保留重新暂存的内容', () => {
  const r = fixture();
  const h0 = git(r, 'rev-parse', 'HEAD');
  // 提交前索引基线：此刻索引就是 h0，直接记下两个文件的条目
  const baseline = run(r, 'git', ['ls-files', '--stage', '-z']);
  // 模拟：提交已经落地（h1，a、b 都变了），但索引发布失败，事务停在 committed
  write(r, 'a.txt', 'committed a'); write(r, 'b.txt', 'committed b');
  git(r, 'add', 'a.txt', 'b.txt'); git(r, 'commit', '-qm', 'landed');
  const h1 = git(r, 'rev-parse', 'HEAD');
  // 失败后用户重新暂存 a（必须原样保留）；b 仍停在提交前旧值（应对齐到新提交）
  write(r, 'a.txt', 'later staged'); git(r, 'add', 'a.txt');
  const blobB0 = git(r, 'rev-parse', h0 + ':b.txt');
  git(r, 'update-index', '--cacheinfo', '100644,' + blobB0 + ',b.txt');
  write(r, 'a.txt', 'later worktree');
  const canonicalRepo = snapshot(r).repo;
  const key = digest(canonicalRepo);
  fs.mkdirSync(process.env.GIT_GUARD_STATE, { recursive: true });
  const txFile = path.join(process.env.GIT_GUARD_STATE, 'transaction-' + key + '.json');
  fs.writeFileSync(txFile, JSON.stringify({
    status: 'committed', repo: canonicalRepo, previousHead: h0, commit: h1, paths: ['a.txt', 'b.txt'],
    indexBefore: Buffer.from(baseline, 'utf8').toString('base64'), time: new Date().toISOString()
  }));
  const result = clearRecovery(r);
  assert.equal(result.cleared, true);
  assert.deepEqual(result.indexRepairedPaths, ['b.txt'], '只有停在旧值的 b 应对齐');
  assert.deepEqual(result.indexKeptPaths, ['a.txt'], '重新暂存的 a 应保持原样');
  assert.equal(git(r, 'show', ':a.txt'), 'later staged', '重新暂存的内容必须原样保留');
  assert.equal(git(r, 'show', ':b.txt'), 'committed b', '停在旧值的索引应对齐到提交内容');
  assert.equal(fs.readFileSync(path.join(r, 'a.txt'), 'utf8'), 'later worktree', '工作区不能被改动');
  assert.equal(fs.readFileSync(path.join(r, 'b.txt'), 'utf8'), 'committed b', '工作区不能被改动');
  assert.equal(fs.existsSync(txFile), false, '清理完成后事务文件应删除');
});

test('旧事务没有索引基线时不自动清理', () => {
  const r = fixture();
  const h0 = git(r, 'rev-parse', 'HEAD');
  write(r, 'b.txt', 'committed b'); git(r, 'add', 'b.txt'); git(r, 'commit', '-qm', 'landed');
  const h1 = git(r, 'rev-parse', 'HEAD');
  const blobB0 = git(r, 'rev-parse', h0 + ':b.txt');
  git(r, 'update-index', '--cacheinfo', '100644,' + blobB0 + ',b.txt');
  const canonicalRepo = snapshot(r).repo;
  const key = digest(canonicalRepo);
  fs.mkdirSync(process.env.GIT_GUARD_STATE, { recursive: true });
  const txFile = path.join(process.env.GIT_GUARD_STATE, 'transaction-' + key + '.json');
  fs.writeFileSync(txFile, JSON.stringify({ status: 'committed', repo: canonicalRepo, previousHead: h0, commit: h1, paths: ['b.txt'], time: new Date().toISOString() }));
  const result = clearRecovery(r);
  assert.equal(result.cleared, false, '没有基线不能猜，必须保持门禁');
  assert.equal(result.indexRepaired, false);
  assert.match(result.indexError, /基线/);
  assert.equal(git(r, 'rev-parse', ':b.txt'), blobB0, '拒绝清理时索引不能被改动');
  assert.equal(fs.existsSync(txFile), true, '门禁必须保留');
  fs.unlinkSync(txFile);
});

test('索引对齐失败时保持事务门禁，不谎报已清理', () => {
  const r = fixture();
  const head = git(r, 'rev-parse', 'HEAD');
  write(r, 'a.txt', 'stale');
  const canonicalRepo = snapshot(r).repo;
  const key = digest(canonicalRepo);
  fs.mkdirSync(process.env.GIT_GUARD_STATE, { recursive: true });
  const txFile = path.join(process.env.GIT_GUARD_STATE, 'transaction-' + key + '.json');
  const index = path.join(r, '.git', 'index');
  const backup = index + '.bak';
  fs.writeFileSync(txFile, JSON.stringify({
    status: 'prepared', repo: canonicalRepo, previousHead: head, commit: head, paths: ['a.txt'],
    indexBefore: '', time: new Date().toISOString()
  }));
  // 把索引换成目录：git 读不了索引，恢复动作不可能对齐
  fs.renameSync(index, backup);
  fs.mkdirSync(index);
  let result;
  try {
    assert.equal(recoveryReport(r).canClear, true, '恢复诊断本身应认为可以清理');
    result = clearRecovery(r);
  } finally {
    fs.rmdirSync(index);
    fs.renameSync(backup, index);
  }
  assert.equal(result.cleared, false, '索引没修好不能报 cleared');
  assert.equal(result.indexRepaired, false);
  assert.ok(result.indexError);
  assert.equal(fs.existsSync(txFile), true, '门禁必须保留');
  fs.unlinkSync(txFile);
});

test('准备提交期间新增的 hook 会被最终检查拦住且不执行', async () => {
  const r = fixture(); write(r, 'a.txt', 'hook race');
  const a = createApproval(r, ['a.txt'], 'hook race');
  fs.mkdirSync(process.env.GIT_GUARD_STATE, { recursive: true });
  const approvalFile = path.join(process.env.GIT_GUARD_STATE, 'approval-' + a.id + '.json');
  fs.writeFileSync(approvalFile, JSON.stringify(a));
  assert.ok(fs.existsSync(approvalFile));
  const hookDir = path.join(r, '.git', 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  const markerFile = path.join(r, 'hook-ran.txt');
  const hookBody = '#!/bin/sh\n: > "' + markerFile.replace(/\\/g, '/') + '"\nexit 0\n';
  const stateDir = process.env.GIT_GUARD_STATE;
  // 同一个状态目录里可能躺着前一条故障注入用例留下的 work 索引，
  // 必须只认这次提交新出现的那个，否则 hook 会在初始 validate 之前就被写进去。
  const staleWorkIndexes = new Set();
  try { for (const n of fs.readdirSync(stateDir)) if (/^work-.*\.index$/.test(n)) staleWorkIndexes.add(n); } catch (e) {}
  const workIndexPresent = () => {
    try { return fs.readdirSync(stateDir).some(n => /^work-.*\.index$/.test(n) && !staleWorkIndexes.has(n)); } catch (e) { return false; }
  };
  let hookWritten = false;
  const writeHook = () => {
    if (hookWritten) return;
    try { fs.writeFileSync(path.join(hookDir, 'pre-commit'), hookBody); hookWritten = true; } catch (e) {}
  };
  let watcher = null;
  try { watcher = fs.watch(stateDir, () => { if (workIndexPresent()) writeHook(); }); } catch (e) {}
  const child = spawn(process.execPath, [path.join(folder, 'guard.mjs'), 'commit', '--approval', approvalFile], { cwd: folder, windowsHide: true });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const exited = new Promise(resolve => child.on('exit', resolve));
  const poll = (async () => {
    for (let i = 0; i < 4000 && child.exitCode === null && !hookWritten; i++) {
      if (workIndexPresent()) writeHook();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  })();
  const code = await exited;
  await poll;
  if (watcher) watcher.close();
  try { fs.unlinkSync(path.join(hookDir, 'pre-commit')); } catch (e) {}
  assert.equal(hookWritten, true, '测试没能把 hook 注入到暂存和最终检查之间');
  assert.notEqual(code, 0, '新增 hook 后提交必须被阻断');
  assert.match(String(out) + String(err), /新增了提交 hook/);
  assert.equal(fs.existsSync(markerFile), false, '被拦住的 hook 不能真的执行');
  assert.equal(git(r, 'log', '-1', '--pretty=%s'), 'base');
});

test('接管的旧窗口退出后不会永久占住仓库', async () => {
  const r = fixture();
  write(r, 'a.txt', '待提交');
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(path.join(r, 'a.txt'), old, old);
  const a = { ...snapshot(r), message: 'adopted', id: crypto.randomUUID() };
  const stateDir = process.env.GIT_GUARD_STATE;
  fs.mkdirSync(stateDir, { recursive: true });
  const approvalFile = path.join(stateDir, 'approval-' + a.id + '.json');
  const windowFile = path.join(stateDir, 'window-' + a.id + '.json');
  fs.writeFileSync(approvalFile, JSON.stringify(a));
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(function(){}, 60000)'], { stdio: 'ignore', windowsHide: true });
  try {
    fs.writeFileSync(windowFile, JSON.stringify({ pid: sleeper.pid, repo: a.repo }));
    let fired = 0;
    const m = startMonitor({ projects: [{ path: r, enabled: true }], idleSeconds: 600, pollSeconds: 1 }, (x, done) => { fired++; if (done) done(); });
    try {
      await new Promise(resolve => setTimeout(resolve, 2500));
      assert.equal(fired, 0, '旧窗口还活着时不该重复弹');
      assert.ok(fs.existsSync(approvalFile), '接管后审批应还在');
      sleeper.kill();
      await new Promise(resolve => sleeper.exitCode !== null ? resolve() : sleeper.once('exit', resolve));
      await new Promise(resolve => setTimeout(resolve, 2500));
      assert.equal(fs.existsSync(approvalFile), false, '窗口退出后审批应被清掉，不能永久占用');
      assert.equal(fs.existsSync(windowFile), false, '窗口记录也应清掉');
    } finally { m.close(); }
  } finally {
    try { sleeper.kill(); } catch (e) {}
  }
});

test('面板拒绝异常 Host、跨源和非 JSON 的写请求', async () => {
  const { startPanel } = await import('./panel.mjs');
  const original = process.env.GIT_GUARD_STATE;
  const dir = fs.mkdtempSync(path.join(base, 'panel-sec-'));
  const panel = await startPanel({ port: 0, dataDir: dir });
  try {
    const port = panel.port;
    const raw = (opts) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: port, path: opts.path, method: opts.method, headers: opts.headers }, res => {
        let data = ''; res.on('data', d => { data += d; }); res.on('end', () => resolve({ status: res.statusCode, body: data }));
      });
      req.on('error', reject);
      if (opts.body) req.write(opts.body);
      req.end();
    });
    const body = '{}';
    const ok = await raw({ path: '/api/config', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, body: body });
    assert.equal(ok.status, 200, '本机正常请求应通过');
    const plain = await raw({ path: '/api/config', method: 'POST', headers: { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) }, body: body });
    assert.equal(plain.status, 415, '网页可用简单请求绕过预检，必须要求 JSON');
    const cross = await raw({ path: '/api/config', method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'content-length': Buffer.byteLength(body) }, body: body });
    assert.equal(cross.status, 403, '跨源 Origin 必须拒绝');
    const badHost = await raw({ path: '/api/status', method: 'GET', headers: { host: 'evil.example:' + port } });
    assert.equal(badHost.status, 403, '非本机 Host（DNS rebinding）必须拒绝');
  } finally {
    panel.stop();
    useStateDir(original);
  }
});

test('打包版面板与监视器共用 dataDir 里的状态目录', async () => {
  const { startPanel } = await import('./panel.mjs');
  const original = process.env.GIT_GUARD_STATE;
  const root = fs.mkdtempSync(path.join(base, 'panel-state-'));
  const dataDir = path.join(root, 'data');
  const stateDir = path.join(dataDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
  const real = path.normalize(fs.realpathSync.native(path.resolve(repo)));
  const canonicalRepo = process.platform === 'win32' ? real.toLowerCase().replace(/^[a-z]:/, d => d.toUpperCase()) : real;
  const key = crypto.createHash('sha256').update(Buffer.from(canonicalRepo)).digest('hex');
  fs.writeFileSync(path.join(stateDir, 'transaction-' + key + '.json'), JSON.stringify({
    status: 'prepared', repo: canonicalRepo, previousHead: null, paths: ['a.txt'], time: new Date().toISOString()
  }));
  const panel = await startPanel({ port: 0, dataDir: dataDir });
  try {
    const res = await fetch(panel.url + 'api/recover', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: repo }) });
    const result = await res.json();
    assert.equal(res.status, 200);
    assert.ok(result.transaction, '面板必须看到 dataDir/state 里的事务门禁');
    assert.equal(path.resolve(result.stateDir).toLowerCase(), path.resolve(stateDir).toLowerCase());
  } finally {
    panel.stop();
    useStateDir(original);
  }
});

test('安装脚本拒绝删除已有非安装目录并拒绝源=目标', () => {
  const root = fs.mkdtempSync(path.join(base, 'install-'));
  const src = path.join(root, 'pkg'); fs.mkdirSync(src);
  const helper = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe');
  assert.ok(fs.existsSync(helper));
  fs.copyFileSync(helper, path.join(src, 'GitQuietHelper.exe'));
  fs.copyFileSync(path.join(folder, '..', '..', '安装包', 'install.ps1'), path.join(src, 'install.ps1'));
  const target = path.join(root, 'user-dir'); fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'do not delete');
  const first = spawnRaw(src, 'pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(src, 'install.ps1'), '-Target', target, '-NoLaunch']);
  assert.notEqual(first.status, 0, '不认识的目录必须拒绝安装');
  // pwsh 重定向输出在本机走控制台代码页，中文可能解不回来；这里只确认它确实撞在安装脚本的检查上
  assert.match(String(first.stderr || ''), /install\.ps1/);
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'do not delete', '用户文件夹必须原样保留');
  const second = spawnRaw(src, 'pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(src, 'install.ps1'), '-Target', src, '-NoLaunch']);
  assert.notEqual(second.status, 0, '源目录不能当安装目标');
  assert.ok(fs.existsSync(path.join(src, 'GitQuietHelper.exe')), '安装包自身不能被删');
});

test('提交、运行标记与清理都会写进活动日志', () => {
  const r = fixture(); write(r, 'a.txt', 'activity');
  const a = approve(r); const c = commit(a);
  marker(r, 'begin', 'activity-token'); marker(r, 'end', 'activity-token');
  const events = readActivity(500);
  assert.ok(events.some(e => e.kind === 'commit' && e.commit === c.commit && e.repo === a.repo), '提交要留下活动记录');
  assert.ok(events.some(e => e.kind === 'marker-begin' && e.token === 'activity-token'), 'begin 要留下记录');
  assert.ok(events.some(e => e.kind === 'marker-end' && e.token === 'activity-token' && e.repo === a.repo), 'end 要留下记录');
});

test('阻断原因说清运行标记、残留判定与稍后提醒', () => {
  const r = fixture(); write(r, 'a.txt', 'blockers');
  const view = snapshot(r);
  const runFile = path.join(process.env.GIT_GUARD_STATE, 'run-' + digest(view.repo) + '.json');
  marker(r, 'begin', 'stale-token');
  let blockers = stateBlockers(r, view, { cooldownSeconds: 7200 });
  const first = blockers.find(b => b.kind === 'marker');
  assert.ok(first, '运行标记必须作为阻断原因出现');
  assert.equal(first.token, 'stale-token');
  assert.equal(first.stale, false, '刚开始的标记不该标成残留');
  // 13 小时前的标记要能自己说出来，用户才知道该收尾而不是干等
  fs.writeFileSync(runFile, JSON.stringify({ 'stale-token': { started: new Date(Date.now() - 13 * 3600 * 1000).toISOString() } }));
  blockers = stateBlockers(r, snapshot(r), { cooldownSeconds: 7200 });
  assert.equal(blockers.find(b => b.kind === 'marker').stale, true, '超过 12 小时应标为疑似残留');
  marker(r, 'end', 'stale-token');
  blockers = stateBlockers(r, snapshot(r), { cooldownSeconds: 7200 });
  assert.equal(blockers.some(b => b.kind === 'marker'), false, '收尾后不再阻断');
  const snoozeFile = path.join(process.env.GIT_GUARD_STATE, 'snooze-' + digest(view.repo) + '.json');
  fs.writeFileSync(snoozeFile, JSON.stringify({ until: Date.now() + 3600000 }));
  assert.ok(stateBlockers(r, snapshot(r), {}).some(b => b.kind === 'snooze'), '稍后提醒要出现在阻断原因里');
  fs.unlinkSync(snoozeFile);
});

test('面板活动接口能收尾运行标记并给出活动记录', async () => {
  const { startPanel } = await import('./panel.mjs');
  const original = process.env.GIT_GUARD_STATE;
  const root = fs.mkdtempSync(path.join(base, 'panel-activity-'));
  const dataDir = path.join(root, 'data');
  const stateDir = path.join(dataDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const repo = fixture(); write(repo, 'a.txt', 'panel activity');
  const real = path.normalize(fs.realpathSync.native(path.resolve(repo)));
  const canonicalRepo = process.platform === 'win32' ? real.toLowerCase().replace(/^[a-z]:/, d => d.toUpperCase()) : real;
  const runFile = path.join(stateDir, 'run-' + digest(canonicalRepo) + '.json');
  fs.writeFileSync(runFile, JSON.stringify({ 'panel-token': { started: new Date().toISOString() } }));
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    mode: 'remind', idleSeconds: 600, pollSeconds: 30, cooldownSeconds: 7200, autoStart: false,
    projects: [{ path: repo, enabled: true, branch: '' }]
  }));
  const panel = await startPanel({ port: 0, dataDir: dataDir });
  try {
    const res = await fetch(panel.url + 'api/marker', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repo, token: 'panel-token' })
    });
    const result = await res.json();
    assert.equal(res.status, 200);
    assert.equal(result.busy, false, '收尾后不该再忙');
    assert.deepEqual(JSON.parse(fs.readFileSync(runFile, 'utf8')), {}, '标记要从状态文件里删掉');
    const status = await (await fetch(panel.url + 'api/status')).json();
    assert.ok((status.activity || []).some(e => e.kind === 'marker-end' && e.token === 'panel-token'), '面板状态要带出活动记录');
    const projects = await (await fetch(panel.url + 'api/projects')).json();
    const row = (projects.projects || []).find(p => path.resolve(p.path).toLowerCase() === path.resolve(repo).toLowerCase());
    assert.ok(row, '面板要列出项目');
    assert.equal((row.blockers || []).some(b => b.kind === 'marker'), false, '收尾后不该再有运行标记阻断');
  } finally {
    panel.stop();
    useStateDir(original);
  }
});

test('已跟踪的 dist 改动照常提醒，未跟踪的 dist 仍按忽略目录处理', () => {
  const r = fixture();
  fs.mkdirSync(path.join(r, 'dist'), { recursive: true });
  write(r, 'dist/bundle.js', 'v1\n');
  git(r, 'add', '.'); git(r, 'commit', '-qm', 'track dist');
  write(r, 'dist/bundle.js', 'v2\n');
  const seen = snapshot(r);
  assert.deepEqual(seen.changes.map(c => c.path), ['dist/bundle.js'], '已跟踪的 dist 改动必须出现在改动列表里');
  assert.equal(seen.reasons.length, 0);
  const done = commit(approve(r));
  assert.equal(git(r, 'show', 'HEAD:dist/bundle.js'), 'v2', '提交内容要包含 dist 改动');
  assert.match(done.commit, /^[0-9a-f]{40,64}$/);
  // 没被跟踪的 dist 文件仍受忽略目录约束，不该被算进改动
  write(r, 'dist/other.js', 'x\n');
  assert.equal(snapshot(r).changes.some(c => c.path === 'dist/other.js'), false, '未跟踪的 dist 仍忽略');
});

test('同一路径既删除又未跟踪时给出可读原因，且不留下事务门禁', () => {
  const r = fixture();
  // 加 .gitignore 后 git rm --cached 的典型结果：索引里删除 + 工作区变成未跟踪
  git(r, 'rm', '--cached', 'a.txt');
  const seen = snapshot(r);
  assert.equal(seen.changes.length, 1, '同一路径要合并成一条');
  assert.equal(seen.reasons.some(x => x.includes('提交范围为空、重复')), false, '不该再报晦涩的「提交范围…重复」');
  assert.ok(seen.reasons.some(x => x.includes('git rm --cached')), '要说清这是需要人工决定的索引状态');
  // 空提交保护：提交前就该拒绝，而不是让 git 失败后留下永久门禁
  assert.throws(() => commit(approve(r)), /git rm --cached/);
  // 只看这个仓库自己的事务：状态目录是共享的，别的用例会故意留下门禁做验证
  const ownTransaction = path.join(process.env.GIT_GUARD_STATE, 'transaction-' + digest(seen.repo) + '.json');
  assert.equal(fs.existsSync(ownTransaction), false, '不能给这个仓库留下事务门禁');
  assert.equal(fs.existsSync(path.join(r, '.git', 'index.lock')), false, '不能留下索引锁');
  assert.equal(git(r, 'show', 'HEAD:a.txt'), 'base', 'HEAD 不能被改动');
  assert.equal(git(r, 'status', '--porcelain').split('\n').length, 2, '工作区状态保持原样');
});

test('提交成功后不留下 attempt 残留', () => {
  const r = fixture(); write(r, 'a.txt', 'no leftovers');
  const state = process.env.GIT_GUARD_STATE;
  const count = () => fs.readdirSync(state).filter(n => n.startsWith('attempt-')).length;
  const before = count();
  commit(approve(r));
  assert.equal(count(), before, '成功提交后 attempt 文件要删掉，不能一提交一条地攒着');
});

test('状态目录里过期的失败记录会被清剪，新记录保留', () => {
  const state = process.env.GIT_GUARD_STATE;
  fs.mkdirSync(state, { recursive: true });   // 单跑这条时状态目录还没被别的用例建出来
  const oldFile = path.join(state, 'invalid-prune-old.json');
  const newFile = path.join(state, 'invalid-prune-new.json');
  fs.writeFileSync(oldFile, '{}'); fs.writeFileSync(newFile, '{}');
  const past = new Date(Date.now() - 40 * 86400000);
  fs.utimesSync(oldFile, past, past);
  const result = pruneStateFiles(30);
  assert.ok(result.removed.includes('invalid-prune-old.json'), '40 天前的记录该清掉');
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(newFile), true, '新记录不能被误删');
  fs.unlinkSync(newFile);
});

test('残留的索引锁能被识别并清理', () => {
  const r = fixture(); write(r, 'a.txt', 'locked');
  const view = snapshot(r);
  assert.equal(stateBlockers(r, view, {}).some(b => b.kind === 'lock'), false, '没有锁时不该提示');
  const lockPath = path.join(r, '.git', 'index.lock');
  fs.writeFileSync(lockPath, '');
  // 刚创建的锁多半是正常 git 操作，不该立刻喊残留
  assert.equal(stateBlockers(r, view, {}).some(b => b.kind === 'lock'), false, '1 分钟内的锁不提示');
  const old = new Date(Date.now() - 5 * 60000); fs.utimesSync(lockPath, old, old);
  const blocker = stateBlockers(r, view, {}).find(b => b.kind === 'lock');
  assert.ok(blocker, '超过 1 分钟的锁要作为阻断原因');
  assert.equal(path.resolve(blocker.path).toLowerCase(), path.resolve(lockPath).toLowerCase(), '要给出真实锁路径');
  assert.equal(clearIndexLock(r).removed, true);
  assert.equal(fs.existsSync(lockPath), false, '清理后锁文件要消失');
  assert.ok(readActivity(50).some(e => e.kind === 'lock-clear'), '清理动作要写活动记录');
  assert.equal(clearIndexLock(r).removed, false, '没有锁时返回未删除而不是报错');
});

test('保存配置时没带 autoStart 不会把开机自启关掉', async () => {
  const { startPanel } = await import('./panel.mjs');
  const original = process.env.GIT_GUARD_STATE;
  try {
    const dir = fs.mkdtempSync(path.join(base, 'panel-autostart-'));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      mode: 'remind', idleSeconds: 600, pollSeconds: 30, cooldownSeconds: 7200, autoStart: true, projects: []
    }));
    const calls = [];
    const panel = await startPanel({
      port: 0, dataDir: dir, autoStartMonitor: false,
      setAutoStart: async (on) => { calls.push(on); return { openAtLogin: on }; }
    });
    try {
      assert.deepEqual(calls, [true], '启动时按配置对齐一次');
      // 界面保存只提交它自己管的字段，没带 autoStart
      const res = await fetch(panel.url + 'api/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: { mode: 'remind', idleSeconds: 900, pollSeconds: 30, cooldownSeconds: 7200, projects: [] } })
      });
      assert.equal(res.status, 200);
      const applied = await res.json();
      assert.equal(applied.config.autoStart, true, '响应里也要保留原值');
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
      assert.equal(saved.autoStart, true, '落盘配置不能把开机自启改回 false');
      assert.equal(saved.idleSeconds, 900, '本次修改的字段要生效');
      assert.deepEqual(calls, [true], '保存配置不该顺手改自启动');
      // 明确传 false 时仍然要能关掉
      const off = await fetch(panel.url + 'api/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: { mode: 'remind', idleSeconds: 900, pollSeconds: 30, cooldownSeconds: 7200, autoStart: false, projects: [] } })
      });
      assert.equal((await off.json()).config.autoStart, false);
    } finally { panel.stop(); }
  } finally { useStateDir(original); }
});

test('连续重启不会把「监视启动」刷满活动页', () => {
  const starts = () => readActivity(500).filter(e => e.kind === 'monitor-start').length;
  appendActivity({ kind: 'monitor-stop' });          // 先断开，避免受前面用例影响
  const before = starts();
  appendActivity({ kind: 'monitor-start', projects: 3 });
  appendActivity({ kind: 'monitor-start', projects: 3 });
  assert.equal(starts(), before + 1, '10 分钟内重复的启动只记一条');
  appendActivity({ kind: 'monitor-stop' });
  appendActivity({ kind: 'monitor-start', projects: 3 });
  assert.equal(starts(), before + 2, '中间隔了停止事件仍要单独记');
});

test('没有 PowerShell 7 时回退到系统自带的 5.1', () => {
  // 空 PATH 里没有 pwsh，解析器应当直接走 System32 的 powershell.exe（绝对路径）
  const script = "const g = await import('file:///D:/project/Git-Protect/工具/git-guard/guard.mjs'); console.log(g.shellPathForDisplay());";
  const tmpFile = path.join(base, 'shell-probe.mjs');
  fs.writeFileSync(tmpFile, script, 'utf8');
  const env = { ...process.env };
  delete env.GIT_GUARD_PWSH;
  env.PATH = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32';
  const r = spawnSync(process.execPath, [tmpFile], { encoding: 'utf8', env, windowsHide: true, timeout: 60000 });
  const picked = String(r.stdout || '').trim();
  assert.match(picked, /powershell\.exe$/i, '没有 pwsh 时必须回退到 powershell.exe，实际：' + picked);
  assert.ok(!/pwsh(\.exe)?$/i.test(picked), '不能回退到不存在的 pwsh');
  // 显式指定优先
  const explicit = spawnSync(process.execPath, [tmpFile], { encoding: 'utf8', env: { ...process.env, GIT_GUARD_PWSH: 'my-pwsh.exe' }, windowsHide: true, timeout: 60000 });
  assert.equal(String(explicit.stdout || '').trim(), 'my-pwsh.exe');
});

test('确认窗口在 Windows PowerShell 5.1 下也能跑', () => {
  const legacy = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!fs.existsSync(legacy)) return;   // 非 Windows 或没有 5.1：跳过
  const r = fixture(); write(r, 'a.txt', 'legacy host');
  const approval = { ...snapshot(r), message: '5.1 自检', id: 'legacy-host-' + Date.now(), proposedAt: Date.now() };
  const file = path.join(base, 'approval-legacy-host.json');
  fs.writeFileSync(file, JSON.stringify(approval), 'utf8');
  const legacyRun = spawnRaw(folder, legacy, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', path.join(folder, 'window.ps1'), '-Approval', file, '-SelfTest', 'cancel', '-SelfTestExit', '-NodeExe', process.execPath]);
  assert.equal(String(legacyRun.stdout || '').trim(), '"skipped"', '5.1 下取消按钮要输出 skipped');
  assert.equal(legacyRun.status, 3, '「本次不提交」的退出码约定是 3，5.1 也要一致');
});

test('提交失败但 HEAD 没动时自动清理，不留下事务门禁', () => {
  const r = fixture(); write(r, 'a.txt', 'signing fails');
  // 模拟别人仓库里常见的「要求 GPG 签名但私钥不可用」：提交必然失败
  git(r, 'config', 'commit.gpgsign', 'true');
  git(r, 'config', 'user.signingkey', 'DEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEF');
  const head = git(r, 'rev-parse', 'HEAD');
  const a = approve(r);
  const own = path.join(process.env.GIT_GUARD_STATE, 'transaction-' + digest(a.repo) + '.json');
  assert.throws(() => commit(a), /提交没有发生/);
  assert.equal(fs.existsSync(own), false, 'HEAD 没动就不该留下事务门禁');
  assert.equal(fs.existsSync(path.join(r, '.git', 'index.lock')), false, '不该留下索引锁');
  assert.equal(git(r, 'rev-parse', 'HEAD'), head, 'HEAD 不能被改动');
  assert.match(git(r, 'status', '--porcelain'), /M a\.txt/, '工作区改动要保持原样');
});

test('版本号比较：只认三段数字，脏数据一律当没变化', async () => {
  const { parseVersion, compareVersions } = await import('./update.mjs');
  assert.deepEqual(parseVersion('v0.8.23'), [0, 8, 23]);
  assert.deepEqual(parseVersion('0.9.0-beta.1'), [0, 9, 0], '后缀不影响比较');
  assert.equal(parseVersion('1.0'), null, '两段式不认');
  assert.equal(parseVersion(''), null);
  assert.equal(compareVersions('0.8.23', '0.8.24'), -1);
  assert.equal(compareVersions('0.9.0', '0.8.23'), 1);
  assert.equal(compareVersions('v0.8.23', '0.8.23'), 0);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  // 解析不了时返回 0：宁可少提示，也不要因为脏数据天天弹窗
  assert.equal(compareVersions('abc', '0.8.23'), 0);
  assert.equal(compareVersions(undefined, null), 0);
});

test('更新判断：新版本才提示，草稿/预发布/跳过都不提示', async () => {
  const { readRelease, decideUpdate, QUARK_URL, RELEASES_PAGE } = await import('./update.mjs');
  assert.equal(readRelease({ draft: true, tag_name: 'v0.9.0' }), null, '草稿不算发布');
  assert.equal(readRelease({ prerelease: true, tag_name: 'v0.9.0' }), null, '预发布不推给普通用户');
  assert.equal(readRelease({ tag_name: 'nightly' }), null, '不是版本号的 tag 不认');
  const rel = readRelease({ tag_name: 'v0.8.24', html_url: 'https://github.com/wxkuie/Git-Protect/releases/tag/v0.8.24', published_at: '2026-12-01T00:00:00Z', body: '修复若干问题' });
  assert.equal(rel.version, '0.8.24');
  assert.equal(rel.pageUrl, 'https://github.com/wxkuie/Git-Protect/releases/tag/v0.8.24');

  const fresh = decideUpdate('0.8.23', rel);
  assert.equal(fresh.hasUpdate, true);
  assert.equal(fresh.latest, '0.8.24');
  assert.equal(fresh.quarkUrl, QUARK_URL, '夸克链接固定不变');
  assert.equal(decideUpdate('0.8.24', rel).hasUpdate, false, '同版本不提示');
  assert.equal(decideUpdate('0.9.0', rel).hasUpdate, false, '已比它新就不提示');
  assert.equal(decideUpdate('0.8.23', rel, '0.8.24').hasUpdate, false, '点过「跳过这个版本」就不再提示');
  assert.equal(decideUpdate('0.8.23', rel, '0.8.20').hasUpdate, true, '跳过的旧版本不影响新版本');
  const none = decideUpdate('0.8.23', null);
  assert.equal(none.hasUpdate, false);
  assert.equal(none.pageUrl, RELEASES_PAGE, '查不到时也要给出发布页地址');
});

test('查更新失败时静默：不抛异常、不打扰用户', async () => {
  const { checkForUpdate, RELEASES_PAGE } = await import('./update.mjs');
  const failed = await checkForUpdate({
    current: '0.8.23',
    fetchJson: async () => { throw new Error('联网失败：ECONNREFUSED'); }
  });
  assert.equal(failed.hasUpdate, false);
  assert.match(failed.error, /ECONNREFUSED/, '失败原因要留下，便于排查');
  assert.equal(failed.pageUrl, RELEASES_PAGE);

  const ok = await checkForUpdate({
    current: '0.8.23',
    fetchJson: async () => ({ tag_name: 'v0.8.25', html_url: 'https://github.com/wxkuie/Git-Protect/releases/tag/v0.8.25' })
  });
  assert.equal(ok.hasUpdate, true);
  assert.equal(ok.latest, '0.8.25');

  // 接口地址可以被 GIT_GUARD_UPDATE_API 覆盖（自测指向本地假服务用）
  const seen = [];
  const saved = process.env.GIT_GUARD_UPDATE_API;
  process.env.GIT_GUARD_UPDATE_API = 'http://127.0.0.1:9/fake';
  try { await checkForUpdate({ current: '0.8.23', fetchJson: async (u) => { seen.push(u); return { tag_name: 'v0.8.23' }; } }); }
  finally { if (saved === undefined) delete process.env.GIT_GUARD_UPDATE_API; else process.env.GIT_GUARD_UPDATE_API = saved; }
  assert.deepEqual(seen, ['http://127.0.0.1:9/fake']);
});

test('面板：更新检查接口、跳过此版本、外链白名单', async () => {
  const { startPanel } = await import('./panel.mjs');
  const originalState = process.env.GIT_GUARD_STATE;
  const dir = fs.mkdtempSync(path.join(base, 'panel-update-'));
  const opened = [];
  let calls = 0;
  // 用远高于真实版本的号：这条用例不该因为仓库当前版本号变了就红
  let release = { version: '99.0.0', pageUrl: 'https://github.com/wxkuie/Git-Protect/releases/tag/v99.0.0', publishedAt: '2026-12-01T00:00:00Z' };
  const panel = await startPanel({
    port: 0, dataDir: dir, autoStartMonitor: false,
    checkUpdate: async (ctx) => { calls++; const { decideUpdate } = await import('./update.mjs'); return decideUpdate(ctx.current, release, ctx.skipVersion); },
    openUrl: async (url) => { opened.push(url); }
  });
  try {
    const first = await (await fetch(panel.url + 'api/update')).json();
    assert.equal(first.hasUpdate, true);
    assert.equal(first.latest, '99.0.0');
    assert.equal(first.quarkUrl, 'https://pan.quark.cn/s/90371f093e7b', '夸克链接要原样给出来');
    assert.equal(calls, 1);
    // 10 分钟缓存：再问一次不该再算
    await (await fetch(panel.url + 'api/update')).json();
    assert.equal(calls, 1, '缓存期内不重复检查');

    // 跳过这个版本后，强刷也不再提示
    const skip = await fetch(panel.url + 'api/update/skip', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: '99.0.0' }) });
    assert.equal(skip.status, 200);
    const afterSkip = await (await fetch(panel.url + 'api/update?force=1')).json();
    assert.equal(afterSkip.hasUpdate, false, '跳过之后同一版本不再提示');
    // 但用户自己点「立即检查」时不受跳过限制：跳过 = 别自动烦我，不是「永远别告诉我」
    const manual = await (await fetch(panel.url + 'api/update?force=1&ignoreSkip=1')).json();
    assert.equal(manual.hasUpdate, true, '手动检查要能重新看到被跳过的版本');
    assert.equal(manual.latest, '99.0.0');
    const badSkip = await fetch(panel.url + 'api/update/skip', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: 'latest' }) });
    assert.equal(badSkip.status, 400, '版本号要校验');

    // 外链白名单：只放行 github.com / pan.quark.cn 的 https
    const open = (url) => fetch(panel.url + 'api/open-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
    assert.equal((await open('https://github.com/wxkuie/Git-Protect/releases/latest')).status, 200);
    assert.equal((await open('https://pan.quark.cn/s/90371f093e7b')).status, 200);
    assert.deepEqual(opened, ['https://github.com/wxkuie/Git-Protect/releases/latest', 'https://pan.quark.cn/s/90371f093e7b']);
    assert.equal((await open('https://evil.example/x')).status, 400, '不能变成随便打开 URL 的通道');
    assert.equal((await open('http://github.com/x')).status, 400, '只允许 https');
    assert.equal((await open('javascript:alert(1)')).status, 400);

    // 关掉检查更新就不该联网（后端直接说 enabled:false）
    await fetch(panel.url + 'api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ config: { mode: 'remind', idleSeconds: 600, checkUpdates: false, projects: [] } }) });
    const before = calls;
    const off = await (await fetch(panel.url + 'api/update?force=1')).json();
    assert.equal(off.enabled, false);
    assert.equal(off.hasUpdate, false);
    assert.equal(calls, before, '开关关掉后不许再联网');
  } finally {
    panel.stop();
    if (originalState === undefined) delete process.env.GIT_GUARD_STATE; else process.env.GIT_GUARD_STATE = originalState;
  }
});
