#!/bin/sh
# Inlined at build time. The caller must durably fence this owned worktree before
# dispatch. An interrupted operation without a receipt is NOT permission to retry
# removal or reuse the path. This script never expires an operation identity by
# age: reconcile seals one only after proving no live process still holds it.
exec bun - "$1" "$2" <<'BUN_SCRIPT'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const input = JSON.parse(process.argv[2]);
const { ownership: o, head, operationId } = input;
const digest = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
// Reasons raised through fail() are fixed, operator-facing text; reconcile may
// surface them. Any other error stays generic.
const fail = (reason) => { throw Object.assign(new Error(reason), { operatorReason: true }); };
const inside = (root, child) => child.startsWith(root + '/');
const exists = (p) => { try { fs.lstatSync(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
const physical = (p) => { if (fs.realpathSync(p) !== p) fail('Canonical path changed'); };
// Legacy evidence is path-backed in this squad's workspace. Observe it in the
// same filesystem as Git removal; never accept the API host's path resolution.
const observeEvidence = (files) => {
  if (!Array.isArray(files) || !files.length || files.length > 1000 || JSON.stringify(files).length > 65536)
    fail('Unrecognized or oversized evidence records; retain for inspection');
  physical(o.workspace); physical(o.worktree); physical(o.gitDirectory);
  const tree = fs.lstatSync(o.worktree, { bigint: true });
  if (!tree.isDirectory() || `${tree.dev}:${tree.ino}` !== o.directoryIdentity) fail('Worktree directory identity changed');
  // Do not infer bind-mount identity from realpath: it does not resolve mount
  // aliases. Without a readable Linux mount table this correction fails closed.
  if (process.platform !== 'linux') fail('Evidence mount identity is unavailable; retain for inspection');
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map((line) => {
    const fields = line.split(' ');
    if (fields.length < 10 || !fields.includes('-')) fail('Evidence mount identity is unavailable');
    return fields[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  });
  // A mount inside either deletion root can expose external evidence to Git's
  // recursive unlink even when the evidence path itself crosses no mount.
  // Reusing this observer also checks mounts introduced before either recheck.
  if (mounts.some((mount) => [o.worktree, o.gitDirectory].some((root) => mount === root || inside(root, mount))))
    fail('Deletion root contains a mounted path; retain for inspection');
  const workspace = fs.lstatSync(o.workspace, { bigint: true });
  const privateGit = fs.lstatSync(o.gitDirectory, { bigint: true });
  const rootIds = [tree, privateGit].map((stat) => `${stat.dev}:${stat.ino}`);
  const identities = files.map((file) => {
    if (typeof file !== 'string' || !file.length || file.length > 4096 || file.includes('\0') || file.split('/').includes('..'))
      fail('Unrecognized evidence path; retain for inspection');
    const resolved = path.resolve(o.workspace, file);
    if (!inside(o.workspace, resolved) || resolved === o.worktree || inside(o.worktree, resolved) ||
        resolved === o.gitDirectory || inside(o.gitDirectory, resolved)) fail('Evidence is not safely outside the owned tree');
    if (mounts.some((mount) => inside(o.workspace, mount) && (resolved === mount || inside(mount, resolved))))
      fail('Evidence crosses a mounted workspace path; retain for inspection');
    physical(resolved);
    const ancestry = [];
    let current = o.workspace;
    for (const component of path.relative(o.workspace, resolved).split('/')) {
      const stat = fs.lstatSync(current, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== workspace.dev || rootIds.includes(`${stat.dev}:${stat.ino}`))
        fail('Evidence ancestry is unresolved or aliases the owned tree');
      ancestry.push(`${stat.dev}:${stat.ino}:${stat.mode}`);
      current = path.join(current, component);
    }
    const fingerprint = (stat) => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.dev !== workspace.dev || fingerprint(stat) !== fingerprint(fs.lstatSync(resolved, { bigint: true })))
        fail('Evidence is not an accessible stable regular file');
      ancestry.push(fingerprint(stat));
    } finally { fs.closeSync(fd); }
    physical(resolved);
    return ancestry;
  });
  return { files, identities };
};
// Reconcile reports any failure, including the identity checks below, as one
// specific uncertain result instead of an opaque runtime error. Nothing is
// released by it; only fixed fail() reasons are surfaced.
if (process.argv[3] === 'reconcile') process.on('uncaughtException', (error) => {
  let tree = 'present';
  try {
    if (!exists(o.worktree)) tree = 'missing';
    else {
      const stat = fs.lstatSync(o.worktree, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(o.worktree) !== o.worktree ||
          `${stat.dev}:${stat.ino}` !== o.directoryIdentity) tree = 'replaced';
    }
  } catch { tree = 'replaced'; }
  const reason = error && error.operatorReason ? error.message : 'Runtime observation failed (' + String((error && error.code) || 'error') + ')';
  console.log(JSON.stringify({ status: 'uncertain', reason: reason + '; keep the reuse fence. Observed owned directory: ' + tree + '.', tree, operationId, digest }));
  process.exit(0);
});
if (process.argv[3] === 'evidence') {
  console.log(JSON.stringify(observeEvidence(input.files)));
  process.exit(0);
}
const checkEvidence = () => {
  if (input.evidence && JSON.stringify(observeEvidence(input.evidence.files)) !== JSON.stringify(input.evidence))
    fail('Evidence identity changed; retain for inspection');
};
if (!/^[0-9a-f-]{36}$/.test(operationId) || !/^[0-9a-f]{40}$/.test(head)) fail('Invalid operation identity');
for (const key of ['workspace', 'repository', 'commonDirectory', 'gitDirectory', 'worktree']) {
  if (typeof o[key] !== 'string' || !path.isAbsolute(o[key]) || path.normalize(o[key]) !== o[key]) fail('Invalid owned path');
}
if (!(o.repository === o.workspace || inside(o.workspace, o.repository)) || !inside(o.workspace, o.commonDirectory) ||
    !inside(o.workspace, o.worktree) || o.worktree === o.repository ||
    o.worktree === o.commonDirectory || inside(o.commonDirectory, o.worktree) ||
    !inside(o.commonDirectory + '/worktrees', o.gitDirectory)) fail('Unsafe worktree ownership');
const mode = process.argv[3];
const emit = (result) => console.log(JSON.stringify(result));
const treeState = () => {
  if (!exists(o.worktree)) return 'missing';
  const stat = fs.lstatSync(o.worktree, { bigint: true });
  return stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(o.worktree) === o.worktree &&
    `${stat.dev}:${stat.ino}` === o.directoryIdentity ? 'present' : 'replaced';
};
const uncertain = (reason) => {
  const tree = treeState();
  return { status: 'uncertain', reason: reason + ' Observed owned directory: ' + tree + '.', tree, operationId, digest };
};
// The recorded repository may now be reachable only through a compatibility
// symlink (for example a renamed checkout). Destructive modes refuse it. Reconcile
// may only seal an operation that provably never started, and then retains.
let aliased = null;
try { physical(o.workspace); physical(o.repository); physical(o.commonDirectory); }
catch (error) {
  if (mode !== 'reconcile') throw error;
  physical(o.workspace);
  aliased = { repository: fs.realpathSync(o.repository), commonDirectory: fs.realpathSync(o.commonDirectory) };
  if (!inside(o.workspace, aliased.repository) || !inside(o.workspace, aliased.commonDirectory)) {
    emit(uncertain('The recorded repository path ' + o.repository + ' now resolves outside the workspace; ownership is unproven. Keep the reuse fence.'));
    process.exit(0);
  }
}
const repository = aliased ? aliased.repository : o.repository;
const commonDirectory = aliased ? aliased.commonDirectory : o.commonDirectory;
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
env.GIT_CONFIG_NOSYSTEM = '1'; env.GIT_CONFIG_GLOBAL = '/dev/null';
const runGit = (dir, args, stdin, extraEnv) => {
  const result = Bun.spawnSync(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], { env: extraEnv ? { ...env, ...extraEnv } : env, stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin), stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) fail('Git safety check or removal failed; retain for inspection');
  return result.stdout.toString();
};
const git = (dir, ...args) => runGit(dir, args);
if (git(repository, 'rev-parse', '--show-toplevel').trim() !== repository ||
    git(repository, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim() !== commonDirectory)
  fail('Repository identity changed');
// ficus-p5-bridge: durable deletion receipts preserve replay and fencing across upgrades
const records = path.join(commonDirectory, 'tau-worktree-cleanup');
try { fs.mkdirSync(records, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
physical(records);
const active = path.join(records, operationId);
const receipt = path.join(active, 'receipt.json');
const readReceipt = (file) => {
  physical(active); physical(file);
  const result = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (result.digest !== digest || result.operationId !== operationId ||
      !['succeeded', 'retained', 'failed'].includes(result.status)) fail('Cleanup receipt identity mismatch');
  return result;
};
const syncDirectory = (directory) => {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
};
// Publish only complete, fsynced records. link is exclusive: concurrent recovery
// cannot overwrite the first immutable settlement or expose a partial JSON file.
const publish = (file, result) => {
  const temporary = path.join(active, crypto.randomUUID() + '.tmp');
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(result)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.linkSync(temporary, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  finally { fs.unlinkSync(temporary); }
  syncDirectory(active);
  return readReceipt(file);
};
// Linux process table observation, used only by reconcile. A runner always runs
// as this user in this squad runtime, so other users' processes cannot hold an
// operation, and the scope of every "live user" check is this user's processes
// (other users cannot write the leftovers, which this user owns, but may read
// them; containers are checked separately through Docker). Command lines are
// readable for every process, so an unreadable one fails closed. A same-user
// process whose open files cannot be read refuses too, with two exceptions the
// process cannot pick by itself: zombies (they hold no files), and the user's
// systemd manager and its (sd-pam) helper, identified by systemd placing them in
// user@<uid>.service/init.scope with the manager parented to pid 1, not by name.
// Only reconcile's take-over and rename or delete paths need this table, so only
// those refuse off Linux.
const gone = (error) => error && (error.code === 'ENOENT' || error.code === 'ESRCH');
const otherProcesses = () => {
  if (process.platform !== 'linux') fail('The process table is unavailable, so a live runner cannot be ruled out');
  const own = new Set();
  for (let pid = process.pid; pid > 0 && !own.has(pid);) {
    own.add(pid);
    const match = /^PPid:\s*(\d+)$/m.exec(fs.readFileSync('/proc/' + pid + '/status', 'utf8'));
    pid = match ? Number(match[1]) : 0;
  }
  const uid = process.getuid();
  return fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name) && !own.has(Number(name))).flatMap((pid) => {
    try { return fs.statSync('/proc/' + pid).uid === uid ? ['/proc/' + pid] : []; }
    catch (error) { if (gone(error)) return []; throw error; }
  });
};
// A path counts only when it ends on a component boundary, so /w/73 is not named
// by /w/738. Any character may precede it (-C/w/73, file:///w/73, or a longer
// path ending in /w/73), which errs toward refusing.
const pathChar = /[A-Za-z0-9._\/-]/;
const mentions = (line, needle) => {
  for (let at = line.indexOf(needle); at >= 0; at = line.indexOf(needle, at + 1)) {
    const after = line[at + needle.length] || '';
    if (after === '' || after === '/' || !pathChar.test(after)) return true;
  }
  return false;
};
const commandLineHas = (needles) => otherProcesses().some((proc) => {
  try { const line = fs.readFileSync(proc + '/cmdline', 'utf8'); return needles.some((needle) => mentions(line, needle)); }
  catch (error) { if (gone(error)) return false; fail('A process that may hold this operation could not be inspected'); }
});
const operationIsLive = () => commandLineHas([operationId]);
const userManagerScope = '/user.slice/user-' + process.getuid() + '.slice/user@' + process.getuid() + '.service/init.scope';
const cgroupOf = (proc) => {
  const unified = fs.readFileSync(proc + '/cgroup', 'utf8').split('\n').find((line) => line.startsWith('0::'));
  return unified ? unified.slice(3) : null;
};
const parentOf = (proc) => {
  const match = /^PPid:\s*(\d+)$/m.exec(fs.readFileSync(proc + '/status', 'utf8'));
  return match ? Number(match[1]) : 0;
};
// systemd starts the user manager (parent pid 1) in this scope and forks its
// (sd-pam) helper there; user services and sessions land in other cgroups.
// Known limit, accepted deliberately: user@<uid>.service is delegated to the
// user, so one of its services can move itself into init.scope and, if it also
// makes itself non-dumpable, pass as the helper (its parent is the manager).
// Both steps are deliberate actions by the runtime user, who can already delete
// or change the leftovers directly; telling such a process from (sd-pam) would
// need its name or start time, which the user controls or which is fragile.
const isUserManager = (proc) => {
  if (cgroupOf(proc) !== userManagerScope) return false;
  const parent = parentOf(proc);
  return parent === 1 || (cgroupOf('/proc/' + parent) === userManagerScope && parentOf('/proc/' + parent) === 1);
};
const within = (roots) => (file) => roots.some((root) => file === root || file.startsWith(root + '/'));
const treeUser = (roots) => {
  const inTree = within(roots);
  const uses = (proc) => {
    const links = ['cwd', 'root', 'exe'].map((name) => proc + '/' + name);
    for (const fd of fs.readdirSync(proc + '/fd')) links.push(proc + '/fd/' + fd);
    for (const link of links) {
      try { if (inTree(fs.readlinkSync(link).replace(/ \(deleted\)$/, ''))) return true; }
      catch (error) { if (!gone(error)) throw error; }
    }
    return fs.readFileSync(proc + '/maps', 'utf8').split('\n').some((line) => {
      const start = line.indexOf('/');
      return start >= 0 && inTree(line.slice(start).replace(/ \(deleted\)$/, ''));
    });
  };
  return otherProcesses().some((proc) => {
    // A process is briefly unreadable while it execs; ask again before refusing.
    for (let attempt = 0; ; attempt++) {
      try { return uses(proc); }
      catch (error) {
        if (gone(error)) return false;
        if (error.code === 'EACCES') {
          try {
            // A zombie has exited and holds no files or directories. dash leaves
            // one behind for this script's own here-document writer.
            if (/^State:\s*Z/m.test(fs.readFileSync(proc + '/status', 'utf8'))) return false;
            if (isUserManager(proc)) return false;
          } catch (inner) { if (gone(inner)) return false; }
          if (attempt < 10) { Bun.sleepSync(100); continue; }
        }
        let name = 'unknown';
        let group = 'unknown cgroup';
        try { name = fs.readFileSync(proc + '/comm', 'utf8').trim(); } catch {}
        try { group = 'cgroup ' + (cgroupOf(proc) || 'unknown'); } catch {}
        fail('A process of the runtime user (' + name + ', pid ' + proc.slice(6) + ', ' + group + ') that may use the worktree could not be inspected');
      }
    }
  });
};
// A runner, or a Git child it started and that outlived it (whose command line
// carries the worktree path, not the operation id), may still act on the tree.
const liveHolder = () => {
  if (operationIsLive()) return 'a live process still holds the operation';
  if (commandLineHas([o.worktree, o.gitDirectory])) return 'a live process names the worktree in its command line';
  if (treeUser([o.worktree, o.gitDirectory])) return 'a live process is using the worktree';
  return null;
};
const mountsInside = (root) => {
  if (process.platform !== 'linux') fail('Mount identity is unavailable');
  return fs.readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').some((line) => {
    const fields = line.split(' ');
    if (fields.length < 10 || !fields.includes('-')) fail('Mount identity is unavailable');
    const mount = fields[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
    return mount === root || inside(root, mount);
  });
};
const shown = (list) => {
  const entries = list.split('\0').filter(Boolean);
  return entries.length ? entries.length + ' path(s), first ' + JSON.stringify(entries[0].slice(0, 200)) : '';
};
// Leftovers of a removal this operation's runner started (see removalBegan).
// Git deletes the private directory only after its work-tree deletion pass, so
// its absence then proves the pass ran and the leftovers are what it could not
// delete. They are regenerable only when, compared to the delivered head on a
// ref that survives removal, every leftover file is an unchanged tracked file or
// ignored output. Ignored files are treated exactly as a normal removal treats
// them: Git deletes them too, so ignored but valuable data is not protected.
// Rules from .gitignore files that removal already deleted are read from a
// private index built from that head; nothing in the repository is modified.
const quarantine = o.worktree + '.reclaim-' + operationId;
const preflightBlocker = () => {
  if (aliased) return 'the recorded repository path is now an alias';
  physical(o.worktree);
  if (exists(quarantine)) return 'a reclaim directory ' + quarantine + ' already exists';
  if (mountsInside(o.worktree)) return 'a mounted path is inside the leftover directory';
  if (Bun.spawnSync(['git', '-C', o.repository, 'cat-file', '-e', head + '^{commit}'], { env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).exitCode !== 0)
    return 'the delivered head is no longer in the repository';
  const surviving = git(o.repository, 'for-each-ref', '--format=%(objectname)', 'refs/heads/', 'refs/tags/', 'refs/remotes/', 'refs/ficus-archive/').trim().split('\n').filter(Boolean);
  if (runGit(o.repository, ['rev-list', '--stdin'], [head, ...surviving.map((oid) => '^' + oid)].join('\n') + '\n').trim())
    return 'the delivered head is not on any surviving branch, tag, remote or archive ref';
  if (treeUser([o.worktree])) return 'a live process of the runtime user is using the leftover directory';
  // Every Docker question must be answered; an unknown answer refuses.
  const docker = Bun.which('docker');
  if (!docker) return 'Docker is not available, so containers using the leftover directory could not be checked';
  const project = 'ficus-test-' + crypto.createHash('sha256').update(o.worktree).digest('hex').slice(0, 8);
  const dockerEnv = { ...process.env };
  for (const key of Object.keys(dockerEnv)) if (key.startsWith('COMPOSE_')) delete dockerEnv[key];
  const run = (args) => Bun.spawnSync([docker, ...args], { env: dockerEnv, cwd: '/', stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 30000 });
  const listed = run(['ps', '-a', '--filter', 'label=com.docker.compose.project=' + project, '--format', '{{.ID}}']);
  if (listed.exitCode !== 0) return 'its test database (Compose project ' + project + ') could not be checked';
  if (listed.stdout.toString().trim()) return 'its test database (Compose project ' + project + ') still has containers';
  const running = run(['ps', '-q']);
  if (running.exitCode !== 0) return 'running containers could not be listed';
  const ids = running.stdout.toString().split('\n').filter(Boolean);
  if (ids.length) {
    const mounts = run(['inspect', '--format', '{{range .Mounts}}{{.Source}}{{"\\n"}}{{end}}', ...ids]);
    if (mounts.exitCode !== 0) return 'running containers could not be checked for mounts of the leftover directory';
    const inTree = within([o.worktree, quarantine]);
    if (mounts.stdout.toString().split('\n').some((source) => inTree(source) || (source && inside(source, o.worktree))))
      return 'a running container mounts the leftover directory';
  }
  return null;
};
// Runs on the quarantined directory, so nothing can reach it by its old path
// between this proof and the delete.
const contentBlocker = (dir, archive) => {
  physical(dir);
  const identity = fs.lstatSync(dir, { bigint: true });
  if (!identity.isDirectory() || `${identity.dev}:${identity.ino}` !== o.directoryIdentity) return 'the leftover directory identity changed';
  if (mountsInside(dir)) return 'a mounted path is inside the leftover directory';
  const index = path.join(archive, 'residual-' + crypto.randomUUID() + '.index');
  const tree = (args, stdin) => runGit(dir, ['--git-dir=' + o.commonDirectory, '--work-tree=' + dir, ...args], stdin, { GIT_INDEX_FILE: index });
  try {
    tree(['read-tree', head]);
    const deleted = tree(['ls-files', '-z', '--deleted']);
    if (deleted) tree(['update-index', '-z', '--skip-worktree', '--stdin'], deleted);
    const submodules = tree(['ls-files', '-z', '-t', '--stage']).split('\0').filter((entry) => entry.startsWith('H 160000 '));
    if (submodules.length) return 'a submodule checkout remains';
    tree(['update-index', '-q', '--refresh']);
    const modified = shown(tree(['ls-files', '-z', '--modified']));
    if (modified) return 'tracked files differ from the delivered head (' + modified + ')';
    const untracked = shown(tree(['ls-files', '-z', '--others', '--exclude-standard']));
    if (untracked) return 'untracked files that are not ignored remain (' + untracked + ')';
  } finally {
    try { fs.unlinkSync(index); } catch (error) { if (!gone(error)) throw error; }
  }
  if (treeUser([dir, o.worktree])) return 'a live process of the runtime user is using the leftover directory';
  return null;
};
const removalBegan = (terminal) => exists(path.join(active, 'removal-started')) ||
  // Runners before the removal-started record wrote a failed receipt only after
  // removal began; reconcile's own tombstones are marked reconciled.
  (terminal.status === 'failed' && terminal.reconciled !== true);
const replay = () => {
  if (mode !== 'reconcile') return readReceipt(receipt);
  physical(active);
  if (!exists(receipt)) {
    // The runner creates this marker before anything destructive and is its only
    // writer. A delayed duplicate request finds the marker and only replays, so a
    // missing receipt is unresolved only while a process still holds the
    // operation. Once none does, seal the interruption with the same immutable
    // failed tombstone as an undispatched claim and settle from runtime state.
    if (fs.statSync(active).uid !== process.getuid()) fail('The operation marker has another owner');
    const holder = liveHolder();
    if (holder) return uncertain('No terminal receipt; ' + holder + '. Keep the reuse fence.');
    publish(receipt, { status: 'failed', reason: 'Interrupted operation sealed: its runner ended without a terminal receipt and no live process holds it', operationId, digest, reconciled: true });
  }
  const terminal = readReceipt(receipt);
  if (terminal.status !== 'failed') return terminal;
  // A terminal failed receipt proves the original runner ended its destructive
  // phase; all late requests replay it. Keep it immutable and write separate proof.
  const settlement = path.join(active, 'reconciliation.json');
  const terminalReceiptHash = crypto.createHash('sha256').update(fs.readFileSync(receipt)).digest('hex');
  if (exists(settlement)) {
    const result = readReceipt(settlement);
    if (result.terminalReceiptHash !== terminalReceiptHash) fail('Terminal receipt changed');
    return result;
  }
  // Nothing else serializes reconciles of one operation. Every runner carries the
  // operation id in its argv, so a concurrent one (or a delayed original request)
  // is visible: never restore, rename or delete under it, or one runner could
  // undo the other's proof while it deletes. Outcomes that leave the tree alone
  // (retain, record proven absence) need no process table, so they also settle
  // off Linux.
  const concurrent = 'Another runner for this operation is still running. Keep the reuse fence.';
  // A reconcile interrupted between quarantine and delete restores the directory
  // and proves everything again; a partly deleted quarantine is still a subset.
  if (exists(quarantine)) {
    if (operationIsLive()) return uncertain(concurrent);
    const moved = fs.lstatSync(quarantine, { bigint: true });
    if (exists(o.worktree) || !moved.isDirectory() || `${moved.dev}:${moved.ino}` !== o.directoryIdentity)
      return uncertain('A reclaim directory ' + quarantine + ' exists but cannot be restored automatically (the original path is occupied or the identity differs). Keep the reuse fence. After checking both, an operator can move aside whichever is not the original leftovers and reconcile again.');
    fs.renameSync(quarantine, o.worktree);
    syncDirectory(path.dirname(o.worktree));
  }
  const state = treeState();
  const registrations = git(repository, 'worktree', 'list', '--porcelain', '-z').split('\0\0');
  const registered = registrations.some((record) => record.split('\0')[0] === `worktree ${o.worktree}`);
  let result;
  if (aliased) {
    if (!terminal.aliased)
      return uncertain('The recorded repository path ' + o.repository + ' now resolves to ' + repository + ' and this operation was sealed before that; ownership is unproven. Keep the reuse fence.');
    result = { status: 'retained', reason: 'Undispatched operation sealed without removal: the recorded repository path ' + o.repository + ' now resolves to ' + repository + ', so ownership is unproven; automatic removal stopped and the worktree was left untouched' };
  } else if (state === 'missing' && !exists(o.gitDirectory) && !registered) {
    // A concurrent reconcile may have renamed the leftovers to the reclaim name
    // after the restore check above; its late proof can still fail and rename
    // them back, so neither a live runner nor a reclaim directory is absence.
    // Off Linux no reconcile renames anything (mount identity is unavailable),
    // so there is no runner to wait for and absence still settles.
    const otherRunner = process.platform !== 'linux' ? false : operationIsLive();
    if (otherRunner) return uncertain(concurrent);
    if (exists(quarantine))
      return uncertain('The owned directory is missing but a reclaim directory ' + quarantine + ' remains, so its leftovers are not absent; the next reconcile restores it and proves everything again. Keep the reuse fence.');
    if (treeState() !== 'missing') return uncertain('The leftover directory changed during reconciliation. Keep the reuse fence.');
    result = { status: 'succeeded', reason: 'Terminal failed operation reconciled: owned directory and private Git directory are absent; no registration remains' };
  } else if (state === 'present' && !exists(o.gitDirectory) && !registered && !removalBegan(terminal)) {
    // Something other than this operation removed the private Git directory (for
    // example a manual prune). Nothing proves which files are leftovers.
    result = { status: 'retained', reason: 'No record proves this operation\'s removal began; the private Git directory and registration were already gone, so the directory was retained untouched for an operator to inspect; automatic removal stopped' };
  } else if (state === 'present' && !exists(o.gitDirectory) && !registered) {
    const partial = 'Removal stopped part-way and the leftover files are not provably regenerable: ';
    if (operationIsLive()) return uncertain(concurrent);
    const blocker = preflightBlocker();
    if (blocker) return uncertain(partial + blocker + '. Keep the reuse fence.');
    if (treeState() !== 'present') return uncertain('The leftover directory changed during reconciliation. Keep the reuse fence.');
    fs.renameSync(o.worktree, quarantine);
    syncDirectory(path.dirname(o.worktree));
    let late;
    try { late = contentBlocker(quarantine, active); }
    catch (error) { late = error && error.operatorReason ? error.message : 'the leftover directory could not be inspected'; }
    if (late) {
      if (!exists(o.worktree)) { fs.renameSync(quarantine, o.worktree); syncDirectory(path.dirname(o.worktree)); }
      return uncertain(partial + late + '. Keep the reuse fence.');
    }
    try { fs.rmSync(quarantine, { recursive: true }); }
    catch (error) { return uncertain('Leftover removal did not finish (' + String(error.code || 'error') + '); the next reconcile restores the directory and proves safety again before retrying. Keep the reuse fence.'); }
    if (exists(quarantine)) return uncertain('Leftover removal did not finish; the next reconcile restores the directory and proves safety again before retrying. Keep the reuse fence.');
    result = { status: 'succeeded', reason: 'Terminal failed operation reconciled: removal had stopped part-way; the leftover files were unchanged tracked files or ignored output and were removed; branch retained' };
  } else if (state === 'present' && exists(o.gitDirectory) && registered && !exists(path.join(o.worktree, '.git'))) {
    return uncertain('Removal stopped part-way before Git removed its private worktree directory; keep the reuse fence. After checking the leftovers, an operator can run git worktree prune in ' + o.repository + ' and reconcile again.');
  } else if (state === 'present' && exists(o.gitDirectory) && registered) {
    physical(o.gitDirectory);
    if (!fs.lstatSync(path.join(o.worktree, '.git')).isFile() ||
        git(o.worktree, 'rev-parse', '--show-toplevel').trim() !== o.worktree ||
        git(o.worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim() !== o.commonDirectory ||
        git(o.worktree, 'rev-parse', '--path-format=absolute', '--git-dir').trim() !== o.gitDirectory)
      return uncertain('Terminal failure left an unproven registration; keep the reuse fence.');
    result = { status: 'retained', reason: 'Terminal failed operation reconciled: original registered directory retained; automatic removal stopped' };
  } else return uncertain('Terminal failure left residual or replaced resources (owned directory ' + state + ', private Git directory ' + (exists(o.gitDirectory) ? 'present' : 'absent') + ', registration ' + (registered ? 'present' : 'absent') + '); keep the reuse fence.');
  return publish(settlement, { ...result, operationId, digest, terminalReceiptHash, reconciled: true });
};
// Reconcile reports a failed observation as one specific, operator-facing
// reason instead of an opaque runtime error. Nothing is released by it.
const settle = () => {
  if (mode !== 'reconcile') return replay();
  try { return replay(); }
  catch (error) {
    return uncertain((error && error.operatorReason ? error.message : 'Runtime observation failed (' + String((error && error.code) || 'error') + ')') + '; keep the reuse fence.');
  }
};
// Our own earlier seal (settled, or interrupted before its settlement) resumes;
// any other marker behind an alias stays uncertain.
if (aliased && exists(active) && (exists(path.join(active, 'reconciliation.json')) ||
    (exists(receipt) && readReceipt(receipt).aliased === true))) { emit(settle()); process.exit(0); }
if (aliased && exists(active)) {
  emit(uncertain('The recorded repository path ' + o.repository + ' now resolves to ' + repository + ' and this operation has a marker there; ownership is unproven. Keep the reuse fence.'));
  process.exit(0);
}
if (aliased) {
  const holder = liveHolder();
  if (holder) {
    emit(uncertain('The recorded repository path ' + o.repository + ' now resolves to ' + repository + ' and ' + holder + '. Keep the reuse fence.'));
    process.exit(0);
  }
}
if (exists(active)) { emit(settle()); process.exit(0); }
if (mode === 'probe') fail('No terminal cleanup receipt; keep the reuse fence');
try { fs.mkdirSync(active, { mode: 0o700 }); }
catch (e) { if (e.code !== 'EEXIST') throw e; emit(settle()); process.exit(0); }
// Persist the exclusive claim before any destructive action. A duplicate may
// read a terminal receipt, but never takes over an interrupted active record.
for (const directory of [commonDirectory, records, active]) syncDirectory(directory);
if (mode === 'reconcile') {
  // Winning the SAME exclusive marker proves dispatch never started. Sealing it
  // cancels the stale claim and prevents delayed original requests from deleting.
  // Use the legacy failed status for the cancellation tombstone. An older
  // dispatcher must keep its fence, never treat this as a retryable preflight
  // retention and clear the operation. Reconcile publishes separate settlement.
  publish(receipt, { status: 'failed', reason: 'Undispatched operation sealed without removal; automatic removal stopped', operationId, digest, reconciled: true, ...(aliased ? { aliased: true } : {}) });
  emit(settle());
  process.exit(0);
}
let removalStarted = false;
let outcome;
try {
  checkEvidence();
  physical(o.worktree); physical(o.gitDirectory);
  const identity = fs.lstatSync(o.worktree, { bigint: true });
  if (!identity.isDirectory() || `${identity.dev}:${identity.ino}` !== o.directoryIdentity) fail('Worktree directory identity changed');
  if (!fs.lstatSync(path.join(o.worktree, '.git')).isFile()) fail('Expected a linked worktree, not a primary checkout');
  if (git(o.worktree, 'rev-parse', '--show-toplevel').trim() !== o.worktree ||
      git(o.worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim() !== o.commonDirectory ||
      git(o.worktree, 'rev-parse', '--path-format=absolute', '--git-dir').trim() !== o.gitDirectory)
    fail('Worktree registration changed');
  const registrations = git(o.repository, 'worktree', 'list', '--porcelain', '-z').split('\0\0');
  const registration = registrations.find((record) => record.split('\0')[0] === `worktree ${o.worktree}`);
  if (!registration || registration.split('\0').some((field) => field === 'locked' || field.startsWith('locked ') || field.startsWith('prunable')))
    fail('Worktree is locked or registration is incomplete');
  for (const directory of [o.commonDirectory, o.gitDirectory]) {
    if (fs.readdirSync(directory).some((name) => name.endsWith('.lock') || name === 'locked')) fail('Git lock present');
  }
  if (exists(path.join(o.commonDirectory, 'refs/heads', o.branch + '.lock'))) fail('Branch lock present');
  if (git(o.worktree, 'symbolic-ref', '--short', 'HEAD').trim() !== o.branch || git(o.worktree, 'rev-parse', 'HEAD').trim() !== head)
    fail('Delivered head or branch changed');
  // Only uncommitted and unpushed changes block cleanup. Files Git ignores
  // (dependencies, build output, caches) are regenerable and removed with the
  // worktree. Hidden index flags would make modified tracked files invisible
  // to status, so they still fail closed.
  if (git(o.worktree, 'ls-files', '-v', '-z').split('\0').some((entry) => /^[a-zS]/.test(entry)))
    fail('Uncommitted changes may be hidden by assume-unchanged or skip-worktree index flags');
  if (git(o.worktree, 'status', '--porcelain=v1', '--untracked-files=all', '--ignored=no').length)
    fail('Uncommitted changes: modified, staged or untracked (not ignored) files');
  if (git(o.worktree, 'ls-files', '--stage', '-z').split('\0').some((entry) => entry.startsWith('160000 ')))
    fail('Submodule worktrees require manual retention');
  // Removing a linked worktree also destroys its private refs, reflogs and
  // in-progress state (merge, rebase, cherry-pick, bisect...), which are
  // uncommitted work. Leftover scratch files from finished operations are not:
  // COMMIT_EDITMSG (message draft), FETCH_HEAD (fetched objects stay in the
  // shared object store and on the remote), AUTO_MERGE (a tree, never a commit)
  // and REBASE_HEAD (its commit is checked for reachability below).
  const ordinaryState = new Set(['HEAD', 'index', 'commondir', 'gitdir', 'logs', 'ORIG_HEAD', 'COMMIT_EDITMSG', 'FETCH_HEAD', 'AUTO_MERGE', 'REBASE_HEAD', 'refs']);
  if (fs.readdirSync(o.gitDirectory).some((name) => !ordinaryState.has(name)))
    fail('Uncommitted in-progress Git operation or worktree-local state must be retained');
  // Git 2.52's files_ref_store_create_on_disk creates this compatibility
  // directory even for linked worktrees. Only an actually empty directory is
  // disposable; private refs, nested directories and unknown evidence retain it.
  const privateRefs = path.join(o.gitDirectory, 'refs');
  if (exists(privateRefs)) {
    physical(privateRefs);
    if (!fs.lstatSync(privateRefs).isDirectory() || fs.readdirSync(privateRefs).length)
      fail('Worktree-local refs or evidence must be retained');
  }
  const roots = new Set();
  for (const name of ['ORIG_HEAD', 'REBASE_HEAD']) {
    const pseudoRef = path.join(o.gitDirectory, name);
    if (!exists(pseudoRef)) continue;
    physical(pseudoRef);
    const oid = fs.readFileSync(pseudoRef, 'utf8').trim();
    if (!/^[0-9a-f]{40}$/.test(oid)) fail('Unrecognized ' + name + '; retain for inspection');
    if (!/^0+$/.test(oid)) roots.add(oid);
  }
  const logs = path.join(o.gitDirectory, 'logs');
  if (exists(logs)) {
    physical(logs);
    if (fs.readdirSync(logs).some((name) => name !== 'HEAD')) fail('Worktree-local reflogs must be retained');
    const headLog = path.join(logs, 'HEAD');
    if (exists(headLog)) {
      physical(headLog);
      for (const line of fs.readFileSync(headLog, 'utf8').split('\n').filter(Boolean)) {
        const match = /^([0-9a-f]{40}) ([0-9a-f]{40}) /.exec(line);
        if (!match) fail('Unrecognized worktree reflog; retain for inspection');
        for (const oid of [match[1], match[2]]) if (!/^0+$/.test(oid)) roots.add(oid);
      }
    }
  }
  // These shared refs survive worktree removal. Do not rely on this or
  // another worktree's private HEAD/reflog as permanent recovery storage.
  const unreachable = (namespaces) => {
    const surviving = git(o.repository, 'for-each-ref', '--format=%(objectname)', ...namespaces).trim().split('\n').filter(Boolean);
    const revisions = [...roots, ...surviving.map((oid) => '^' + oid)].join('\n') + '\n';
    return new Set(roots.size ? runGit(o.repository, ['rev-list', '--stdin'], revisions).trim().split('\n').filter(Boolean) : []);
  };
  const published = ['refs/heads/', 'refs/tags/', 'refs/remotes/'];
  // Rebased, force-pushed or abandoned history lives only in this worktree's
  // HEAD reflog and pseudo-refs, which removal destroys. Preserve it under a
  // shared, content-addressed archive ref (refs/ficus-archive/<scope>/<oid>)
  // outside refs/heads, then require the reachability check to pass with the
  // archive included. Names equal their values, so retries never duplicate or
  // clobber a ref; any write or verification failure keeps the worktree.
  // Name the scope after the worktree directory (the work stream id for
  // platform worktrees) when Git accepts it as a refname component; otherwise
  // use a stable hash so an odd directory name can never block archiving.
  const scopeName = path.basename(o.worktree);
  const validScope = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(scopeName) && Bun.spawnSync(
    ['git', 'check-ref-format', 'refs/ficus-archive/' + scopeName + '/' + '0'.repeat(40)],
    { env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
  const scope = validScope ? scopeName : crypto.createHash('sha256').update(o.worktree).digest('hex').slice(0, 16);
  const archivePrefix = 'refs/ficus-archive/' + scope + '/';
  // Every unreachable commit descends from some root, so unreachable roots cover it.
  const unpublished = unreachable(published);
  const lost = [...roots].filter((oid) => unpublished.has(oid));
  const archivedRefs = [];
  if (lost.length) {
    // Archive only the independent tips; their ancestors stay reachable.
    const tips = git(o.repository, 'merge-base', '--independent', ...lost).trim().split('\n').filter(Boolean).sort();
    const existing = new Map(git(o.repository, 'for-each-ref', '--format=%(refname) %(objectname)', archivePrefix)
      .trim().split('\n').filter(Boolean).map((line) => line.split(' ')));
    const creates = [];
    for (const oid of tips) {
      if (!/^[0-9a-f]{40}$/.test(oid)) fail('Unrecognized archive commit; retain for inspection');
      const ref = archivePrefix + oid;
      if (!existing.has(ref)) creates.push('create ' + ref + ' ' + oid);
      else if (existing.get(ref) !== oid) fail('Archive ref ' + ref + ' does not match its commit; retain for inspection');
      archivedRefs.push(ref);
    }
    try {
      if (creates.length) runGit(o.repository, ['update-ref', '--stdin'], ['start', ...creates, 'prepare', 'commit'].join('\n') + '\n');
      for (const ref of archivedRefs)
        if (git(o.repository, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim() !== ref.slice(archivePrefix.length))
          fail('mismatch');
    } catch { fail('Unpushed commits: could not archive worktree history under ' + archivePrefix + '; retain for inspection'); }
  }
  if (unreachable([...published, 'refs/ficus-archive/']).size)
    fail('Unpushed commits: worktree history has commits no surviving branch, tag, remote or archive ref contains');
  // The worktree's project-scoped test database (packages/shared/src/testDbPort.ts)
  // would be orphaned by removal. Only containers labelled with this exact
  // Compose project AND this worktree's repo root are ever touched.
  const docker = Bun.which('docker');
  if (docker) {
    const project = 'ficus-test-' + crypto.createHash('sha256').update(o.worktree).digest('hex').slice(0, 8);
    const recorded = exists(path.join(o.worktree, '.test-db-port'));
    // Name the project explicitly; never let Compose discover a file or project.
    const dockerEnv = { ...process.env };
    for (const key of Object.keys(dockerEnv)) if (key.startsWith('COMPOSE_')) delete dockerEnv[key];
    const listTestDb = () => {
      const listed = Bun.spawnSync([docker, 'ps', '-a', '--filter', 'label=com.docker.compose.project=' + project, '--format', '{{.Label "dev.ficus.test-db.repo-root"}}'], { env: dockerEnv, cwd: '/', stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 30000 });
      return listed.exitCode === 0 ? listed.stdout.toString().split('\n').filter((line) => line !== '') : null;
    };
    const running = listTestDb();
    if (!running && recorded)
      fail('Could not verify whether this worktree\'s test database (Compose project ' + project + ') is running; cleanup will retry');
    if (running && running.length) {
      if (running.some((root) => root !== o.worktree))
        fail('Compose project ' + project + ' is not labelled with this worktree; its containers were left untouched');
      const down = Bun.spawnSync([docker, 'compose', '-p', project, 'down', '--volumes'], { env: dockerEnv, cwd: '/', stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 120000 });
      const remaining = listTestDb();
      if (down.exitCode !== 0 || !remaining || remaining.length)
        fail('Could not stop this worktree\'s test database (Compose project ' + project + '); cleanup will retry');
    }
  }
  // All managed users remain fenced. Recheck the directory identity immediately
  // before the only destructive command. No force, prune, or branch deletion.
  physical(o.worktree);
  const finalIdentity = fs.lstatSync(o.worktree, { bigint: true });
  if (`${finalIdentity.dev}:${finalIdentity.ino}` !== o.directoryIdentity) fail('Worktree directory identity changed');
  checkEvidence();
  // Durable proof for reconcile that this operation's own removal began.
  const started = fs.openSync(path.join(active, 'removal-started'), 'wx', 0o600);
  try { fs.fsyncSync(started); } finally { fs.closeSync(started); }
  syncDirectory(active);
  removalStarted = true;
  git(o.repository, 'worktree', 'remove', '--', o.worktree);
  if (exists(o.worktree) || exists(o.gitDirectory)) fail('Removal left an owned residual; inspect before reuse');
  outcome = archivedRefs.length
    ? { status: 'succeeded', reason: 'Owned worktree removed; branch retained; ' + archivedRefs.length + ' rewritten or unpublished history tip(s) archived under ' + archivePrefix, archivedRefs }
    : { status: 'succeeded', reason: 'Owned worktree removed; branch retained' };
} catch (error) {
  outcome = { status: removalStarted ? 'failed' : 'retained', reason: String(error.message).slice(0, 500) };
}
const result = { ...outcome, operationId, digest };
emit(publish(receipt, result));
BUN_SCRIPT
