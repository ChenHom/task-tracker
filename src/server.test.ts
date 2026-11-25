import assert from 'node:assert';
import { clientIp } from './clientIp';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const dataDir = mkdtempSync(join(tmpdir(), 'task-tracker-server-test-'));
process.env.TASK_TRACKER_DATA_DIR = dataDir;
const registeredRepo = join(dataDir, 'registered-repo');
mkdirSync(registeredRepo);
const repoRegistryPath = join(dataDir, 'repos.json');
writeFileSync(repoRegistryPath, JSON.stringify({
  [registeredRepo]: { checks: ['npm test'], deployment: 'not_required' },
}));
process.env.TASK_TRACKER_REPO_REGISTRY_PATH = repoRegistryPath;
process.env.TASK_TRACKER_COORDINATOR_TOKEN = 'test-coordinator-token';

const socketIp = '203.0.113.10';

assert.strictEqual(
  clientIp({}, socketIp, false),
  socketIp,
  '未啟用 TRUST_PROXY 時應直接回 socket IP',
);

assert.strictEqual(
  clientIp({ 'x-forwarded-for': '198.51.100.5, 203.0.113.10' }, socketIp, true),
  '198.51.100.5',
  '啟用 TRUST_PROXY 時應取 X-Forwarded-For 最左側 IP',
);

assert.strictEqual(
  clientIp({ 'x-forwarded-for': '   198.51.100.7  ' }, socketIp, true),
  '198.51.100.7',
  'X-Forwarded-For 前後空白應被修整',
);

assert.strictEqual(
  clientIp({}, null, true),
  null,
  '沒有 socket IP 且未提供 X-Forwarded-For 時應回 null',
);

// /api/health 需回報部署中的 git rev，供部署 readback 與 owner live 驗收比對
void (async () => {
  const { handle, taskPatchRole } = await import('./server');
  const { db } = await import('./db');
  const { createSession } = await import('./auth');
  assert.strictEqual(taskPatchRole({ description: 'updated' }), 'Commenter');
  assert.strictEqual(taskPatchRole({ title: 'renamed' }), 'Member');
  assert.strictEqual(taskPatchRole({ status: 'Doing' }), 'Member');
  assert.strictEqual(taskPatchRole({ description: 'x', title: 'y' }), 'Member');
  assert.strictEqual(taskPatchRole({}), 'Member');
  let body = '';
  const req = { url: '/api/health', method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  const res = { writeHead: () => {}, end: (chunk?: unknown) => { body = String(chunk ?? ''); } };
  await handle(req as never, res as never);
  const health = JSON.parse(body);
  assert.match(String(health.rev), /^[0-9a-f]{7,40}$/, 'health 必須帶 git rev');

  const mainWorkspaceId = '11a82028-fc50-466a-a723-e002032cd9a6';
  db.prepare('INSERT INTO workspaces_read_model (workspace_id, name, status, created_at) VALUES (?, ?, ?, ?)')
    .run(mainWorkspaceId, '主協作工作區', 'active', '2026-07-01T00:00:00.000Z');
  db.prepare('INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)')
    .run('owner', 'user01@test.local', 'Owner', 'hash');
  db.prepare('INSERT INTO workspace_members_read_model (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
    .run(mainWorkspaceId, 'owner', 'Owner', '2026-07-01T00:00:00.000Z');
  db.prepare('INSERT INTO tasks_read_model (task_id, workspace_id, title, status, priority, version) VALUES (?, ?, ?, ?, ?, ?)')
    .run('main-discussion', mainWorkspaceId, '[討論] HTTP 回歸', 'Todo', 'Medium', 1);
  const cookie = `session=${createSession('owner')}`;
  const postComment = async (content: string): Promise<number> => {
    let status = 0;
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({ content }))]), {
      url: '/api/tasks/main-discussion/comments',
      method: 'POST',
      headers: { cookie },
      socket: { remoteAddress: '127.0.0.1' },
    });
    const response = { writeHead: (code: number) => { status = code; }, end: () => {} };
    await handle(request as never, response as never);
    return status;
  };
  // 2026-07-23 至 07-29 期間，owner 照 prompt 貼的徵詢留言會被窗口 validator 回 400，
  // 主討論連續兩週開不出來。窗口移除後，主工作區留言不該再有任何格式閘門。
  const ownerThought = [
    '【OWNER想法】', '現況／問題：HTTP 回歸', '預期價值：確認留言不再被擋',
    '風險與反對理由：測試不足', '現行可替代方案：人工確認', '初步判斷：先驗證 HTTP 路徑',
    '希望成員確認的問題：是否可行',
  ].join('\n');
  assert.strictEqual(await postComment(ownerThought), 201, '完整 OWNER想法應能經 HTTP 建立');
  assert.strictEqual(
    await postComment('@user02 @user03 @user04 @user05 @user06 @user09\n請提供意見。'),
    201,
    '徵詢留言不得再被任何期限 validator 擋下',
  );
  assert.strictEqual(await postComment('【全員回覆：2天】\n殘留的舊 marker'), 201, '舊 marker 只是普通文字，不得回 400');

  // 通知分頁的錯誤路徑必須在 HTTP 層驗：unit test 直接呼叫 listNotificationsPage() 看不出
  // 「header 已送出才想改狀態碼」——writeHead 排在計算之前時，非法頁碼會回 200 並在第二次
  // writeHead 炸掉（ERR_HTTP_HEADERS_SENT），而 unit test 照樣全綠。
  const getNotifications = async (query: string): Promise<{ status: number; body: string }> => {
    let status = 0;
    let body = '';
    let headersSent = false;
    const request = { url: `/api/notifications${query}`, method: 'GET', headers: { cookie }, socket: { remoteAddress: '127.0.0.1' } };
    const response = {
      writeHead: (code: number) => {
        if (headersSent) throw new Error('writeHead 被呼叫第二次：header 已送出（真實 Node 會丟 ERR_HTTP_HEADERS_SENT）');
        headersSent = true;
        status = code;
      },
      end: (chunk?: unknown) => { body = String(chunk ?? ''); },
    };
    await handle(request as never, response as never);
    return { status, body };
  };
  const noParam = await getNotifications('');
  assert.strictEqual(noParam.status, 200, '不帶 page 應維持既有行為');
  assert.ok(Array.isArray(JSON.parse(noParam.body)), '不帶 page 應維持 array 回應，不可變成分頁物件');
  const firstPage = await getNotifications('?page=1');
  assert.strictEqual(firstPage.status, 200);
  assert.deepStrictEqual(
    JSON.parse(firstPage.body),
    { items: [], page: 1, pageSize: 15, totalCount: 0, totalPages: 1, unreadTotal: 0 },
    '0 筆時 page=1 應回空清單且 totalPages 至少為 1',
  );
  const invalidFilter = await getNotifications('?page=1&filter=unknown');
  assert.strictEqual(invalidFilter.status, 400, '未知通知 filter 應回 400');
  assert.strictEqual(JSON.parse(invalidFilter.body).error, 'filter 參數不合法');
  for (const [query, label] of [
    ['?page=0', 'page=0'],
    ['?page=-1', 'page=-1'],
    ['?page=abc', 'page 非數字'],
    ['?page=1.5', 'page 小數'],
    ['?page=1&pageSize=0', 'pageSize=0'],
    ['?page=1&pageSize=999', 'pageSize 越界'],
    ['?page=2', 'page 超出總頁數'],
  ] as const) {
    const res400 = await getNotifications(query);
    assert.strictEqual(res400.status, 400, `${label} 應回 400，實際 ${res400.status}`);
    assert.ok(JSON.parse(res400.body).error, `${label} 應帶 error 訊息`);
  }

  // ── 授權矩陣 HTTP 負向測試（task 6708f91b）────────────────────────
  // comment 隔離 fixture + task/member/attachment 代表案例；domain-level 規則已在
  // comment.test.ts / task.test.ts / member.test.ts / attachment.test.ts 覆蓋，這裡只驗證
  // requirePermission 與 ownership 檢查真的接在 HTTP 路由上，不重複 domain unit test。
  const wsA = 'authz-ws-a';
  const wsB = 'authz-ws-b';
  db.prepare('INSERT INTO workspaces_read_model (workspace_id, name, status, created_at) VALUES (?, ?, ?, ?)')
    .run(wsA, 'Authz A', 'active', '2026-08-05T00:00:00.000Z');
  db.prepare('INSERT INTO workspaces_read_model (workspace_id, name, status, created_at) VALUES (?, ?, ?, ?)')
    .run(wsB, 'Authz B', 'active', '2026-08-05T00:00:00.000Z');

  const mkUser = (id: string, email: string) =>
    db.prepare('INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)').run(id, email, email, 'hash');
  const grant = (workspaceId: string, userId: string, role: string) =>
    db.prepare('INSERT INTO workspace_members_read_model (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
      .run(workspaceId, userId, role, '2026-08-05T00:00:00.000Z');

  mkUser('authz-viewer', 'authz-viewer@test.local');
  mkUser('authz-commenter-a', 'authz-commenter-a@test.local');
  mkUser('authz-commenter-b', 'authz-commenter-b@test.local');
  mkUser('authz-member', 'authz-member@test.local');
  mkUser('authz-outsider', 'authz-outsider@test.local'); // 只在 wsB，用來測跨 workspace
  mkUser('authz-admin', 'authz-admin@test.local');
  mkUser('agent-member', 'user02@test.local');
  for (const n of [3, 4, 5, 6]) mkUser(`agent-user0${n}`, `user0${n}@test.local`); // D2：syncAgents 只為已存在的帳號建 Agent
  grant(wsA, 'authz-viewer', 'Viewer');
  grant(wsA, 'authz-commenter-a', 'Commenter');
  grant(wsA, 'authz-commenter-b', 'Commenter');
  grant(wsA, 'authz-member', 'Member');
  grant(wsA, 'authz-admin', 'Admin');
  grant(mainWorkspaceId, 'authz-admin', 'Admin');
  grant(wsA, 'agent-member', 'Member');
  grant(wsB, 'authz-outsider', 'Member');

  const authzTaskId = 'authz-task-1';
  db.prepare('INSERT INTO tasks_read_model (task_id, workspace_id, title, status, priority, version) VALUES (?, ?, ?, ?, ?, ?)')
    .run(authzTaskId, wsA, 'Authz task', 'Todo', 'Medium', 1);

  const sessionFor = (userId: string) => `session=${createSession(userId)}`;
  const authzCookie = {
    viewer: sessionFor('authz-viewer'),
    commenterA: sessionFor('authz-commenter-a'),
    commenterB: sessionFor('authz-commenter-b'),
    member: sessionFor('authz-member'),
    admin: sessionFor('authz-admin'),
    agentOwner: cookie,
    agentMember: sessionFor('agent-member'),
    outsider: sessionFor('authz-outsider'),
  };
  grant(wsA, 'owner', 'Admin');

  // 泛用 JSON HTTP 呼叫：GET/DELETE 不帶 body 也能安全建構（handler 不會讀取）。
  const call = async (
    method: string,
    url: string,
    opts: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; json: unknown }> => {
    let status = 0;
    let raw = '';
    const headers: Record<string, string> = { ...(opts.headers ?? {}), ...(opts.cookie ? { cookie: opts.cookie } : {}) };
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(opts.body ?? {}))]), {
      url, method, headers, socket: { remoteAddress: '127.0.0.1' },
    });
    const response = { writeHead: (code: number) => { status = code; }, end: (chunk?: unknown) => { raw = String(chunk ?? ''); } };
    await handle(request as never, response as never);
    let json: unknown = null;
    if (raw) {
      try { json = JSON.parse(raw); } catch { json = raw; }
    }
    return { status, json };
  };

  db.prepare('INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)')
    .run('reset-log-user', 'reset-log@test.local', 'Reset Log User', 'hash');
  const originalConsoleLog = console.log;
  const forgotPasswordLogs: unknown[][] = [];
  console.log = (...args: unknown[]) => { forgotPasswordLogs.push(args); };
  try {
    assert.strictEqual((await call('POST', '/api/auth/forgot-password', {
      body: { email: 'reset-log@test.local' },
    })).status, 200, '已註冊 email 的忘記密碼請求應成功');
  } finally {
    console.log = originalConsoleLog;
  }
  const forgotPasswordOutput = forgotPasswordLogs.flat().map(String).join('\n');
  assert.doesNotMatch(forgotPasswordOutput, /reset-password\?token=|[a-f0-9]{64}/i, '不得將 reset token 或完整重設連結寫入 console');

  const { createTask, registerTaskProjections } = await import('./task');
  const { blockGoal, registerGoalProjections } = await import('./goal');
  const { syncAgents } = await import('./agent');
  registerTaskProjections();
  registerGoalProjections();
  syncAgents(db);
  assert.strictEqual((await call('POST', '/api/workspaces', {
    cookie: authzCookie.agentOwner, body: { name: 'Agent must not create' },
  })).status, 403, 'Owner Agent 帳號不得建立 Workspace');
  assert.strictEqual((await call('POST', '/api/workspaces', {
    cookie: authzCookie.admin, body: { name: 'Human-created workspace' },
  })).status, 201, '人類帳號仍可建立 Workspace');
  const patchTaskId = createTask('authz-member', wsA, { title: 'Patch assignee' }, db);

  // PATCH 只允許一個已知欄位：正確的 assignee 應成功，未知欄位應回明確 validation error。
  const assigneePatch = await call('PATCH', `/api/tasks/${patchTaskId}`, {
    cookie: authzCookie.member,
    body: { assignee: 'authz-member' },
  });
  assert.strictEqual(assigneePatch.status, 200, '單欄 assignee PATCH 應成功');
  assert.strictEqual(
    (await call('PATCH', `/api/tasks/${patchTaskId}`, { cookie: authzCookie.member, body: { assignee_id: 'authz-member' } })).status,
    400,
    '未知 assignee_id 欄位應回 400',
  );
  const unsupportedPatch = await call('PATCH', `/api/tasks/${patchTaskId}`, {
    cookie: authzCookie.member,
    body: { assigneeId: 'authz-member' },
  });
  assert.strictEqual((unsupportedPatch.json as { error: string }).error, '不支援的 PATCH 欄位', '未知欄位應回明確錯誤');

  // Project：正式欄位、單欄 PATCH、Task 關聯與封存守門。
  const repositories = await call('GET', `/api/workspaces/${wsA}/repositories`, { cookie: authzCookie.member });
  assert.strictEqual(repositories.status, 200);
  assert.strictEqual((repositories.json as Array<{ targetRepo: string }>)[0].targetRepo, registeredRepo);
  const createdProject = await call('POST', `/api/workspaces/${wsA}/projects`, {
    cookie: authzCookie.member,
    body: { name: 'API Project', description: 'HTTP coverage', targetRepo: registeredRepo },
  });
  assert.strictEqual(createdProject.status, 201, 'Member 應可建立登記 repo 的 Project');
  const projectId = (createdProject.json as { id: string }).id;
  assert.strictEqual(
    (await call('PATCH', `/api/projects/${projectId}`, { cookie: authzCookie.member, body: { description: 'Updated' } })).status,
    200,
    'Project 單欄 PATCH 應成功',
  );
  assert.strictEqual(
    (await call('PATCH', `/api/tasks/${patchTaskId}`, { cookie: authzCookie.member, body: { projectId } })).status,
    200,
    'Task 應可指向同 Workspace active Project',
  );
  assert.strictEqual((await call('POST', `/api/tasks/${patchTaskId}/delivery-evidence`, {
    cookie, headers: { 'x-coordinator-token': 'test-coordinator-token' }, body: { kind: 'ci.checked', ref: 'branch:test', detail: 'passed' },
  })).status, 201);
  assert.strictEqual((await call('POST', `/api/tasks/${patchTaskId}/delivery-evidence`, {
    cookie, body: { kind: 'merge.integrated', ref: 'admin-forged' },
  })).status, 403, 'Admin 沒有 coordinator credential 也不可寫入交付證據');
  assert.strictEqual((await call('POST', `/api/tasks/${patchTaskId}/delivery-evidence`, {
    cookie: authzCookie.member, body: { kind: 'merge.integrated', ref: 'forged' },
  })).status, 403, '一般 Member 不可偽造權威交付證據');
  const deliveryEvidence = await call('GET', `/api/tasks/${patchTaskId}/delivery-evidence`, { cookie: authzCookie.member });
  assert.strictEqual((deliveryEvidence.json as Array<{ kind: string }>)[0].kind, 'ci.checked');
  assert.strictEqual(
    (await call('POST', `/api/projects/${projectId}/archive`, { cookie: authzCookie.member })).status,
    400,
    'Project 有未完成 Task 時不可封存',
  );
  db.prepare("UPDATE tasks_read_model SET status = 'Done' WHERE task_id = ?").run(patchTaskId);
  assert.strictEqual(
    (await call('POST', `/api/projects/${projectId}/archive`, { cookie: authzCookie.member })).status,
    200,
    'Project 沒有未完成 Task 時可封存',
  );
  assert.strictEqual(
    (await call('POST', `/api/workspaces/${wsA}/projects`, {
      cookie: authzCookie.member,
      body: { name: 'Unknown Repo', targetRepo: join(dataDir, 'not-registered') },
    })).status,
    400,
    '未登記 repo 必須在 HTTP trust boundary 被拒絕',
  );

  const goalProjectResponse = await call('POST', `/api/workspaces/${wsA}/projects`, {
    cookie: authzCookie.member,
    body: { name: 'Goal Project', targetRepo: registeredRepo },
  });
  const goalProjectId = (goalProjectResponse.json as { id: string }).id;
  for (const agentCookie of [authzCookie.agentOwner, authzCookie.agentMember]) {
    assert.strictEqual((await call('POST', `/api/workspaces/${wsA}/goals`, {
      cookie: agentCookie,
      body: { projectId: goalProjectId, objective: 'Agent forged human Goal', successCriteria: 'must be rejected' },
    })).status, 403, 'Agent 帳號不得建立 human Goal');
  }
  const createdGoal = await call('POST', `/api/workspaces/${wsA}/goals`, {
    cookie: authzCookie.member,
    body: {
      projectId: goalProjectId,
      source: 'owner_discovery',
      objective: 'Ship API',
      successCriteria: 'HTTP 200',
    },
  });
  assert.strictEqual(createdGoal.status, 201, 'Member 應可建立人工 Goal');
  const goalId = (createdGoal.json as { id: string }).id;
  const goalList = await call('GET', `/api/workspaces/${wsA}/goals`, { cookie: authzCookie.member });
  assert.strictEqual(goalList.status, 200);
  assert.strictEqual((goalList.json as Array<{ source: string }>)[0].source, 'human', 'HTTP 建立一律是 human source');
  assert.strictEqual((await call('PATCH', `/api/goals/${goalId}`, {
    cookie: authzCookie.agentMember, body: { successCriteria: 'Agent forged criteria' },
  })).status, 403, 'Agent 帳號不得修改成功條件');
  assert.strictEqual((await call('PATCH', `/api/goals/${goalId}`, {
    cookie: authzCookie.member, body: { dataScope: 'src/server.ts' },
  })).status, 200, '人類成員可修改資料範圍');
  assert.strictEqual((await call('PATCH', `/api/goals/${goalId}`, {
    cookie: authzCookie.member, body: { successCriteria: 'new', dataScope: 'src' },
  })).status, 400, 'Goal PATCH 一次只能改一個欄位');
  assert.strictEqual((await call('GET', `/api/goals/${goalId}`, { cookie: authzCookie.outsider })).status, 403);
  assert.strictEqual((await call('POST', `/api/goals/${goalId}/start`, { cookie: authzCookie.member })).status, 200);
  const startedActivity = await call('GET', `/api/goals/${goalId}/activity`, { cookie: authzCookie.member });
  assert.ok((startedActivity.json as { heartbeats: Array<{ phase: string }> }).heartbeats.some((heartbeat) => heartbeat.phase === 'owner_scoping'));
  assert.strictEqual((await call('POST', `/api/goals/${goalId}/worktrees`, {
    cookie, headers: { 'x-coordinator-token': 'test-coordinator-token' }, body: { targetRepo: registeredRepo, worktreePath: join(registeredRepo, '.worktrees', goalId) },
  })).status, 200);
  assert.strictEqual((await call('POST', `/api/goals/${goalId}/worktrees`, {
    cookie: authzCookie.member, body: { targetRepo: registeredRepo, worktreePath: '/forged' },
  })).status, 403);
  assert.strictEqual((await call('POST', `/api/goals/${goalId}/pause`, { cookie: authzCookie.member })).status, 202,
    '未合併 worktree 應排定暫停');
  const pauseScheduledList = await call('GET', `/api/workspaces/${wsA}/goals`, { cookie: authzCookie.member });
  assert.strictEqual((pauseScheduledList.json as Array<{ pause_requested: number }>)[0].pause_requested, 1);
  assert.strictEqual((await call('PATCH', `/api/goals/${goalId}/worktrees`, {
    cookie, headers: { 'x-coordinator-token': 'test-coordinator-token' }, body: { worktreePath: join(registeredRepo, '.worktrees', goalId) },
  })).status, 200);
  assert.strictEqual((await call('POST', `/api/goals/${goalId}/pause`, { cookie: authzCookie.member })).status, 200);
  assert.strictEqual((await call('POST', `/api/goals/${goalId}/resume`, { cookie: authzCookie.member })).status, 200);
  assert.strictEqual((await call('POST', `/api/goals/${goalId}/cancel`, { cookie: authzCookie.member })).status, 200);
  assert.strictEqual((await call('GET', `/api/goals/${goalId}/activity`, { cookie: authzCookie.member })).status, 200);

  const blockedGoalResponse = await call('POST', `/api/workspaces/${wsA}/goals`, {
    cookie: authzCookie.member,
    body: { projectId: goalProjectId, objective: 'Recover API', successCriteria: 'HTTP 200' },
  });
  const blockedGoalId = (blockedGoalResponse.json as { id: string }).id;
  assert.strictEqual((await call('POST', `/api/goals/${blockedGoalId}/start`, { cookie: authzCookie.member })).status, 200);
  blockGoal('owner', blockedGoalId, 'discussion failed', db);
  assert.strictEqual((await call('POST', `/api/goals/${blockedGoalId}/resume`, {
    cookie: authzCookie.agentMember, body: { changeDescription: 'Agent 作為人類解除' },
  })).status, 403, 'Agent 帳號不得解除 Blocked');
  assert.strictEqual((await call('POST', `/api/goals/${blockedGoalId}/resume`, { cookie: authzCookie.member })).status, 400,
    'Blocked 恢復缺少變更說明應回 400');
  assert.strictEqual((await call('POST', `/api/goals/${blockedGoalId}/resume`, {
    cookie: authzCookie.member, body: { changeDescription: '調整討論範圍' },
  })).status, 200);
  assert.strictEqual((await call('POST', `/api/goals/${blockedGoalId}/cancel`, { cookie: authzCookie.agentOwner })).status, 403,
    'Owner Agent 帳號不得走人類 cancel API');
  assert.strictEqual((await call('POST', `/api/goals/${blockedGoalId}/cancel`, { cookie: authzCookie.member })).status, 200);

  const workspaceAgents = await call('GET', `/api/workspaces/${wsA}/agents`, { cookie: authzCookie.member });
  assert.strictEqual(workspaceAgents.status, 200);
  assert.deepStrictEqual((workspaceAgents.json as Array<{ email: string }>).map((agent) => agent.email), [
    'user01@test.local', 'user02@test.local', 'user03@test.local',
    'user04@test.local', 'user05@test.local', 'user06@test.local',
  ], 'Agents API 固定列出六位全域 Agent');
  for (const agent of workspaceAgents.json as Array<Record<string, unknown>>) {
    for (const field of ['latest_preflight', 'latest_run', 'fallback_count', 'unknown_usage_count']) {
      assert.ok(field in agent, `Agents API 必須包含 ${field}`);
    }
  }
  assert.strictEqual(
    (await call('PATCH', `/api/workspaces/${wsA}/agents/owner`, {
      cookie: authzCookie.member, body: { status: 'paused' },
    })).status,
    403,
    'Member 不可管理 Agent route/status',
  );
  assert.strictEqual(
    (await call('PATCH', `/api/workspaces/${wsA}/agents/owner`, {
      cookie: authzCookie.admin, body: { status: 'paused' },
    })).status,
    403,
    '其他 Workspace 的 Admin 不可修改全域 Agent',
  );
  assert.strictEqual(
    (await call('PATCH', `/api/workspaces/${mainWorkspaceId}/agents/owner`, {
      cookie: authzCookie.admin, body: { status: 'paused' },
    })).status,
    200,
    '主協作工作區的人類 Admin 可管理 Agent',
  );

  // attachment 上傳走 raw bytes（非 JSON），需獨立的 helper。
  const uploadAttachment = async (cookie: string | undefined, taskId: string, filename: string, contentType: string, data: Buffer) => {
    let status = 0;
    let raw = '';
    const headers: Record<string, string> = { 'content-type': contentType, 'x-filename': encodeURIComponent(filename) };
    if (cookie) headers.cookie = cookie;
    const request = Object.assign(Readable.from([data]), {
      url: `/api/tasks/${taskId}/attachments`, method: 'POST', headers, socket: { remoteAddress: '127.0.0.1' },
    });
    const response = { writeHead: (code: number) => { status = code; }, end: (chunk?: unknown) => { raw = String(chunk ?? ''); } };
    await handle(request as never, response as never);
    return { status, json: raw ? JSON.parse(raw) : null };
  };

  // -- comment：匿名 401 --
  assert.strictEqual((await call('GET', `/api/tasks/${authzTaskId}/comments`)).status, 401, '匿名 GET comments 應 401');
  assert.strictEqual((await call('POST', `/api/tasks/${authzTaskId}/comments`, { body: { content: 'x' } })).status, 401, '匿名 POST comment 應 401');

  // -- comment：Viewer POST 403（角色不足）--
  assert.strictEqual(
    (await call('POST', `/api/tasks/${authzTaskId}/comments`, { cookie: authzCookie.viewer, body: { content: 'x' } })).status,
    403,
    'Viewer POST comment 應 403',
  );

  // -- comment：Commenter 自建與自改成功 --
  const created = await call('POST', `/api/tasks/${authzTaskId}/comments`, { cookie: authzCookie.commenterA, body: { content: '第一則留言' } });
  assert.strictEqual(created.status, 201, 'Commenter 建立留言應成功');
  const authzCommentId = (created.json as { id: string }).id;
  assert.strictEqual(
    (await call('PATCH', `/api/comments/${authzCommentId}`, { cookie: authzCookie.commenterA, body: { content: '編輯後' } })).status,
    200,
    'Commenter 編輯自己的留言應成功',
  );

  // -- comment：同 workspace 他人留言 PATCH 403 --
  assert.strictEqual(
    (await call('PATCH', `/api/comments/${authzCommentId}`, { cookie: authzCookie.commenterB, body: { content: '想改別人的' } })).status,
    403,
    '同 workspace 非作者 PATCH 應 403',
  );

  // -- comment：跨 workspace 讀寫 403 --
  assert.strictEqual((await call('GET', `/api/tasks/${authzTaskId}/comments`, { cookie: authzCookie.outsider })).status, 403, '跨 workspace 讀 comments 應 403');
  assert.strictEqual(
    (await call('POST', `/api/tasks/${authzTaskId}/comments`, { cookie: authzCookie.outsider, body: { content: 'x' } })).status,
    403,
    '跨 workspace 寫 comments 應 403',
  );

  // -- comment：空白／過長 content 400 --
  assert.strictEqual((await call('POST', `/api/tasks/${authzTaskId}/comments`, { cookie: authzCookie.commenterA, body: { content: '   ' } })).status, 400, '空白 content 應 400');
  assert.strictEqual(
    (await call('POST', `/api/tasks/${authzTaskId}/comments`, { cookie: authzCookie.commenterA, body: { content: 'x'.repeat(5001) } })).status,
    400,
    '過長 content 應 400',
  );

  // -- comment：DELETE 一律 405 --
  assert.strictEqual((await call('DELETE', `/api/comments/${authzCommentId}`, { cookie: authzCookie.commenterA })).status, 405, 'comment DELETE 應 405');

  // -- comment：輸出欄位不超出既有契約 --
  const commentList = await call('GET', `/api/tasks/${authzTaskId}/comments`, { cookie: authzCookie.commenterA });
  assert.strictEqual(commentList.status, 200);
  const allowedCommentFields = ['comment_id', 'task_id', 'user_id', 'content', 'created_at'].sort();
  for (const row of commentList.json as Record<string, unknown>[]) {
    assert.deepStrictEqual(Object.keys(row).sort(), allowedCommentFields, 'comment 輸出欄位不可超出既有契約');
  }

  // -- task：角色不足（Viewer PATCH）與跨 workspace（outsider GET）403 --
  assert.strictEqual(
    (await call('PATCH', `/api/tasks/${authzTaskId}`, { cookie: authzCookie.viewer, body: { title: 'x' } })).status,
    403,
    'Viewer PATCH task 應 403',
  );
  assert.strictEqual((await call('GET', `/api/tasks/${authzTaskId}`, { cookie: authzCookie.outsider })).status, 403, '跨 workspace GET task 應 403');
  // -- task：Commenter 修改非自己建立 task 的描述，屬 domain 層禁止動作（400，而非角色 403）--
  assert.strictEqual(
    (await call('PATCH', `/api/tasks/${authzTaskId}`, { cookie: authzCookie.commenterA, body: { description: '想改的描述' } })).status,
    400,
    'Commenter 改非自己建立 task 的描述應 400',
  );

  // -- member：角色不足（Viewer 邀請）與跨 workspace（outsider 讀列表）403 --
  assert.strictEqual(
    (await call('POST', `/api/workspaces/${wsA}/members`, { cookie: authzCookie.viewer, body: { email: 'authz-member@test.local', role: 'Member' } })).status,
    403,
    'Viewer 邀請成員應 403',
  );
  assert.strictEqual((await call('GET', `/api/workspaces/${wsA}/members`, { cookie: authzCookie.outsider })).status, 403, '跨 workspace 讀成員列表應 403');
  // -- member：輸出欄位不含 password_hash 等內部欄位 --
  const memberList = await call('GET', `/api/workspaces/${wsA}/members`, { cookie: authzCookie.member });
  assert.strictEqual(memberList.status, 200);
  const allowedMemberFields = ['user_id', 'role', 'joined_at', 'email', 'name'].sort();
  for (const row of memberList.json as Record<string, unknown>[]) {
    assert.deepStrictEqual(Object.keys(row).sort(), allowedMemberFields, 'member 輸出欄位不可含 password_hash 等內部欄位');
  }

  // -- attachment：角色不足（Viewer 上傳）403；Member 上傳成功後跨 workspace 讀 403 --
  assert.strictEqual(
    (await uploadAttachment(authzCookie.viewer, authzTaskId, 'x.txt', 'text/plain', Buffer.from('x'))).status,
    403,
    'Viewer 上傳附件應 403',
  );
  const uploaded = await uploadAttachment(authzCookie.member, authzTaskId, 'note.txt', 'text/plain', Buffer.from('hello'));
  assert.strictEqual(uploaded.status, 201, 'Member 上傳附件應成功');
  const authzAttachmentId = (uploaded.json as { id: string }).id;
  assert.strictEqual((await call('GET', `/api/attachments/${authzAttachmentId}`, { cookie: authzCookie.outsider })).status, 403, '跨 workspace 讀附件應 403');
  // -- attachment：輸出欄位 allowlist，不可外洩磁碟儲存名 stored_name --
  const attachmentList = await call('GET', `/api/tasks/${authzTaskId}/attachments`, { cookie: authzCookie.member });
  assert.strictEqual(attachmentList.status, 200);
  const allowedAttachmentFields = ['attachment_id', 'task_id', 'original_name', 'mime_type', 'size'].sort();
  for (const row of attachmentList.json as Record<string, unknown>[]) {
    assert.deepStrictEqual(Object.keys(row).sort(), allowedAttachmentFields, 'attachment 輸出欄位不可外洩 stored_name');
  }

  // ── CSP report-only（task 7186cf1f）：先觀察相容性，第一輪不 enforce ──
  {
    const { recordCspReport, getCspReportSummary } = await import('./server');

    let htmlHeaders: Record<string, unknown> = {};
    const htmlReq = { url: '/', method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const htmlRes = {
      writeHead: (_code: number, headers?: Record<string, unknown>) => { htmlHeaders = headers ?? {}; },
      end: () => {},
    };
    await handle(htmlReq as never, htmlRes as never);
    const cspValue = String(htmlHeaders['Content-Security-Policy-Report-Only'] ?? '');
    assert.match(cspValue, /script-src 'self'/, 'HTML 回應應帶 report-only CSP，script-src 限 self（對應現有同源 ESM）');
    assert.match(cspValue, /report-uri \/api\/csp-report/, 'CSP 須指向本專案的 report 收集端點');
    assert.ok(!('Content-Security-Policy' in htmlHeaders), '第一輪只做 report-only，不可誤植成 enforce 的 Content-Security-Policy');

    let apiHeaders: Record<string, unknown> = {};
    const apiRes = {
      writeHead: (_code: number, headers?: Record<string, unknown>) => { apiHeaders = headers ?? {}; },
      end: () => {},
    };
    await handle({ url: '/api/health', method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } } as never, apiRes as never);
    assert.ok(!('Content-Security-Policy-Report-Only' in apiHeaders), 'JSON API 回應不需要頁面用的 CSP header');

    const before = getCspReportSummary()['style-src-elem'] ?? 0;
    let reportStatus = 0;
    const reportBody = JSON.stringify({
      'csp-report': {
        'document-uri': 'http://localhost:3000/#/task/should-not-be-logged',
        'violated-directive': 'style-src-elem',
        'blocked-uri': 'inline',
      },
    });
    const reportReq = Object.assign(Readable.from([Buffer.from(reportBody)]), {
      url: '/api/csp-report', method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' },
    });
    const reportRes = { writeHead: (code: number) => { reportStatus = code; }, end: () => {} };
    await handle(reportReq as never, reportRes as never);
    assert.strictEqual(reportStatus, 204, 'CSP report 端點應回 204');
    assert.strictEqual(getCspReportSummary()['style-src-elem'], before + 1, '應依 violated-directive 彙總計數');
    assert.strictEqual(recordCspReport({ 'csp-report': { 'blocked-uri': 'http://localhost:3000/#/secret' } }), 'unknown', '缺 directive 欄位時歸為 unknown，不得改記錄 blocked-uri 等可能含識別資訊的欄位');

    // 無法解析的 report body 不可讓伺服器丟未捕捉例外
    let badStatus = 0;
    const badReq = Object.assign(Readable.from([Buffer.from('not json{{{')]), {
      url: '/api/csp-report', method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' },
    });
    const badRes = { writeHead: (code: number) => { badStatus = code; }, end: () => {} };
    await handle(badReq as never, badRes as never);
    assert.strictEqual(badStatus, 204, '無法解析的 report body 仍應回 204');
  }

  db.close();
  rmSync(dataDir, { recursive: true, force: true });
  console.log('server.test.ts OK');
})().catch((e) => { console.error(e); process.exit(1); });
