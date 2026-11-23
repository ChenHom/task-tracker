import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

// 被邀請者（尚未 join、無任何角色）要能經 HTTP 看到並接受自己的邀請；
// 同時不得看到別人的邀請、不得 join 沒邀請自己的 workspace，join 前後跨 workspace 權限照舊。
const dataDir = mkdtempSync(join(tmpdir(), 'task-tracker-invitation-http-test-'));
process.env.TASK_TRACKER_DATA_DIR = dataDir;
process.env.TASK_TRACKER_REPO_REGISTRY_PATH = join(dataDir, 'repos.json');
writeFileSync(process.env.TASK_TRACKER_REPO_REGISTRY_PATH, '{}');

void (async () => {
  try {
    const { handle } = await import('./server');
    const { db } = await import('./db');
    const { createSession } = await import('./auth');
    const { registerWorkspaceProjections } = await import('./workspace');
    const { registerMemberProjections, inviteMember, removeMember } = await import('./member');
    const { archiveWorkspace } = await import('./workspace');
    registerWorkspaceProjections();
    registerMemberProjections();

    for (const id of ['creator', 'invitee', 'outsider', 'legacy']) {
      db.prepare('INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)').run(id, `${id}@test.local`, id, 'hash');
    }

    const request = async (method: string, url: string, userId: string | null, body?: object) => {
      let status = 0;
      let text = '';
      const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
        url,
        method,
        headers: userId ? { cookie: `session=${createSession(userId)}` } : {},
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

    type Item = { notification_id: string; snippet: string; created_at: string; read_at: string | null; invitation_workspace_id?: string };
    type Page = { items: Item[]; page: number; totalCount: number; totalPages: number; unreadTotal: number };
    const notifPage = async (userId: string, page = 1, pageSize = 100, filter = 'all') =>
      (await request('GET', `/api/notifications?page=${page}&pageSize=${pageSize}&filter=${filter}`, userId)).json as Page;
    const invitesOf = async (userId: string) => (await notifPage(userId)).items.filter((i) => i.invitation_workspace_id);

    const created = await request('POST', '/api/workspaces', 'creator', { name: '邀請工作區' });
    assert.strictEqual(created.status, 201);
    const invitedWs = created.json.id as string;
    const otherWs = (await request('POST', '/api/workspaces', 'creator', { name: '沒邀請的工作區' })).json.id as string;
    const invite = await request('POST', `/api/workspaces/${invitedWs}/members`, 'creator', { email: 'invitee@test.local', role: 'Admin' });
    assert.strictEqual(invite.status, 201);

    // 根因重現：只有 member.invited 時，工作區列表與看板都拿不到
    assert.deepStrictEqual((await request('GET', '/api/workspaces', 'invitee')).json, [], '未 join 不應出現在工作區列表');
    assert.strictEqual((await request('GET', `/api/workspaces/${invitedWs}/tasks`, 'invitee')).status, 403, '未 join 不得讀看板');

    // 新邀請出現在通知分頁列表，算未讀；其他人看不到
    assert.strictEqual((await request('GET', '/api/notifications?page=1', null)).status, 401, '未登入不得讀通知');
    const inviteePage = await notifPage('invitee');
    assert.deepStrictEqual(
      inviteePage.items.map((i) => [i.notification_id, i.invitation_workspace_id, i.read_at, i.snippet]),
      [[`invite:${invitedWs}`, invitedWs, null, '工作區邀請：邀請你以 Admin 身分加入「邀請工作區」']],
      '被邀請者的通知列表應有該邀請',
    );
    assert.match(inviteePage.items[0].created_at, /^\d{4}-\d\d-\d\dT/, '邀請時間作為通知時間');
    assert.deepStrictEqual([inviteePage.totalCount, inviteePage.unreadTotal], [1, 1], '邀請計入總數與未讀');
    assert.deepStrictEqual((await notifPage('outsider')).items, [], '不得看到別人的邀請');
    assert.deepStrictEqual((await request('GET', '/api/notifications', 'invitee')).json, [], '不分頁舊版陣列（sim 巡檢契約）不含邀請');
    assert.strictEqual(
      (await request('POST', `/api/notifications/${encodeURIComponent(`invite:${invitedWs}`)}/read`, 'invitee')).status,
      400,
      '邀請不是通知列，不可標已讀',
    );

    assert.strictEqual((await request('POST', `/api/workspaces/${invitedWs}/members/join`, 'outsider')).status, 400, '沒被邀請不得代替接受');
    assert.strictEqual((await request('POST', `/api/workspaces/${otherWs}/members/join`, 'invitee')).status, 400, '不得 join 沒邀請自己的 workspace');

    assert.strictEqual((await request('POST', `/api/workspaces/${invitedWs}/members/join`, 'invitee')).status, 200);
    const afterJoin = await notifPage('invitee');
    assert.deepStrictEqual([afterJoin.items, afterJoin.totalCount, afterJoin.unreadTotal], [[], 0, 0], '接受後邀請消失、未讀歸零');
    assert.deepStrictEqual(
      ((await request('GET', '/api/workspaces', 'invitee')).json as Array<{ workspace_id: string }>).map((w) => w.workspace_id),
      [invitedWs],
      '接受後只多出被邀請的 workspace',
    );
    assert.strictEqual((await request('GET', `/api/workspaces/${invitedWs}/tasks`, 'invitee')).status, 200, '接受後可讀看板');
    assert.strictEqual((await request('GET', `/api/workspaces/${otherWs}/tasks`, 'invitee')).status, 403, '其他 workspace 仍不可讀');
    const members = (await request('GET', `/api/workspaces/${invitedWs}/members`, 'invitee')).json as Array<{ user_id: string; role: string }>;
    assert.strictEqual(members.find((m) => m.user_id === 'invitee')?.role, 'Admin', 'join 後角色等於邀請時指定的角色');
    assert.strictEqual((await request('GET', `/api/workspaces/${otherWs}/members`, 'invitee')).status, 403, '其他 workspace 成員列表仍不可讀');

    // 既有舊邀請：與正式資料同形、早於本功能就寫進 event_store 的 member.invited（無任何通知列），
    // 依邀請時間與一般通知一起排序；每種 pageSize 下翻完所有頁，邀請都只出現一次。
    const legacyWs = (await request('POST', '/api/workspaces', 'creator', { name: '舊邀請工作區' })).json.id as string;
    db.prepare(
      `INSERT INTO event_store (aggregate_type, aggregate_id, aggregate_version, event_type, payload_json, metadata_json, occurred_at)
       VALUES ('Member', ?, 1, 'member.invited', ?, '{}', '2026-11-02T07:21:13.150Z')`,
    ).run(`${legacyWs}:legacy`, JSON.stringify({ workspaceId: legacyWs, userId: 'legacy', role: 'Admin' }));
    const addNotification = (id: string, createdAt: string, readAt: string | null) =>
      db.prepare(
        `INSERT INTO notifications_read_model (notification_id, recipient_id, source_task_id, source_goal_id, source_comment_id, snippet, created_at, read_at)
         VALUES (?, 'legacy', 't', NULL, 'c', ?, ?, ?)`,
      ).run(id, id, createdAt, readAt);
    addNotification('n-newer', '2026-11-03T00:00:00.000Z', null);
    addNotification('n-read', '2026-11-02T08:00:00.000Z', new Date().toISOString());
    addNotification('n-older', '2026-11-01T00:00:00.000Z', null);
    const legacyInvite = `invite:${legacyWs}`;
    const expectedOrder = ['n-newer', 'n-read', legacyInvite, 'n-older'];
    for (const pageSize of [1, 2, 3, 4]) {
      const first = await notifPage('legacy', 1, pageSize);
      const ids: string[] = [];
      for (let p = 1; p <= first.totalPages; p++) ids.push(...(await notifPage('legacy', p, pageSize)).items.map((i) => i.notification_id));
      assert.deepStrictEqual(ids, expectedOrder, `pageSize=${pageSize} 翻完所有頁應依時間排序且邀請只出現一次`);
      assert.deepStrictEqual([first.totalCount, first.unreadTotal], [4, 3], '邀請計入總數與未讀（不受分頁影響）');
    }
    assert.deepStrictEqual(
      (await notifPage('legacy', 1, 100, 'unread')).items.map((i) => i.notification_id),
      ['n-newer', legacyInvite, 'n-older'],
      '「未讀」篩選包含邀請',
    );
    const readOnly = await notifPage('legacy', 1, 100, 'read');
    assert.deepStrictEqual(
      [readOnly.items.map((i) => i.notification_id), readOnly.totalCount, readOnly.unreadTotal],
      [['n-read'], 1, 3],
      '「已讀」篩選不含邀請，但未讀總數仍計入',
    );
    assert.strictEqual((await request('POST', `/api/workspaces/${legacyWs}/members/join`, 'legacy')).status, 200, '舊邀請可接受');
    assert.strictEqual((await request('GET', `/api/workspaces/${legacyWs}/tasks`, 'legacy')).status, 200, '接受舊邀請後可讀看板');
    const legacyAfter = await notifPage('legacy', 1, 2);
    assert.deepStrictEqual(
      [legacyAfter.items.map((i) => i.notification_id), legacyAfter.totalCount, legacyAfter.totalPages, legacyAfter.unreadTotal],
      [['n-newer', 'n-read'], 3, 2, 2],
      '接受後邀請從列表、總數、分頁與未讀中移除',
    );

    // 失效邀請：撤回、或工作區封存後，不出現在通知列表，舊畫面按下接受也必須失敗
    const revokedWs = (await request('POST', '/api/workspaces', 'creator', { name: '撤回邀請' })).json.id as string;
    inviteMember('creator', revokedWs, 'outsider', 'Member');
    removeMember('creator', revokedWs, 'outsider');
    const archivedWs = (await request('POST', '/api/workspaces', 'creator', { name: '封存工作區' })).json.id as string;
    inviteMember('creator', archivedWs, 'outsider', 'Member');
    archiveWorkspace('creator', archivedWs);
    const outsiderPage = await notifPage('outsider');
    assert.deepStrictEqual([outsiderPage.items, outsiderPage.unreadTotal], [[], 0], '撤回與封存的邀請不得出現，也不計未讀');
    assert.strictEqual((await request('POST', `/api/workspaces/${revokedWs}/members/join`, 'outsider')).status, 400, '撤回的邀請不可接受');
    assert.strictEqual((await request('POST', `/api/workspaces/${archivedWs}/members/join`, 'outsider')).status, 400, '封存工作區的邀請不可接受');
    assert.strictEqual((await request('GET', `/api/workspaces/${archivedWs}/tasks`, 'outsider')).status, 403, '封存工作區仍不可讀');

    // 撤回後重新邀請：同一 workspace 只列一筆，內容為最新邀請
    inviteMember('creator', revokedWs, 'outsider', 'Commenter');
    assert.deepStrictEqual(
      (await invitesOf('outsider')).map((i) => [i.invitation_workspace_id, i.snippet]),
      [[revokedWs, '工作區邀請：邀請你以 Commenter 身分加入「撤回邀請」']],
      '重新邀請只列一筆且為最新角色',
    );

    console.log('invitationHttp.test.ts OK');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error('invitationHttp.test.ts FAILED:', error);
  process.exit(1);
});
