
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import WebSocket from 'ws';
import {
  DeviceLinkClient,
  DL_SUBSCRIBE_CHANNEL,
  GIT_REVIEW_REMOTE_OP_CHANNEL,
  PROTOCOL_VERSION,
} from '@cindy/device-link';
import { createHostDeviceLink } from './device-link.ts';
import {
  createHostNodeGitWatchSubscribe,
  registerHostDeviceLinkGitOps,
} from './device-link-git-ops.ts';
import { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.ts';
import { runDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.ts';
import {
  createHostLegacyWorktreeRuntimeGuard,
  createHostWorktreeLifecycle,
} from './agent/worktree-lifecycle.ts';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import {
  newRecycleRecord,
  readRecycleRecord,
  writeRecycleRecord,
} from '../../desktop/src/main/worktree/recycleJournal.ts';
import { releaseFailure } from './agent/profile-hold.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createEventHub } from './events.mjs';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession } from '../../desktop/src/main/appSessionState.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { botProfiles, botSessionLinks, messages, sessions } from '../../desktop/src/main/localDb/schema.ts';

const waitFor = async (condition, label = 'condition') => {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

function runGit(cwd, args, gitGlobalConfig) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: gitGlobalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Host Test',
      GIT_AUTHOR_EMAIL: 'host@example.invalid',
      GIT_COMMITTER_NAME: 'Host Test',
      GIT_COMMITTER_EMAIL: 'host@example.invalid',
    },
  });
}

function createTempGitFixture(rootDir) {
  const gitGlobalConfig = path.join(rootDir, 'git-global-config');
  fs.writeFileSync(gitGlobalConfig, '');
  const repoDir = path.join(rootDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ['init', '-b', 'main'], gitGlobalConfig);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'line 1\n');
  runGit(repoDir, ['add', 'hello.txt'], gitGlobalConfig);
  runGit(repoDir, ['commit', '-m', 'initial commit'], gitGlobalConfig);
  runGit(repoDir, ['branch', 'cindy/wt-restore', 'main'], gitGlobalConfig);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'line 1\nline 2\n');
  return {
    repoDir: fs.realpathSync(repoDir),
    nonGitDir: fs.realpathSync(fs.mkdtempSync(path.join(rootDir, 'plain-'))),
    restorableWorktreePath: path.join(fs.realpathSync(repoDir), '.cindy-worktrees', 'wt-restore'),
    gitGlobalConfig,
  };
}

function createInMemoryDb(rows) {
  const sqlite = new Database(':memory:');
  for (const table of [sessions, messages, botSessionLinks, botProfiles]) {
    const columns = Object.values(getTableColumns(table)).map(
      (column) => `"${column.name}" ${column.getSQLType()}`,
    );
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  const insertSession = sqlite.prepare(
    'INSERT INTO sessions(id,title,source,status,agent_kind,model,working_dir,worktree_path,remote_host_id,workspace_kind,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,1)',
  );
  for (const row of rows) {
    insertSession.run(
      row.id,
      row.title ?? row.id,
      'desktop',
      'active',
      'pi',
      'fixture-model',
      row.workingDir ?? null,
      row.worktreePath ?? null,
      row.remoteHostId ?? null,
      'project',
    );
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  db.readLocalWorktreeReferences = async () => {
    const all = await db.drizzle
      .select({
        id: sessions.id,
        status: sessions.status,
        source: sessions.source,
        workingDir: sessions.workingDir,
        worktreePath: sessions.worktreePath,
      })
      .from(sessions);
    return all.map((r) => ({ ...r, currentDatabase: true }));
  };
  return { sqlite, db };
}

test('Node Host wires git-review, git-context watch/push/cleanup, and remaining worktree channels with profileHold enforcement', async (t) => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-git-ops-')));
  const profileDir = path.join(tempRoot, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, revokedControllers: [] }),
  );
  const { repoDir, nonGitDir, restorableWorktreePath, gitGlobalConfig } = createTempGitFixture(tempRoot);

  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'host-git-ops-owner' });
  const legacyArchiveWorktreePath = path.join(repoDir, '.cindy-worktrees', 'wt-legacy-archive');
  const { sqlite, db } = createInMemoryDb([
    { id: 'sess-local', workingDir: repoDir },
    { id: 'sess-ssh', workingDir: '/srv/remote-repo', remoteHostId: 'ssh-host-1' },
    { id: 'sess-restore', workingDir: restorableWorktreePath, worktreePath: restorableWorktreePath },
    { id: 'sess-legacy-archive', workingDir: legacyArchiveWorktreePath, worktreePath: legacyArchiveWorktreePath },
  ]);
  setCurrentDbClient(db, 'host-git-ops-owner');

  const legacyRecord = await newRecycleRecord({
    sessionId: 'sess-legacy-archive',
    name: 'wt-legacy-archive',
    path: legacyArchiveWorktreePath,
    baseRepo: repoDir,
    branch: 'cindy/wt-legacy-archive',
    sourceBranch: 'main',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  legacyRecord.phase = 'removed';
  legacyRecord.snapshot = {
    head: 'a'.repeat(40),
    headRef: 'refs/heads/cindy/wt-legacy-archive',
    tree: 'b'.repeat(40),
    indexTree: 'c'.repeat(40),
    commit: 'd'.repeat(40),
    ref: 'refs/xdt/snapshots/sess-legacy-archive',
    indexHash: 'e'.repeat(64),
  };
  legacyRecord.archive = {
    version: 1,
    file: 'legacy-archive.enc',
    encryptedKey: 'ZmFrZS1lbmNyeXB0ZWQta2V5',
    iv: 'ZmFrZS1pdg==',
    tag: 'ZmFrZS10YWc=',
    sha256: 'f'.repeat(64),
    size: 128,
    files: {},
  };
  await writeRecycleRecord(legacyRecord);

  const activeWatchers = new Map();
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  const fakeWatchSubscribe = async (dir, _ignore, onEvents) => {
    subscribeCalls += 1;
    const key = path.resolve(dir);
    let closed = false;
    const entry = {
      dir: key,
      emit(filePath) {
        if (!closed) onEvents([{ path: filePath, type: 'update' }]);
      },
      isClosed: () => closed,
    };
    activeWatchers.set(key, entry);
    return {
      async unsubscribe() {
        if (closed) return;
        closed = true;
        unsubscribeCalls += 1;
        if (activeWatchers.get(key) === entry) activeWatchers.delete(key);
      },
    };
  };

  let held = null;
  const hub = createEventHub();
  const relay = await startClassicDeviceLinkRelay({
    devices: ['host', 'ctrl-a', 'ctrl-b'],
  });
  const clients = [];
  let host;

  t.after(async () => {
    clients.forEach((c) => c.stop());
    await host?.stop();
    await relay.close();
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const worktree = createHostWorktreeLifecycle(profileDir);
  host = createHostDeviceLink({
    profileDir,
    worktree,
    version: 'test',
    gitContextWatchSubscribe: fakeWatchSubscribe,
    gitContextUnwatchGraceMs: 0,
    profileHold: () => held,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }),
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    onProjectTaskStatus: () => {},
    preparePiSkillRuntime: async () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    send: async () => ({}),
    assertRemoteInputControlBoundary: async () => ({
      expectedClearBoundaryMs: null,
      expectedInputGeneration: 0,
    }),
    setExtraDirs: async () => [],
    isSessionClaimed: async () => false,
    subscribe: (listener) => hub.subscribe(listener),
    disableShareAvailability: async () => {},
    createWebSocket: (wsUrl, headers) => new WebSocket(wsUrl, { headers }),
  });

  const openController = async (deviceId) => {
    const pushes = [];
    const client = new DeviceLinkClient({
      getWsUrl: () => relay.url,
      getToken: async () => `synthetic-${deviceId}`,
      getHello: () => ({
        platform: 'darwin',
        deviceName: deviceId,
        appVersion: 'test',
        remoteControlEnabled: false,
      }),
      createWebSocket: (wsUrl, headers) => new WebSocket(wsUrl, { headers }),
    });
    client.onFrame((env) => {
      if (env.kind === 'push' && env.src === 'host') {
        pushes.push({ channel: env.payload.channel, payload: env.payload.payload });
      }
    });
    clients.push(client);
    client.start();
    await waitFor(() => client.getStatus() === 'online', `${deviceId} online`);
    const accept = await client.openLink('host', {
      controllerName: deviceId,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
    });
    assert.equal(accept.appVersion, 'test', JSON.stringify(accept));
    const sub = await client.invoke('host', {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{ topics: ['sessions'] }],
    });
    assert.equal(sub.ok, true, JSON.stringify(sub));
    return { client, pushes };
  };

  await waitFor(() => host.state().status === 'online', 'host online');
  const ctrlA = await openController('ctrl-a');
  const ctrlB = await openController('ctrl-b');

  const summaryRes = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'summary', payload: { sessionId: 'sess-local' } }],
  });
  assert.equal(summaryRes.ok, true, JSON.stringify(summaryRes));
  assert.equal(summaryRes.result.ok, true, JSON.stringify(summaryRes.result));
  assert.equal(summaryRes.result.result.dirty, true);
  assert.equal(summaryRes.result.result.unstagedFiles, 1);

  const dataRes = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'get', payload: { sessionId: 'sess-local' } }],
  });
  assert.equal(dataRes.ok, true, JSON.stringify(dataRes));
  assert.equal(dataRes.result.ok, true);
  assert.equal(dataRes.result.result.scope.branch, 'main');
  assert.equal(dataRes.result.result.diffs.unstaged[0].path, 'hello.txt');

  const writeOpRes = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'commit', payload: { sessionId: 'sess-local', message: 'nope' } }],
  });
  assert.equal(writeOpRes.ok, true);
  assert.deepEqual(writeOpRes.result, { ok: false, message: 'unknown op: commit' });

  const badPathRes = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'file-diff', payload: { sessionId: 'sess-local', source: 'unstaged', path: '../escape' } }],
  });
  assert.equal(badPathRes.ok, false);
  assert.match(badPathRes.error.message, /\[INVALID_PARAMS\]/);

  const sshReviewRes = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'summary', payload: { sessionId: 'sess-ssh' } }],
  });
  assert.equal(sshReviewRes.ok, true);
  assert.deepEqual(sshReviewRes.result, {
    ok: false,
    message: 'SSH workspace review is unavailable on the controlled device',
  });

  const ctxGet = await ctrlA.client.invoke('host', {
    channel: 'git-context:get',
    args: [repoDir],
  });
  assert.equal(ctxGet.ok, true, JSON.stringify(ctxGet));
  assert.deepEqual(ctxGet.result, {
    workdir: path.resolve(repoDir),
    head: { kind: 'branch', branch: 'main', shortSha: null },
  });

  const ctxNonGit = await ctrlA.client.invoke('host', {
    channel: 'git-context:get',
    args: [nonGitDir],
  });
  assert.equal(ctxNonGit.ok, true);
  assert.deepEqual(ctxNonGit.result, { workdir: path.resolve(nonGitDir), head: null });

  const ctxSession = await ctrlA.client.invoke('host', {
    channel: 'git-context:get-for-session',
    args: [{ sessionId: 'sess-local', workingDir: nonGitDir }],
  });
  assert.equal(ctxSession.ok, true, JSON.stringify(ctxSession));
  assert.deepEqual(ctxSession.result, {
    workdir: path.resolve(repoDir),
    head: { kind: 'branch', branch: 'main', shortSha: null },
    source: 'workingDir',
  });

  const ctxMissing = await ctrlA.client.invoke('host', {
    channel: 'git-context:get-for-session',
    args: [{ sessionId: 'does-not-exist' }],
  });
  assert.equal(ctxMissing.ok, true);
  assert.deepEqual(ctxMissing.result, { workdir: null, head: null, source: null });

  const ctxSsh = await ctrlA.client.invoke('host', {
    channel: 'git-context:get-for-session',
    args: [{ sessionId: 'sess-ssh' }],
  });
  assert.equal(ctxSsh.ok, true);
  assert.deepEqual(ctxSsh.result, { workdir: null, head: null, source: null });

  assert.equal(
    (await ctrlA.client.invoke('host', { channel: 'git-context:watch', args: [repoDir] })).ok,
    true,
  );
  assert.equal(
    (await ctrlB.client.invoke('host', { channel: 'git-context:watch', args: [repoDir] })).ok,
    true,
  );
  assert.equal(subscribeCalls, 1);

  const gitDir = path.join(repoDir, '.git');
  const headPath = path.join(gitDir, 'HEAD');
  runGit(repoDir, ['checkout', '-b', 'feature/host-git'], gitGlobalConfig);
  activeWatchers.get(path.resolve(gitDir)).emit(headPath);

  await waitFor(
    () =>
      ctrlA.pushes.some(
        (p) =>
          p.channel === 'git-context:changed' &&
          p.payload?.workdir === path.resolve(repoDir) &&
          p.payload?.head?.branch === 'feature/host-git',
      ),
    'git-context:changed push to ctrl-a',
  );

  assert.equal(
    (await ctrlB.client.invoke('host', { channel: 'git-context:unwatch', args: [repoDir] })).ok,
    true,
  );
  assert.equal(
    (await ctrlB.client.invoke('host', { channel: 'git-context:unwatch', args: [repoDir] })).ok,
    true,
  );
  assert.equal(unsubscribeCalls, 0);

  runGit(repoDir, ['checkout', 'main'], gitGlobalConfig);
  activeWatchers.get(path.resolve(gitDir)).emit(headPath);
  await waitFor(
    () =>
      ctrlA.pushes.some(
        (p) =>
          p.channel === 'git-context:changed' &&
          p.payload?.workdir === path.resolve(repoDir) &&
          p.payload?.head?.branch === 'main',
      ),
    'git-context:changed push back to main',
  );

  held = releaseFailure();

  const heldGitCtx = await ctrlA.client.invoke('host', {
    channel: 'git-context:get',
    args: [repoDir],
  });
  assert.equal(heldGitCtx.ok, true);
  assert.equal(heldGitCtx.result.head.branch, 'main');

  const heldGitCtxSession = await ctrlA.client.invoke('host', {
    channel: 'git-context:get-for-session',
    args: [{ sessionId: 'sess-local', workingDir: repoDir }],
  });
  assert.equal(heldGitCtxSession.ok, false);
  assert.match(heldGitCtxSession.error.message, /\[PRECONDITION_FAILED\]/);

  const heldReviewRefused = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'summary', payload: { sessionId: 'sess-local' } }],
  });
  assert.equal(heldReviewRefused.ok, false);
  assert.match(heldReviewRefused.error.message, /\[PRECONDITION_FAILED\]/);

  const syncStatusHeldRefused = await ctrlA.client.invoke('host', {
    channel: 'worktree:branch-sync-status',
    args: [{ baseRepo: repoDir, branch: 'main' }],
  });
  assert.equal(syncStatusHeldRefused.ok, false);
  assert.match(syncStatusHeldRefused.error.message, /\[PRECONDITION_FAILED\]/);

  const restoreStatusHeldRefused = await ctrlA.client.invoke('host', {
    channel: 'worktree:restore-status',
    args: ['sess-restore'],
  });
  assert.equal(restoreStatusHeldRefused.ok, false);
  assert.match(restoreStatusHeldRefused.error.message, /\[PRECONDITION_FAILED\]/);

  const syncHeldRefused = await ctrlA.client.invoke('host', {
    channel: 'worktree:sync-branch',
    args: [{ baseRepo: repoDir, branch: 'main' }],
  });
  assert.equal(syncHeldRefused.ok, false);
  assert.match(syncHeldRefused.error.message, /\[PRECONDITION_FAILED\]/);

  const restoreHeldRefused = await ctrlA.client.invoke('host', {
    channel: 'worktree:restore-for-session',
    args: ['sess-restore'],
  });
  assert.equal(restoreHeldRefused.ok, false);
  assert.match(restoreHeldRefused.error.message, /\[PRECONDITION_FAILED\]/);

  held = null;

  const restoreStatusEmpty = await ctrlA.client.invoke('host', {
    channel: 'worktree:restore-status',
    args: [''],
  });
  assert.deepEqual(restoreStatusEmpty, { ok: true, result: { state: 'no-worktree' } });

  const restoreStatusOk = await ctrlA.client.invoke('host', {
    channel: 'worktree:restore-status',
    args: ['sess-restore'],
  });
  assert.deepEqual(restoreStatusOk, {
    ok: true,
    result: { state: 'restorable', worktreePath: restorableWorktreePath, hasSnapshot: false },
  });

  const legacyStatus = await ctrlA.client.invoke('host', {
    channel: 'worktree:restore-status',
    args: ['sess-legacy-archive'],
  });
  assert.equal(legacyStatus.ok, false);
  assert.match(legacyStatus.error.message, /\[UNSUPPORTED_CAPABILITY\]/);

  const syncStatusOk = await ctrlA.client.invoke('host', {
    channel: 'worktree:branch-sync-status',
    args: [{ baseRepo: repoDir, branch: 'main' }],
  });
  assert.equal(syncStatusOk.ok, true, JSON.stringify(syncStatusOk));
  assert.equal(syncStatusOk.result.branch, 'main');
  assert.equal(syncStatusOk.result.blocked, 'no-remote');

  const badBranchStatus = await ctrlA.client.invoke('host', {
    channel: 'worktree:branch-sync-status',
    args: [{ baseRepo: repoDir, branch: '../bad' }],
  });
  assert.equal(badBranchStatus.ok, false);
  assert.match(badBranchStatus.error.message, /\[INVALID_PARAMS\]/);

  const legacyRestoreRefused = await ctrlA.client.invoke('host', {
    channel: 'worktree:restore-for-session',
    args: ['sess-legacy-archive'],
  });
  assert.equal(legacyRestoreRefused.ok, false);
  assert.match(legacyRestoreRefused.error.message, /\[UNSUPPORTED_CAPABILITY\]/);
  const persistedLegacyRecord = await readRecycleRecord(legacyArchiveWorktreePath, 'sess-legacy-archive');
  assert.equal(persistedLegacyRecord?.phase, 'removed');
  assert.equal(persistedLegacyRecord?.archive?.file, 'legacy-archive.enc');

  const syncNoRemote = await ctrlA.client.invoke('host', {
    channel: 'worktree:sync-branch',
    args: [{ baseRepo: repoDir, branch: 'main' }],
  });
  assert.equal(syncNoRemote.ok, true, JSON.stringify(syncNoRemote));
  assert.equal(syncNoRemote.result.updated, 0);
  assert.equal(syncNoRemote.result.status.blocked, 'no-remote');

  const restoreEmpty = await ctrlA.client.invoke('host', {
    channel: 'worktree:restore-for-session',
    args: [''],
  });
  assert.deepEqual(restoreEmpty, { ok: true, result: { ok: false, message: 'invalid sessionId' } });

  const restoreOk = await ctrlA.client.invoke('host', {
    channel: 'worktree:restore-for-session',
    args: ['sess-restore'],
  });
  assert.deepEqual(restoreOk, { ok: true, result: { ok: true, snapshotApplied: true } });
  assert.equal(fs.existsSync(restorableWorktreePath), true);

  const restoreStatusAfter = await ctrlA.client.invoke('host', {
    channel: 'worktree:restore-status',
    args: ['sess-restore'],
  });
  assert.deepEqual(restoreStatusAfter, {
    ok: true,
    result: { state: 'present', worktreePath: restorableWorktreePath, hasSnapshot: false },
  });

  assert.equal(unsubscribeCalls, 0);
  ctrlA.client.closeLink('host', 'transport-timeout');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(unsubscribeCalls, 0);

  ctrlA.client.closeLink('host', 'user');
  await waitFor(() => unsubscribeCalls === 1, 'permanent link-close unsubscribes git watcher');
  assert.equal(activeWatchers.size, 0);

  await host.stop();
  host = null;
});

test('createHostNodeGitWatchSubscribe observes HEAD updates and closes cleanly on unsubscribe', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-git-watch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const headFile = path.join(dir, 'HEAD');
  fs.writeFileSync(headFile, 'ref: refs/heads/main\n');

  const subscribe = createHostNodeGitWatchSubscribe();
  const seen = [];
  const sub = await subscribe(
    dir,
    [],
    (events) => seen.push(...events.map((e) => path.resolve(e.path))),
    () => {},
  );
  t.after(() => sub.unsubscribe());

  await new Promise((resolve) => setTimeout(resolve, 30));

  const headLock = path.join(dir, 'HEAD.lock');
  fs.writeFileSync(headLock, 'ref: refs/heads/feat/watch\n');
  fs.renameSync(headLock, headFile);
  await waitFor(() => seen.includes(path.resolve(headFile)), 'fs.watch HEAD event');
  await sub.unsubscribe();
  await sub.unsubscribe();
});

test('git-context watcher refcounts release on controller disconnect and in-flight watch race', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-git-cleanup-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dotGit = path.join(dir, '.git');
  fs.mkdirSync(dotGit, { recursive: true });
  fs.writeFileSync(path.join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');

  let releasePendingSubscribe;
  let notifySubscribeStarted;
  let blockNextSubscribe = false;
  let subscribes = 0;
  let unsubscribes = 0;
  const fakeSubscribe = async () => {
    subscribes += 1;
    if (blockNextSubscribe) {
      blockNextSubscribe = false;
      notifySubscribeStarted?.();
      await new Promise((resolve) => {
        releasePendingSubscribe = resolve;
      });
    }
    let closed = false;
    return {
      async unsubscribe() {
        if (closed) return;
        closed = true;
        unsubscribes += 1;
      },
    };
  };

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const registry = createInvokeRegistry();
  const gitOps = registerHostDeviceLinkGitOps({
    registry,
    worktrees: {},
    assertCurrent: () => {},
    refuseWhileHeld: () => {},
    emitScoped: () => {},
    subscribeFn: fakeSubscribe,
  });
  t.after(() => gitOps.dispose());

  const asController = (controllerDeviceId, fn) =>
    runDeviceLinkInvokeContext(
      { controllerDeviceId, channel: 'git-context:watch', sharedTask: false },
      fn,
    );

  await asController('ctrl-a', () => registry.dispatch('git-context:watch', [dir]));
  await asController('ctrl-b', () => registry.dispatch('git-context:watch', [dir]));
  assert.equal(subscribes, 1);

  gitOps.releaseController('ctrl-a');
  t.mock.timers.tick(2_000);
  assert.equal(unsubscribes, 0);

  gitOps.releaseAllControllers((id) => id === 'ctrl-other');
  t.mock.timers.tick(2_000);
  await Promise.resolve();
  assert.equal(unsubscribes, 1);

  blockNextSubscribe = true;
  const subscribeStarted = new Promise((resolve) => {
    notifySubscribeStarted = resolve;
  });
  const inflightWatchC = asController('ctrl-c', () => registry.dispatch('git-context:watch', [dir]));
  await subscribeStarted;
  await asController('ctrl-d', () => registry.dispatch('git-context:watch', [dir]));
  gitOps.releaseController('ctrl-c');
  releasePendingSubscribe();
  await inflightWatchC;
  t.mock.timers.tick(2_000);
  await Promise.resolve();
  assert.equal(subscribes, 2);
  assert.equal(unsubscribes, 1, 'disconnecting ctrl-c mid-flight must not steal ctrl-d watch refcount');

  gitOps.releaseController('ctrl-d');
  t.mock.timers.tick(2_000);
  await Promise.resolve();
  assert.equal(unsubscribes, 2);
});

test('createHostLegacyWorktreeRuntimeGuard enforces Windows packaged-instance barrier fail-closed and covers branch fallback restore', async (t) => {
  const profileDir = path.win32.join('C:', 'Users', 'demo', 'AppData', 'Roaming', 'Cindy');
  const calls = [];
  let released = 0;
  let heldState = true;

  const winGuard = createHostLegacyWorktreeRuntimeGuard(profileDir, {
    platform: 'win32',
    acquireBarrier: async (opts) => {
      calls.push(opts);
      return {
        isHeld: () => heldState,
        release: async () => {
          released += 1;
        },
      };
    },
  });
  let observedHeld = false;
  const outcome = await winGuard(async (isHeld) => {
    observedHeld = isHeld();
    const nestedHeld = await winGuard(async (innerIsHeld) => innerIsHeld());
    assert.equal(nestedHeld, true);
    heldState = false;
    assert.equal(isHeld(), false);
    return 'restored';
  });
  assert.equal(outcome, 'restored');
  assert.equal(observedHeld, true);
  assert.deepEqual(calls, [{ userDataDir: profileDir, programName: BRAND_IDENTITY.executableName }]);
  assert.equal(released, 1);

  let taskRan = false;
  const blockedGuard = createHostLegacyWorktreeRuntimeGuard(profileDir, {
    platform: 'win32',
    acquireBarrier: async () => {
      throw new Error('local profile database adoption deferred: legacy packaged instance 42 is using shared userData');
    },
  });
  await assert.rejects(
    () =>
      blockedGuard(async () => {
        taskRan = true;
      }),
    /legacy packaged instance 42/,
  );
  assert.equal(taskRan, false);

  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-win-guard-')));
  t.after(() => {
    clearCurrentDbClient();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const localProfileDir = path.join(tmpRoot, 'profile');
  fs.mkdirSync(localProfileDir, { recursive: true });
  configureAppDataDir(localProfileDir);
  const { restorableWorktreePath: missingWorktreePath } = createTempGitFixture(tmpRoot);
  const db = createInMemoryDb([
    { id: 'sess-fallback-only', workingDir: missingWorktreePath, worktreePath: missingWorktreePath },
  ]);
  setCurrentDbClient(db, 'host-win-guard-owner');

  const blockedLifecycle = createHostWorktreeLifecycle(localProfileDir, {
    legacyRuntimeGuard: blockedGuard,
  });
  const fallbackBlocked = await blockedLifecycle.restoreForSession('sess-fallback-only');
  assert.equal(fallbackBlocked.ok, false);
  assert.equal(fallbackBlocked.reason, 'git-error');
  assert.match(fallbackBlocked.detail ?? '', /legacy packaged instance 42/);
  assert.equal(fs.existsSync(missingWorktreePath), false, 'blocked Windows barrier must not recreate worktree');

  let nonWinBarrierCalled = false;
  const posixGuard = createHostLegacyWorktreeRuntimeGuard(profileDir, {
    platform: 'darwin',
    acquireBarrier: async () => {
      nonWinBarrierCalled = true;
      throw new Error('should not run on darwin');
    },
  });
  assert.equal(await posixGuard(async (isHeld) => isHeld()), true);
  assert.equal(nonWinBarrierCalled, false);
});
