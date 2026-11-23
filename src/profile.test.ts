import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';

const dataDir = mkdtempSync(join(tmpdir(), 'task-tracker-profile-test-'));
const plistDir = join(dataDir, 'plists');
process.env.TASK_TRACKER_DATA_DIR = dataDir;
process.env.TASK_TRACKER_REPO_REGISTRY_PATH = join(dataDir, 'repos.json');
writeFileSync(process.env.TASK_TRACKER_REPO_REGISTRY_PATH, '{}');

const prevProfile = process.env.TASK_TRACKER_PROFILE;

void (async () => {
  try {
    const { getProfile, isWorkspaceArchiveManager } = await import('./profile');
    const { runMigrations } = await import('./schema');
    const { resetProjections } = await import('./eventStore');
    const { createSession, getSessionUser, getUserIdByEmail, verifyPassword } = await import('./auth');
    const { createWorkspace, archiveWorkspace, registerWorkspaceProjections } = await import('./workspace');
    const {
      autoAddObserver,
      getMemberRole,
      inviteMember,
      joinWorkspace,
      registerMemberProjections,
      removeMember,
      syncObserverAdmin,
    } = await import('./member');
    const { createTask, registerTaskProjections } = await import('./task');
    const { createComment } = await import('./comment');
    const { registerNotificationProjections } = await import('./notification');
    const { registerGoalProjections } = await import('./goal');
    const { listAgents, listAgentsBySpecialty, updateAgent } = await import('./agent');
    const { bootstrapMainWorkspace } = await import('./mainWorkspace');
    const { resolveMainDiscussionConclusion } = await import('./mainDiscussion');
    const { MAIN_WORKSPACE_ID, THOUGHT_MARKER, AGREE_MARKER, CONCLUSION_MARKER, handoffLine } = await import('./mainWorkspacePolicy');
    const { seedUsers } = await import('./seed');
    const { addUserAccount, initHost, joinProfileAgentsToWorkspace, resetUserPassword } = await import('./initHost');
    const { handle } = await import('./server');
    const { db } = await import('./db');

    // 1. Legacy profile check + invalid profile fail-closed
    const legacy = getProfile('legacy');
    assert.strictEqual(legacy.name, 'legacy');
    assert.strictEqual(legacy.adminEmail, 'user09@test.local');
    assert.strictEqual(legacy.mainOwnerEmail, 'user01@test.local');
    assert.strictEqual(legacy.agents.length, 6);
    assert.strictEqual(legacy.earlyConsensusCount, 4);
    assert.strictEqual(legacy.seedExtraDemoUsers, true);
    assert.strictEqual(legacy.autoAddAdminToAllWorkspaces, false);
    assert.throws(() => getProfile('unknown-profile'), /不支援的 TASK_TRACKER_PROFILE/);

    // 2. Orchestrator profile checks on an isolated :memory: DB
    process.env.TASK_TRACKER_PROFILE = 'orchestrator';
    const orch = getProfile();
    assert.strictEqual(orch.name, 'orchestrator');
    assert.strictEqual(orch.adminEmail, 'tenno@task-tracker.local');
    assert.strictEqual(orch.mainOwnerEmail, 'orchestrator@task-tracker.local');
    assert.strictEqual(orch.agents.length, 4);
    assert.deepStrictEqual(
      orch.agents.map((a) => [a.email, a.role, a.specialty]),
      [
        ['orchestrator@task-tracker.local', 'owner', 'orchestrator'],
        ['builder@task-tracker.local', 'member', 'implementer'],
        ['qa@task-tracker.local', 'member', 'qa'],
        ['knowledge@task-tracker.local', 'member', 'knowledge'],
      ],
    );
    const knowledgeDef = orch.agents.find((a) => a.specialty === 'knowledge')!;
    assert.deepStrictEqual(knowledgeDef.knowledgeSource, {
      type: 'external_rag',
      queryMethod: 'skill',
      preserveSourceAndVersion: true,
    });

    assert.strictEqual(isWorkspaceArchiveManager('tenno@task-tracker.local'), true);
    assert.strictEqual(isWorkspaceArchiveManager('ORCHESTRATOR@TASK-TRACKER.LOCAL'), true);
    assert.strictEqual(isWorkspaceArchiveManager('builder@task-tracker.local'), false);

    resetProjections();
    registerWorkspaceProjections();
    registerMemberProjections();
    registerTaskProjections();
    registerNotificationProjections();
    registerGoalProjections();

    const mem = new DatabaseSync(':memory:');
    runMigrations(mem);

    const seedRes = seedUsers(mem, { adminPassword: 'admin-secret', agentPassword: 'agent-secret' });
    assert.strictEqual(seedRes.profile, 'orchestrator');
    assert.strictEqual(seedRes.created.length, 5);
    const userEmails = (mem.prepare('SELECT email FROM users ORDER BY email').all() as Array<{ email: string }>).map((r) => r.email);
    assert.deepStrictEqual(userEmails, [
      'builder@task-tracker.local',
      'knowledge@task-tracker.local',
      'orchestrator@task-tracker.local',
      'qa@task-tracker.local',
      'tenno@task-tracker.local',
    ]);
    assert.strictEqual(
      (mem.prepare("SELECT count(*) AS c FROM users WHERE email LIKE '%@test.local'").get() as { c: number }).c,
      0,
      'orchestrator profile 不得建立 test.local 帳號',
    );

    const agents = listAgents(mem);
    assert.strictEqual(agents.length, 4);
    assert.strictEqual(listAgentsBySpecialty('qa', mem)[0].email, 'qa@task-tracker.local');
    const knowledgeAgent = listAgentsBySpecialty('knowledge', mem)[0];
    assert.deepStrictEqual(JSON.parse(knowledgeAgent.skill_profile_json).knowledgeSource, {
      type: 'external_rag',
      queryMethod: 'skill',
      preserveSourceAndVersion: true,
    });
    updateAgent(knowledgeAgent.agent_id, { effort: 'high', specialty: 'knowledge' }, mem);
    assert.strictEqual(listAgentsBySpecialty('knowledge', mem)[0].effort, 'high');
    assert.throws(() => updateAgent(knowledgeAgent.agent_id, { specialty: 'invalid' }, mem), /specialty/);

    bootstrapMainWorkspace(mem);
    // Idempotent second bootstrap
    bootstrapMainWorkspace(mem);
    const tennoId = getUserIdByEmail('tenno@task-tracker.local', mem)!;
    const orchId = getUserIdByEmail('orchestrator@task-tracker.local', mem)!;
    const builderId = getUserIdByEmail('builder@task-tracker.local', mem)!;
    const qaId = getUserIdByEmail('qa@task-tracker.local', mem)!;
    const knowledgeId = getUserIdByEmail('knowledge@task-tracker.local', mem)!;
    assert.strictEqual(getMemberRole(MAIN_WORKSPACE_ID, orchId, mem), 'Owner');
    assert.strictEqual(getMemberRole(MAIN_WORKSPACE_ID, tennoId, mem), 'Admin');
    assert.strictEqual(getMemberRole(MAIN_WORKSPACE_ID, builderId, mem), 'Commenter');
    assert.strictEqual(getMemberRole(MAIN_WORKSPACE_ID, qaId, mem), 'Commenter');
    assert.strictEqual(getMemberRole(MAIN_WORKSPACE_ID, knowledgeId, mem), 'Commenter');

    // Early consensus with 3 voters including tenno
    const discussionId = createTask(tennoId, MAIN_WORKSPACE_ID, { title: '跨裝置方案', description: '待討論' }, mem);
    createComment(
      discussionId,
      orchId,
      `${THOUGHT_MARKER}\n現況／問題：a\n預期價值：b\n風險與反對理由：c\n現行可替代方案：d\n初步判斷：e\n希望成員確認的問題：f`,
      mem,
    );
    createComment(discussionId, builderId, `${AGREE_MARKER} 可實作`, mem);
    createComment(discussionId, qaId, `${AGREE_MARKER} 可驗證`, mem);
    createComment(discussionId, orchId, `${CONCLUSION_MARKER} 定案`, mem);
    createComment(discussionId, orchId, handoffLine('預設專案', '實作項目'), mem);
    assert.throws(
      () => resolveMainDiscussionConclusion(discussionId, orchId, mem, new Date(Date.now() + 1000)),
      /須含 tenno@task-tracker\.local/,
    );
    createComment(discussionId, tennoId, `${AGREE_MARKER} 同意`, mem);
    const concluded = resolveMainDiscussionConclusion(discussionId, orchId, mem, new Date(Date.now() + 1000));
    assert.strictEqual(concluded.outcome, 'implement');

    // Non-tenno user creates workspace -> autoAddObserver & syncObserverAdmin grant tenno Admin
    const dev = addUserAccount('dev@task-tracker.local', 'Developer', 'dev-pw', mem);
    const devWs = createWorkspace(dev.id, 'Dev Workspace', mem);
    autoAddObserver(dev.id, devWs, mem);
    assert.strictEqual(getMemberRole(devWs, tennoId, mem), 'Admin');

    const unseededWs = createWorkspace(dev.id, 'Legacy Unsynced WS', mem);
    assert.strictEqual(getMemberRole(unseededWs, tennoId, mem), null);
    syncObserverAdmin(mem);
    assert.strictEqual(getMemberRole(unseededWs, tennoId, mem), 'Admin');

    // joinProfileAgentsToWorkspace & resetUserPassword
    const joined = joinProfileAgentsToWorkspace(devWs, tennoId, mem);
    assert.strictEqual(joined.length, 4);
    assert.strictEqual(getMemberRole(devWs, orchId, mem), 'Admin');
    assert.strictEqual(getMemberRole(devWs, builderId, mem), 'Member');
    assert.strictEqual(getMemberRole(devWs, qaId, mem), 'Member');
    assert.strictEqual(getMemberRole(devWs, knowledgeId, mem), 'Member');

    const sess = createSession(dev.id, mem);
    assert.strictEqual(getSessionUser(sess, mem), dev.id);
    resetUserPassword('dev@task-tracker.local', 'new-dev-pw', mem);
    assert.strictEqual(getSessionUser(sess, mem), null, '重設密碼後既有 session 應失效');
    const devRow = mem.prepare('SELECT password_hash FROM users WHERE id = ?').get(dev.id) as { password_hash: string };
    assert.strictEqual(verifyPassword('new-dev-pw', devRow.password_hash), true);

    // 3. HTTP test via handle() on isolated file DB with TASK_TRACKER_PROFILE=orchestrator
    resetProjections();
    registerWorkspaceProjections();
    registerMemberProjections();
    registerTaskProjections();
    registerNotificationProjections();
    registerGoalProjections();

    const initResult = initHost({
      adminPassword: 'tenno-http-pw',
      agentPassword: 'agent-http-pw',
      workspaceName: 'Mac 預設專案',
    }, db);
    assert.ok(initResult.workspaceId);
    assert.strictEqual(initResult.joinedAgentEmails.length, 4);

    const request = async (method: string, url: string, cookie: string | null, body?: object) => {
      let status = 0;
      let text = '';
      const headers: Record<string, string> = {};
      if (cookie) headers.cookie = cookie;
      const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
        url,
        method,
        headers,
        socket: { remoteAddress: '127.0.0.1' },
      });
      const res = {
        writeHead: (code: number) => { status = code; },
        setHeader: () => {},
        end: (chunk?: unknown) => { text = String(chunk ?? ''); },
      };
      await handle(req as never, res as never);
      return { status, json: text ? JSON.parse(text) : null };
    };

    const cfg = await request('GET', '/api/config', null);
    assert.strictEqual(cfg.status, 200);
    assert.deepStrictEqual(cfg.json, {
      profile: 'orchestrator',
      mainWorkspaceId: MAIN_WORKSPACE_ID,
      mainOwnerEmail: 'orchestrator@task-tracker.local',
      adminEmail: 'tenno@task-tracker.local',
      loginHint: '系統管理者登入識別: tenno@task-tracker.local（非可收信信箱）',
    });

    const tennoHttpId = getUserIdByEmail('tenno@task-tracker.local', db)!;
    const tennoCookie = `session=${createSession(tennoHttpId, db)}`;
    const agentsRes = await request('GET', `/api/workspaces/${initResult.workspaceId}/agents`, tennoCookie);
    assert.strictEqual(agentsRes.status, 200);
    assert.strictEqual((agentsRes.json as Array<{ specialty: string }>).length, 4);
    assert.deepStrictEqual(
      (agentsRes.json as Array<{ email: string; specialty: string }>).map((a) => [a.email, a.specialty]),
      [
        ['builder@task-tracker.local', 'implementer'],
        ['knowledge@task-tracker.local', 'knowledge'],
        ['orchestrator@task-tracker.local', 'orchestrator'],
        ['qa@task-tracker.local', 'qa'],
      ],
    );

    const devHttp = addUserAccount('human-dev@task-tracker.local', 'Human Dev', 'pw', db);
    const devCookie = `session=${createSession(devHttp.id, db)}`;
    const createdWs = await request('POST', '/api/workspaces', devCookie, { name: 'Human Project' });
    assert.strictEqual(createdWs.status, 201);
    const newWsId = createdWs.json.id as string;
    const membersRes = await request('GET', `/api/workspaces/${newWsId}/members`, tennoCookie);
    assert.strictEqual(membersRes.status, 200);
    assert.strictEqual(
      (membersRes.json as Array<{ email: string; role: string }>).find((m) => m.email === 'tenno@task-tracker.local')?.role,
      'Admin',
      '非 tenno 建立的工作區應自動讓 tenno 成為 Admin',
    );
    assert.strictEqual(
      (await request('POST', `/api/workspaces/${newWsId}/archive`, devCookie)).status,
      403,
      '一般人類建立者不得封存工作區',
    );

    // 4. macOS setup.sh syntax & dry-run plist rendering
    const setupScript = join(process.cwd(), 'deploy/macos/setup.sh');
    execFileSync('bash', ['-n', setupScript]);
    execFileSync('bash', [setupScript, '--no-build', '--no-init', '--dry-run-plist', '--plist-dir', plistDir]);
    const serverPlist = readFileSync(join(plistDir, 'com.task-tracker.server.plist'), 'utf8');
    const archivePlist = readFileSync(join(plistDir, 'com.task-tracker.archive-done.plist'), 'utf8');
    assert.ok(existsSync(join(plistDir, 'com.task-tracker.server.plist')));
    assert.ok(serverPlist.includes('<string>orchestrator</string>'));
    assert.ok(archivePlist.includes('<string>orchestrator</string>'));
    assert.doesNotMatch(serverPlist, /__(REPO_DIR|NODE_BIN|LOG_DIR)__/);
    assert.doesNotMatch(archivePlist, /__(REPO_DIR|NODE_BIN|LOG_DIR)__/);

    console.log('profile.test.ts OK');
  } finally {
    if (prevProfile === undefined) delete process.env.TASK_TRACKER_PROFILE;
    else process.env.TASK_TRACKER_PROFILE = prevProfile;
    rmSync(dataDir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error('profile.test.ts FAILED:', error);
  process.exit(1);
});
