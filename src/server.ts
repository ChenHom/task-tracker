import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { db } from './db';
import { resolveSafePath } from './staticPath';
import { runWithRequestContext } from './requestContext';
import {
  attemptLogin,
  createSession,
  destroySession,
  parseCookies,
  sessionCookie,
  clearSessionCookie,
  requireAuth,
  createPasswordResetToken,
  resetPassword,
  getUserIdByEmail,
  cleanupExpiredSessions,
  searchUserEmails,
  SESSION_COOKIE,
} from './auth';
import { CommandError, ConflictError } from './eventStore';
import { createWorkspace, renameWorkspace, listWorkspaces, archiveWorkspace, deleteWorkspace, getWorkspaceStatus, registerWorkspaceProjections } from './workspace';
import {
  registerMemberProjections,
  requirePermission,
  inviteMember,
  joinWorkspace,
  changeMemberRole,
  removeMember,
  getMemberRole,
  listMembers,
  autoAddObserver,
  ACCESS_ROLE,
} from './member';
import {
  createTask,
  applyTaskPatch,
  archiveTask,
  deleteTask,
  moveTask,
  listTasks,
  getTask,
  getTaskWorkspaceId,
  registerTaskProjections,
  type CreateTaskInput,
} from './task';
import {
  archiveProject,
  createProject,
  deleteProject,
  getProject,
  getProjectWorkspaceId,
  listProjects,
  markGoalWorktreeIntegrated,
  registerGoalWorktree,
  setGoalWorktreeDirty,
  updateProject,
  type ProjectInput,
} from './project';
import { loadRepoRegistry } from './repoRegistry';
import { createComment, listComments, updateComment, getCommentContext } from './comment';
import { registerNotificationProjections, listNotifications, listNotificationsPage, markNotificationRead } from './notification';
import { createAttachment, listAttachments, readAttachment, deleteAttachment, getAttachmentContext, attachmentMaxBytes, contentDispositionHeader } from './attachment';
import { searchWorkspace } from './search';
import { getAggregateWorkspace, getAuditTrail } from './audit';
import { createRateLimiter } from './rateLimit';
import { clientIp } from './clientIp';
import { syncMainWorkspace, syncMainWorkspaceUser } from './mainWorkspace';
import { getQuotaSnapshot } from './quota';
import {
  cancelGoal,
  createGoal,
  getGoal,
  getGoalWorkspaceId,
  isGoalSafeCheckpoint,
  listGoals,
  pauseGoal,
  registerGoalProjections,
  resumeGoal,
  reviseGoal,
  reviseGoalDataScope,
  startDiscussion,
} from './goal';
import { MAIN_WORKSPACE_ID } from './mainWorkspacePolicy';
import { getProfile, isWorkspaceArchiveManager } from './profile';
import { getAgent, listWorkspaceAgents, listWorkspaceAgentSummaries, syncAgents, updateAgent } from './agent';
import { enqueueHeartbeat, finishRun, getRun, listContributions, listGoalRuns, listHeartbeats, listParticipations, markRunRunning, prepareRun } from './goalRun';
import { listDeliveryEvidence, recordDeliveryEvidence } from './deliveryEvidence';
import { getGoalSynthesis } from './goalOrchestrator';

// 登入 rate limit：每 IP 15 分鐘最多 10 次失敗（成功清零），擋密碼暴力破解。
const loginLimiter = createRateLimiter(15 * 60 * 1000, 10);
// 忘記密碼 rate limit：同樣每 IP 15 分鐘最多 10 次，擋惡意大量發信/枚舉。
const forgotPasswordLimiter = createRateLimiter(15 * 60 * 1000, 10);
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

function goalPauseSafeCheckpoint(goalId: string): boolean {
  const statePath = process.env.TASK_TRACKER_COORDINATOR_DB_PATH
    ?? join(__dirname, '..', 'sim-logs', 'production-coordinator.db');
  if (!existsSync(statePath)) return isGoalSafeCheckpoint(goalId);
  let coordinatorDb: DatabaseSync | undefined;
  try {
    coordinatorDb = new DatabaseSync(statePath, { readOnly: true });
    return isGoalSafeCheckpoint(goalId, db, coordinatorDb);
  } catch {
    return false;
  } finally {
    coordinatorDb?.close();
  }
}


// CSRF：mutating 請求若帶 Origin，必須同源。無 Origin（curl/API client）放行——SameSite=Strict cookie 是主防線。
// 啟動時讀一次部署中的 git rev，供 /api/health readback 與 owner live 驗收比對
const GIT_REV = (() => {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(__dirname, '..') }).toString().trim();
  } catch {
    return 'unknown';
  }
})();

function isCsrfSafe(req: IncomingMessage): boolean {
  const m = req.method ?? 'GET';
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function hasCoordinatorToken(req: IncomingMessage): boolean {
  const expected = process.env.TASK_TRACKER_COORDINATOR_TOKEN;
  const supplied = req.headers['x-coordinator-token'];
  if (!expected || typeof supplied !== 'string') return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

function requireCoordinatorToken(req: IncomingMessage, res: ServerResponse): boolean {
  if (hasCoordinatorToken(req)) return true;
  res.writeHead(403, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'coordinator credential required' }));
  return false;
}

function requireHumanGoalActor(userId: string, res: ServerResponse): boolean {
  if (!db.prepare('SELECT 1 FROM agents WHERE user_id = ?').get(userId)) return true;
  res.writeHead(403, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Agent 帳號不得執行人類 Goal 操作' }));
  return false;
}

function syncMainWorkspaceSafely(userId?: string): void {
  try {
    if (userId) syncMainWorkspaceUser(userId);
    else syncMainWorkspace();
  } catch (error) {
    console.error('[main-workspace] sync failed:', error);
  }
}

// 統一把 command 錯誤映射成 HTTP：CommandError → 400，其餘 → 500。
function sendCommandError(res: ServerResponse, e: unknown): void {
  let status = 500;
  let message = '內部錯誤';
  if (e instanceof ConflictError) {
    status = 409;
    message = e.message;
  } else if (e instanceof CommandError) {
    status = 400;
    message = e.message;
  }
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: message }));
}

const PUBLIC_DIR = join(__dirname, '../public');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

// CSP report-only（task 7186cf1f 第一輪）：只觀察、不 enforce、不擋任何請求。
// script-src 'self' 對應現有同源 ESM（public/index.html 只有一個 <script type=module src="app.js">，無 inline script/eval）。
// style-src 需 unsafe-inline + fonts.googleapis.com：repo 內大量以 el() 動態設定 style 屬性、HTML 亦有 style="" 靜態屬性，
// global.css 又 @import Google Fonts；如實放寬並記錄成已知落差（見 docs/frontend/dom-sink-inventory.md），不擅自改前端行為。
// ponytail: CSP 不能取代既有 MIME／filename／權限驗證，零違規也不代表沒有 XSS，僅是可觀察的相容性訊號。
const CSP_REPORT_ONLY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  'report-uri /api/csp-report',
].join('; ');

// 只彙總 violated-directive 計數；不留存 blocked-uri／document-uri／source-file 等可能含頁面內容或識別資訊的欄位。
const cspReportDirectiveCounts = new Map<string, number>();
export function recordCspReport(raw: unknown): string {
  const body = (raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['csp-report'] ?? raw : {}) as Record<
    string,
    unknown
  >;
  const directiveField = body['effective-directive'] ?? body['violated-directive'];
  const directive = typeof directiveField === 'string' && directiveField.trim() ? directiveField.trim().slice(0, 40) : 'unknown';
  cspReportDirectiveCounts.set(directive, (cspReportDirectiveCounts.get(directive) ?? 0) + 1);
  return directive;
}
export function getCspReportSummary(): Record<string, number> {
  return Object.fromEntries(cspReportDirectiveCounts);
}

// ponytail: body 上限 1MB，擋掉超大 payload；真要調大等有需求再說。
async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new Error('payload too large');
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

export function taskPatchRole(body: Record<string, unknown>): 'Commenter' | 'Member' {
  return Object.keys(body).length === 1 && 'description' in body ? 'Commenter' : 'Member';
}

// 讀原始位元組（attachment 上傳）。超過上限丟錯 → 413。
// ponytail: 用 raw body + X-Filename header，避開自刻 multipart parser；正式環境改用表單/multipart。
async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) throw new Error('payload too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isCsrfSafe(req)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'CSRF 檢查失敗（Origin 不符）' }));
    return;
  }

  if (req.url === '/api/health') {
    const row = db.prepare('SELECT 1 AS ok').get() as { ok: number };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', db: row.ok === 1, rev: GIT_REV }));
    return;
  }

  if (req.url === '/api/config' && req.method === 'GET') {
    const profile = getProfile();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      profile: profile.name,
      mainWorkspaceId: MAIN_WORKSPACE_ID,
      mainOwnerEmail: profile.mainOwnerEmail,
      adminEmail: profile.adminEmail,
      loginHint: profile.loginHint,
    }));
    return;
  }

  // ── CSP report-only 收集端點：無需登入（瀏覽器自動送出）。只彙總 directive 計數，見 recordCspReport 註解。──
  if (req.url === '/api/csp-report' && req.method === 'POST') {
    const raw = await readBody(req, 50_000).catch(() => null);
    if (raw && raw.length > 0) {
      try {
        const directive = recordCspReport(JSON.parse(raw.toString('utf8')));
        console.log(`[csp-report-only] violated-directive=${directive}`);
      } catch {
        // 無法解析的 report body：忽略，且不記錄原始內容
      }
    }
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.url === '/api/auth/login' && req.method === 'POST') {
    const ip = clientIp(req.headers, req.socket.remoteAddress, TRUST_PROXY) ?? 'unknown';
    if (!loginLimiter.check(ip)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '登入嘗試過於頻繁，請稍後再試' }));
      return;
    }
    const body = (await readJson(req).catch(() => null)) as { email?: unknown; password?: unknown } | null;
    if (!body || typeof body.email !== 'string' || typeof body.password !== 'string') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'email 與 password 為必填' }));
      return;
    }
    const userId = attemptLogin(body.email, body.password, ip, req.headers['user-agent'] ?? null);
    if (!userId) {
      loginLimiter.fail(ip);
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '帳號或密碼錯誤' })); // 不透露 email 是否存在
      return;
    }
    loginLimiter.reset(ip); // 成功清零失敗計數
    // session fixation 防護：廢棄登入前的舊 session，認證後一律用全新 id。
    const oldToken = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (oldToken) destroySession(oldToken);
    syncMainWorkspaceSafely(userId);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': sessionCookie(createSession(userId)) });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.url === '/api/auth/logout' && req.method === 'POST') {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) destroySession(token);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': clearSessionCookie() });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.url === '/api/auth/me' && req.method === 'GET') {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const user = db.prepare('SELECT id, email, name FROM users WHERE id = ?').get(userId) as { id: string; email: string; name: string };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(user));
    return;
  }

  if (req.url === '/api/auth/forgot-password' && req.method === 'POST') {
    const ip = clientIp(req.headers, req.socket.remoteAddress, TRUST_PROXY) ?? 'unknown';
    if (!forgotPasswordLimiter.check(ip)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '請求過於頻繁，請稍後再試' }));
      return;
    }
    const body = (await readJson(req).catch(() => null)) as { email?: unknown } | null;
    if (!body || typeof body.email !== 'string') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'email 為必填' }));
      return;
    }
    forgotPasswordLimiter.fail(ip);
    const token = createPasswordResetToken(body.email);
    if (token) {
      // ponytail: 假寄信，印到 console 當作「已寄出」。之後接真實信箱服務只要換掉這一行呼叫。
      console.log(`[忘記密碼] reset link: http://localhost:3000/#/reset-password?token=${token}`);
    }
    // 不論 email 是否存在都回同一句訊息，避免帳號枚舉。
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, message: '若該 email 已註冊，重設連結已寄出' }));
    return;
  }

  if (req.url === '/api/auth/reset-password' && req.method === 'POST') {
    const body = (await readJson(req).catch(() => null)) as { token?: unknown; password?: unknown } | null;
    try {
      if (!body || typeof body.token !== 'string' || !body.token || typeof body.password !== 'string' || !body.password) {
        throw new CommandError('token 與 password 為必填');
      }
      const ok = resetPassword(body.token, body.password);
      if (!ok) throw new CommandError('重設連結無效或過期');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // GET /api/users/search?q=...
  const userSearchMatch = req.url?.match(/^\/api\/users\/search\?(.*)$/);
  if (userSearchMatch && req.method === 'GET') {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const params = new URLSearchParams(userSearchMatch[1]);
    const q = params.get('q') || '';
    const emails = searchUserEmails(q);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(emails));
    return;
  }

  if (req.url === '/api/quota' && req.method === 'GET') {
    const userId = requireAuth(req, res);
    if (!userId) return;
    try {
      const snapshot = await getQuotaSnapshot();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(snapshot.providers));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  if (req.url === '/api/workspaces') {
    const userId = requireAuth(req, res);
    if (!userId) return; // requireAuth 已寫 401

    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(listWorkspaces(userId)));
      return;
    }
    if (req.method === 'POST') {
      if (getAgent(userId)?.role === 'owner') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Owner Agent 帳號不得建立 Workspace' }));
        return;
      }
      const body = (await readJson(req).catch(() => null)) as { name?: unknown } | null;
      try {
        const id = createWorkspace(userId, body?.name);
        autoAddObserver(userId, id); // user01 建立的 workspace 自動把老闆 user09 加成成員
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
      } catch (e) {
        const status = e instanceof CommandError ? 400 : 500;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e instanceof CommandError ? e.message : '內部錯誤' }));
      }
      return;
    }
  }

  // PATCH /api/workspaces/:id —— 改名，需該 workspace 的 Admin 以上（demo requirePermission）。
  const patchMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)$/);
  if (patchMatch && req.method === 'PATCH') {
    const workspaceId = patchMatch[1];
    const userId = requirePermission(req, res, workspaceId, 'Admin');
    if (!userId) return; // requirePermission 已寫 401/403
    const body = (await readJson(req).catch(() => null)) as { name?: unknown } | null;
    try {
      renameWorkspace(userId, workspaceId, body?.name);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      const status = e instanceof CommandError ? 400 : 500;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e instanceof CommandError ? e.message : '內部錯誤' }));
    }
    return;
  }

  // POST /api/workspaces/:id/archive —— 封存，需該 workspace 的 Admin 以上。
  const wsArchiveMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/archive$/);
  if (wsArchiveMatch && req.method === 'POST') {
    const workspaceId = wsArchiveMatch[1];
    const userId = requirePermission(req, res, workspaceId, 'Admin');
    if (!userId) return;
    try {
      const userRow = db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string } | undefined;
      const userEmail = userRow?.email.trim().toLowerCase();
      if (!isWorkspaceArchiveManager(userEmail)) {
        const profile = getProfile();
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `權限不足：只有特定系統管理員 (${profile.mainOwnerEmail}, ${profile.adminEmail}) 能夠封存工作區` }));
        return;
      }
      archiveWorkspace(userId, workspaceId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // POST /api/workspaces/:id/delete —— 刪除，需該 workspace 的 Admin 以上。
  const wsDeleteMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/delete$/);
  if (wsDeleteMatch && req.method === 'POST') {
    const workspaceId = wsDeleteMatch[1];
    const userId = requirePermission(req, res, workspaceId, 'Admin');
    if (!userId) return;
    try {
      deleteWorkspace(userId, workspaceId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // ── Member API（邀請/列表 需 Admin+；邀請對象只能是既有帳號，email 查 users）────
  const wsMembersMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/members$/);
  if (wsMembersMatch) {
    const workspaceId = wsMembersMatch[1];
    if (req.method === 'GET') {
      const userId = requirePermission(req, res, workspaceId, 'Viewer');
      if (!userId) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(listMembers(workspaceId)));
      return;
    }
    if (req.method === 'POST') {
      const userId = requirePermission(req, res, workspaceId, 'Admin');
      if (!userId) return;
      const body = (await readJson(req).catch(() => null)) as { email?: unknown; role?: unknown } | null;
      try {
        if (!body || typeof body.email !== 'string' || !body.email) throw new CommandError('email 為必填');
        const targetUserId = getUserIdByEmail(body.email);
        // 內部管理動作（邀請已知帳號），不是公開的忘記密碼流程，沒有帳號枚舉疑慮：查不到就直接說清楚。
        if (!targetUserId) throw new CommandError('找不到該 email 對應的使用者');
        inviteMember(userId, workspaceId, targetUserId, body.role);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        sendCommandError(res, e);
      }
      return;
    }
  }

  // POST /api/workspaces/:id/members/join —— 只要求已登入；joinWorkspace 自己會驗證
  // 「有沒有待接受的邀請」，被邀請者本來就還沒有任何角色，不能用 requirePermission。
  const joinMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/members\/join$/);
  if (joinMatch && req.method === 'POST') {
    const workspaceId = joinMatch[1];
    const userId = requireAuth(req, res);
    if (!userId) return;
    try {
      // 封存／刪除後殘留的邀請視為失效：清單不列，舊畫面上的按鈕也不能接受。
      if (getWorkspaceStatus(workspaceId) !== 'active') throw new CommandError('工作區已封存或不存在，邀請已失效');
      joinWorkspace(userId, workspaceId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // PATCH/DELETE /api/workspaces/:id/members/:userId —— 改角色/移除單一成員，需 Admin+。
  // 只吃 PATCH/DELETE：POST .../members/join 才不會被這條路由吃掉，會落到上面那條專用路由。
  // IDOR 防呆：先確認 :userId 真的是該 workspace 的 active 成員，不是就 404（不透露其他資訊）。
  const memberMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/members\/([^/?]+)$/);
  if (memberMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
    const workspaceId = memberMatch[1];
    const targetUserId = memberMatch[2];
    const userId = requirePermission(req, res, workspaceId, 'Admin');
    if (!userId) return;
    if (getMemberRole(workspaceId, targetUserId) === null) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '該使用者不是這個 workspace 的成員' }));
      return;
    }
    try {
      if (req.method === 'DELETE') {
        removeMember(userId, workspaceId, targetUserId);
      } else {
        const body = (await readJson(req).catch(() => null)) as { role?: unknown } | null;
        changeMemberRole(userId, workspaceId, targetUserId, body?.role);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // ── Task API（全部透過 command，read model 只讀）─────────────────
  // 列表 / 建立：scoped 在 workspace 底下，權限查該 workspace。
  const wsTasksMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/tasks$/);
  if (wsTasksMatch) {
    const workspaceId = wsTasksMatch[1];
    if (req.method === 'GET') {
      const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.read);
      if (!userId) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(listTasks(workspaceId)));
      return;
    }
    if (req.method === 'POST') {
      const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.createTask);
      if (!userId) return;
      const body = (await readJson(req).catch(() => null)) as CreateTaskInput | null;
      try {
        const id = createTask(userId, workspaceId, body ?? {});
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
      } catch (e) {
        sendCommandError(res, e);
      }
      return;
    }
  }

  const taskDeliveryMatch = req.url?.match(/^\/api\/tasks\/([^/?]+)\/delivery-evidence$/);
  if (taskDeliveryMatch && (req.method === 'GET' || req.method === 'POST')) {
    const taskId = taskDeliveryMatch[1];
    const workspaceId = getTaskWorkspaceId(taskId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'task 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, req.method === 'GET' ? ACCESS_ROLE.read : 'Admin');
    if (!userId) return;
    if (req.method === 'POST' && !requireCoordinatorToken(req, res)) return;
    try {
      if (req.method === 'POST') {
        const body = (await readJson(req).catch(() => null)) as Record<string, unknown> | null;
        recordDeliveryEvidence(taskId, { kind: body?.kind, ref: body?.ref, detail: body?.detail });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(listDeliveryEvidence(taskId)));
      }
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // 單一 task 操作：先查資源歸屬的 workspace 再驗權限（資源同 workspace 檢查 → 跨 workspace 403/404）。
  const taskMatch = req.url?.match(/^\/api\/tasks\/([^/?]+)$/);
  if (taskMatch && (req.method === 'GET' || req.method === 'PATCH' || req.method === 'DELETE')) {
    const taskId = taskMatch[1];
    const workspaceId = getTaskWorkspaceId(taskId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'task 不存在' }));
      return;
    }
    if (req.method === 'PATCH' && !requireAuth(req, res)) return;
    const parsed = req.method === 'PATCH' ? await readJson(req).catch(() => null) : null;
    const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
    const taskRole = req.method === 'GET'
      ? ACCESS_ROLE.read
      : req.method === 'PATCH'
        ? taskPatchRole(body)
        : ACCESS_ROLE.mutateTask;
    const userId = requirePermission(req, res, workspaceId, taskRole);
    if (!userId) return;
    try {
      if (req.method === 'GET') {
        const task = getTask(taskId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(task));
      } else if (req.method === 'DELETE') {
        deleteTask(userId, taskId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else {
        applyTaskPatch(userId, taskId, body);
        if (body.status === 'Done') {
          const task = getTask(taskId);
          const goal = task?.goal_id ? getGoal(task.goal_id) : null;
          if (goal && goal.status === 'Executing') {
            const unfinished = listTasks(goal.workspace_id).some((candidate) => candidate.goal_id === goal.goal_id && candidate.status !== 'Done' && candidate.status !== 'Archived');
            if (!unfinished) enqueueHeartbeat({ scopeId: goal.goal_id, goalId: goal.goal_id, phase: 'verifying', agentId: goal.owner_agent_id, revision: goal.revision, triggerRef: 'phase' });
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  const archiveMatch = req.url?.match(/^\/api\/tasks\/([^/?]+)\/archive$/);
  if (archiveMatch && req.method === 'POST') {
    const taskId = archiveMatch[1];
    const workspaceId = getTaskWorkspaceId(taskId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'task 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.mutateTask);
    if (!userId) return;
    if (getTask(taskId)?.goal_id && !requireHumanGoalActor(userId, res)) return;
    try {
      archiveTask(userId, taskId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  const moveMatch = req.url?.match(/^\/api\/tasks\/([^/?]+)\/move$/);
  if (moveMatch && req.method === 'POST') {
    const taskId = moveMatch[1];
    const workspaceId = getTaskWorkspaceId(taskId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'task 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.mutateTask);
    if (!userId) return;
    const body = (await readJson(req).catch(() => null)) as { targetWorkspaceId?: unknown } | null;
    try {
      if (!body || typeof body.targetWorkspaceId !== 'string' || !body.targetWorkspaceId.trim()) {
        throw new CommandError('targetWorkspaceId 為必填');
      }
      const result = moveTask(userId, taskId, body.targetWorkspaceId.trim());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.invitedAssignee ? { ok: true, message: '已對 assignee 發邀請，待其接受' } : { ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  if (req.url?.match(/^\/api\/notifications(\?|$)/) && req.method === 'GET') {
    const userId = requireAuth(req, res);
    if (!userId) return;
    const params = new URL(req.url, 'http://localhost').searchParams;
    const page = params.get('page');
    if (page === null) {
      try {
        const body = JSON.stringify(listNotifications(userId, db, params.get('filter')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
      } catch (e) {
        sendCommandError(res, e);
      }
      return;
    }
    try {
      // 先算完再送 header：writeHead 若排在前面，非法頁碼會變成「已送出 200 才想改 400」
      const body = JSON.stringify(listNotificationsPage(userId, page, params.get('pageSize'), db, params.get('filter')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  const notificationReadMatch = req.url?.match(/^\/api\/notifications\/([^/?]+)\/read$/);
  if (notificationReadMatch && req.method === 'POST') {
    const userId = requireAuth(req, res);
    if (!userId) return;
    try {
      markNotificationRead(userId, notificationReadMatch[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }
  // ── Project API（傳統 CRUD，不走 ES）───────────────────────────
  const wsRepositoriesMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/repositories$/);
  if (wsRepositoriesMatch && req.method === 'GET') {
    const workspaceId = wsRepositoriesMatch[1];
    const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.read);
    if (!userId) return;
    try {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([...loadRepoRegistry().values()]));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  const wsProjectsMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/projects$/);
  if (wsProjectsMatch) {
    const workspaceId = wsProjectsMatch[1];
    if (req.method === 'GET') {
      const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.read);
      if (!userId) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(listProjects(workspaceId, db, { includeArchived: true })));
      return;
    }
    if (req.method === 'POST') {
      const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.writeProject);
      if (!userId) return;
      const body = (await readJson(req).catch(() => null)) as ProjectInput | null;
      try {
        const id = createProject(workspaceId, body ?? {});
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
      } catch (e) {
        sendCommandError(res, e);
      }
      return;
    }
  }

  const projectArchiveMatch = req.url?.match(/^\/api\/projects\/([^/?]+)\/archive$/);
  if (projectArchiveMatch && req.method === 'POST') {
    const projectId = projectArchiveMatch[1];
    const workspaceId = getProjectWorkspaceId(projectId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'project 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.writeProject);
    if (!userId) return;
    try {
      archiveProject(projectId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // 單一 project 操作：先查資源歸屬的 workspace 再驗權限（資源同 workspace 檢查）。
  const projectMatch = req.url?.match(/^\/api\/projects\/([^/?]+)$/);
  if (projectMatch && (req.method === 'GET' || req.method === 'PATCH' || req.method === 'DELETE')) {
    const projectId = projectMatch[1];
    const workspaceId = getProjectWorkspaceId(projectId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'project 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, req.method === 'GET' ? ACCESS_ROLE.read : ACCESS_ROLE.writeProject);
    if (!userId) return;
    try {
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(getProject(projectId)));
        return;
      } else if (req.method === 'DELETE') {
        deleteProject(projectId);
      } else {
        const body = (await readJson(req).catch(() => null)) as ProjectInput | null;
        updateProject(projectId, body ?? {});
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // ── Goal API（event sourced；人工 HTTP 建立固定 source=human）──────
  const wsGoalsMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/goals$/);
  if (wsGoalsMatch) {
    const workspaceId = wsGoalsMatch[1];
    if (req.method === 'GET') {
      const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.read);
      if (!userId) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(listGoals(workspaceId)));
      return;
    }
    if (req.method === 'POST') {
      const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.writeProject);
      if (!userId) return;
      if (!requireHumanGoalActor(userId, res)) return;
      const body = (await readJson(req).catch(() => null)) as Record<string, unknown> | null;
      try {
        const ownerAgentId = getUserIdByEmail(getProfile().mainOwnerEmail);
        if (!ownerAgentId) throw new CommandError('Owner Agent 尚未建立');
        const id = createGoal(userId, {
          workspaceId,
          projectId: body?.projectId,
          parentGoalId: body?.parentGoalId,
          source: 'human',
          objective: body?.objective,
          successCriteria: body?.successCriteria,
          dataScope: body?.dataScope,
          ownerAgentId,
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
      } catch (e) {
        sendCommandError(res, e);
      }
      return;
    }
  }

  const goalMatch = req.url?.match(/^\/api\/goals\/([^/?]+)$/);
  if (goalMatch && (req.method === 'GET' || req.method === 'PATCH')) {
    const goalId = goalMatch[1];
    const workspaceId = getGoalWorkspaceId(goalId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'goal 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, req.method === 'GET' ? ACCESS_ROLE.read : ACCESS_ROLE.writeProject);
    if (!userId) return;
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getGoal(goalId)));
      return;
    }
    if (!requireHumanGoalActor(userId, res)) return;
    const body = (await readJson(req).catch(() => null)) as Record<string, unknown> | null;
    try {
      const keys = body ? Object.keys(body) : [];
      if (keys.length !== 1 || !['successCriteria', 'dataScope'].includes(keys[0])) throw new CommandError('Goal PATCH 一次只能改一個支援欄位');
      if (keys[0] === 'successCriteria') reviseGoal(userId, goalId, body?.successCriteria);
      else reviseGoalDataScope(userId, goalId, body?.dataScope);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  const goalActivityMatch = req.url?.match(/^\/api\/goals\/([^/?]+)\/activity$/);
  if (goalActivityMatch && req.method === 'GET') {
    const goalId = goalActivityMatch[1];
    const workspaceId = getGoalWorkspaceId(goalId);
    const goal = getGoal(goalId);
    if (!workspaceId || !goal) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'goal 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.read);
    if (!userId) return;
    const goalTasks = listTasks(workspaceId).filter((task) => task.goal_id === goalId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      heartbeats: listHeartbeats(goalId),
      runs: listGoalRuns(goalId),
      participations: listParticipations(goalId, goal.revision),
      contributions: listContributions(goalId, goal.revision),
      synthesis: getGoalSynthesis(goalId, goal.revision),
      tasks: goalTasks,
      childGoals: listGoals(workspaceId).filter((candidate) => candidate.parent_goal_id === goalId),
      deliveryEvidence: goalTasks.flatMap((task) => listDeliveryEvidence(task.task_id)),
      tokenTotals: listGoalRuns(goalId).reduce((totals, run) => ({
        input: totals.input + (run.actual_input_tokens ?? run.estimated_input_tokens),
        output: totals.output + (run.actual_output_tokens ?? run.estimated_output_tokens),
      }), { input: 0, output: 0 }),
    }));
    return;
  }

  const goalWorktreeMatch = req.url?.match(/^\/api\/goals\/([^/?]+)\/worktrees$/);
  if (goalWorktreeMatch && (req.method === 'POST' || req.method === 'PATCH')) {
    const goalId = goalWorktreeMatch[1];
    const workspaceId = getGoalWorkspaceId(goalId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'goal 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, 'Admin');
    if (!userId) return;
    if (!requireCoordinatorToken(req, res)) return;
    const body = (await readJson(req).catch(() => null)) as Record<string, unknown> | null;
    try {
      if (req.method === 'POST') registerGoalWorktree(goalId, String(body?.targetRepo ?? ''), String(body?.worktreePath ?? ''));
      else if (typeof body?.dirty === 'boolean') setGoalWorktreeDirty(goalId, String(body.worktreePath ?? ''), body.dirty);
      else markGoalWorktreeIntegrated(goalId, String(body?.worktreePath ?? ''));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  const goalRunMatch = req.url?.match(/^\/api\/goals\/([^/?]+)\/runs$/);
  if (goalRunMatch && req.method === 'POST') {
    const goalId = goalRunMatch[1];
    const goal = getGoal(goalId);
    if (!goal) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'goal 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, goal.workspace_id, 'Admin');
    if (!userId || !requireCoordinatorToken(req, res)) return;
    const body = (await readJson(req).catch(() => null)) as Record<string, unknown> | null;
    try {
      if (body?.action === 'prepare') {
        const task = getTask(String(body.taskId ?? ''));
        if (!task || task.goal_id !== goalId) throw new CommandError('Run Task 不屬於 Goal');
        const heartbeatId = enqueueHeartbeat({
          scopeId: goalId, goalId, phase: body.phase, agentId: body.agentId,
          revision: goal.revision, triggerRef: body.triggerRef,
        });
        const runId = prepareRun({
          heartbeatId, goalId, taskId: body.taskId, agentId: body.agentId, phase: body.phase,
          adapter: body.adapter, model: body.model, attempt: body.attempt,
          estimatedInputTokens: body.estimatedInputTokens, estimatedOutputTokens: body.estimatedOutputTokens,
          estimateBasis: body.estimateBasis, estimateConfidence: body.estimateConfidence,
          quotaSnapshotJson: body.quotaSnapshotJson,
        });
        if (getRun(runId)?.status === 'pending') markRunRunning(runId);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ runId }));
      } else if (body?.action === 'finish') {
        const runId = String(body.runId ?? '');
        if (getRun(runId)?.goal_id !== goalId) throw new CommandError('Run 不屬於 Goal');
        finishRun(runId, {
          status: body.status, actualInputTokens: body.actualInputTokens, actualOutputTokens: body.actualOutputTokens,
          tokenTotal: body.tokenTotal, actualCost: null, credibleBilling: false,
          sessionId: body.sessionId,
          outcome: body.outcome, errorCategory: body.errorCategory, evidenceRef: null, sideEffectState: body.sideEffectState,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else {
        throw new CommandError('Run action 不合法');
      }
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  const goalActionMatch = req.url?.match(/^\/api\/goals\/([^/?]+)\/(start|pause|resume|cancel)$/);
  if (goalActionMatch && req.method === 'POST') {
    const [, goalId, action] = goalActionMatch;
    const workspaceId = getGoalWorkspaceId(goalId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'goal 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.writeProject);
    if (!userId) return;
    if (!requireHumanGoalActor(userId, res)) return;
    try {
      const body = action === 'resume'
        ? (await readJson(req).catch(() => null)) as { changeDescription?: unknown } | null
        : null;
      if (action === 'start') {
        startDiscussion(userId, goalId);
        const goal = getGoal(goalId)!;
        enqueueHeartbeat({ scopeId: goalId, goalId, phase: 'owner_scoping', agentId: goal.owner_agent_id, revision: goal.revision, triggerRef: 'phase' });
      }
      const pauseResult = action === 'pause' ? pauseGoal(userId, goalId, goalPauseSafeCheckpoint(goalId)) : null;
      if (action === 'resume') resumeGoal(userId, goalId, body?.changeDescription);
      if (action === 'cancel') cancelGoal(userId, goalId);
      res.writeHead(pauseResult === 'scheduled' ? 202 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...(pauseResult ? { pause: pauseResult } : {}) }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  const wsAgentsMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/agents$/);
  if (wsAgentsMatch && req.method === 'GET') {
    const workspaceId = wsAgentsMatch[1];
    const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.read);
    if (!userId) return;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(listWorkspaceAgentSummaries(workspaceId)));
    return;
  }

  const wsAgentMatch = req.url?.match(/^\/api\/workspaces\/([^/?]+)\/agents\/([^/?]+)$/);
  if (wsAgentMatch && req.method === 'PATCH') {
    const [, workspaceId, agentId] = wsAgentMatch;
    const userId = requirePermission(req, res, workspaceId, 'Admin');
    if (!userId) return;
    if (workspaceId !== MAIN_WORKSPACE_ID || db.prepare('SELECT 1 FROM agents WHERE user_id = ?').get(userId)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '只有主協作工作區的人類 Admin 或 Owner 可管理 Agent' }));
      return;
    }
    if (!getAgent(agentId) || !listWorkspaceAgents(workspaceId).some((agent) => agent.agent_id === agentId)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'agent 不存在於 workspace' }));
      return;
    }
    const body = (await readJson(req).catch(() => null)) as Record<string, unknown> | null;
    try {
      updateAgent(agentId, body ?? {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // ── Comment API（傳統 CRUD，不走 ES；權限經 task → workspace）────
  const taskCommentsMatch = req.url?.match(/^\/api\/tasks\/([^/?]+)\/comments$/);
  if (taskCommentsMatch) {
    const taskId = taskCommentsMatch[1];
    const workspaceId = getTaskWorkspaceId(taskId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'task 不存在' }));
      return;
    }
    if (req.method === 'GET') {
      const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.read);
      if (!userId) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(listComments(taskId)));
      return;
    }
    if (req.method === 'POST') {
      const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.createComment);
      if (!userId) return;
      const body = (await readJson(req).catch(() => null)) as { content?: unknown } | null;
      try {
        const id = createComment(taskId, userId, body?.content);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
      } catch (e) {
        sendCommandError(res, e);
      }
      return;
    }
  }

  // 單一 comment：workspace 角色(Commenter) + ownership（只能改自己的留言）。留言不可刪除，只能編輯。
  const commentMatch = req.url?.match(/^\/api\/comments\/([^/?]+)$/);
  if (commentMatch && req.method === 'DELETE') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '留言不可刪除，只能編輯' }));
    return;
  }
  if (commentMatch && req.method === 'PATCH') {
    const commentId = commentMatch[1];
    const ctx = getCommentContext(commentId);
    if (!ctx) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'comment 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, ctx.workspace_id, ACCESS_ROLE.mutateOwnComment);
    if (!userId) return;
    if (ctx.user_id !== userId) {
      // ponytail: 只允許作者本人。版主編輯他人留言（Admin+ moderation）等有需求再加。
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '只能修改自己的留言' }));
      return;
    }
    try {
      const body = (await readJson(req).catch(() => null)) as { content?: unknown } | null;
      updateComment(commentId, body?.content);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // ── Attachment API ──────────────────────────────────────────────
  // 上傳：raw body = 檔案內容；X-Filename header = 原始檔名；Content-Type = 宣告 MIME。
  const taskAttachMatch = req.url?.match(/^\/api\/tasks\/([^/?]+)\/attachments$/);
  if (taskAttachMatch) {
    const taskId = taskAttachMatch[1];
    const workspaceId = getTaskWorkspaceId(taskId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'task 不存在' }));
      return;
    }
    if (req.method === 'GET') {
      const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.read);
      if (!userId) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(listAttachments(taskId)));
      return;
    }
    if (req.method === 'POST') {
      const userId = requirePermission(req, res, workspaceId, ACCESS_ROLE.writeAttachment);
      if (!userId) return;
      let data: Buffer;
      try {
        data = await readBody(req, attachmentMaxBytes());
      } catch {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '檔案過大' }));
        return;
      }
      const filenameHeader = req.headers['x-filename'];
      const filename = typeof filenameHeader === 'string' ? decodeURIComponent(filenameHeader) : 'file';
      try {
        const id = createAttachment(taskId, filename, req.headers['content-type'], data);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
      } catch (e) {
        sendCommandError(res, e);
      }
      return;
    }
  }

  // 下載 / 刪除單一 attachment：先查歸屬 workspace 驗權限。
  const attachMatch = req.url?.match(/^\/api\/attachments\/([^/?]+)$/);
  if (attachMatch && (req.method === 'GET' || req.method === 'DELETE')) {
    const attachmentId = attachMatch[1];
    const ctx = getAttachmentContext(attachmentId);
    if (!ctx) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'attachment 不存在' }));
      return;
    }
    if (req.method === 'GET') {
      const userId = requirePermission(req, res, ctx.workspace_id, ACCESS_ROLE.read);
      if (!userId) return;
      try {
        const file = readAttachment(attachmentId);
        if (!file) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'attachment 不存在' }));
          return;
        }
        // 一律 nosniff + attachment：防止上傳內容被瀏覽器當頁面/腳本執行（stored XSS）。
        res.writeHead(200, {
          'Content-Type': file.mime,
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': contentDispositionHeader(file.originalName),
        });
        res.end(file.data);
      } catch (e) {
        sendCommandError(res, e);
      }
      return;
    }
    // DELETE
    const userId = requirePermission(req, res, ctx.workspace_id, ACCESS_ROLE.writeAttachment);
    if (!userId) return;
    try {
      deleteAttachment(attachmentId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      sendCommandError(res, e);
    }
    return;
  }

  // ── Search API：GET /api/search?workspace=:wid&q=... （scoped 在 workspace）──
  if (req.url?.match(/^\/api\/search(\?|$)/) && req.method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const workspaceId = u.searchParams.get('workspace');
    if (!workspaceId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '缺 workspace 參數' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, 'Viewer');
    if (!userId) return;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(searchWorkspace(workspaceId, u.searchParams.get('q'), undefined, u.searchParams.get('includeArchived') === 'true')));
    return;
  }

  // ── Audit API：GET /api/audit?aggregate_id=... → 直接查 event_store（審計來源）──
  // 授權：推導該 aggregate 歸屬的 workspace，需 Admin+（audit 揭露所有操作者行為）；跨 workspace 被擋。
  if (req.url?.match(/^\/api\/audit(\?|$)/) && req.method === 'GET') {
    const aggregateId = new URL(req.url, 'http://localhost').searchParams.get('aggregate_id');
    if (!aggregateId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '缺 aggregate_id 參數' }));
      return;
    }
    const workspaceId = getAggregateWorkspace(aggregateId);
    if (!workspaceId) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'aggregate 不存在' }));
      return;
    }
    const userId = requirePermission(req, res, workspaceId, 'Admin');
    if (!userId) return;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getAuditTrail(aggregateId)));
    return;
  }

  const filePath = resolveSafePath(PUBLIC_DIR, req.url ?? '/');
  if (!filePath) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const content = await readFile(filePath);
    const headers: Record<string, string> = {
      'Content-Type': MIME[extname(filePath)] ?? 'application/octet-stream',
      'x-content-type-options': 'nosniff',
    };
    if (extname(filePath) === '.html') {
      headers['Content-Security-Policy-Report-Only'] = CSP_REPORT_ONLY_POLICY;
    }
    res.writeHead(200, headers);
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

// 每個 request 開一個 context：ip / user_agent / request_id 供 command 的 metadata（audit）取用。
export function createAppServer(): Server {
  return createServer((req, res) => {
    const requestId = randomUUID();
    res.setHeader('X-Request-Id', requestId);
    runWithRequestContext(
      { ip: clientIp(req.headers, req.socket.remoteAddress, TRUST_PROXY), userAgent: req.headers['user-agent'] ?? null, requestId },
      () => handle(req, res),
    );
  });
}

if (require.main === module) {
  registerWorkspaceProjections();
  registerMemberProjections();
  registerTaskProjections();
  registerNotificationProjections();
  registerGoalProjections();
  cleanupExpiredSessions();
  process.on('SIGHUP', () => {
    cleanupExpiredSessions();
    console.log('task-tracker reloaded');
  });

  syncMainWorkspaceSafely();
  syncAgents();
  if (process.env.TASK_TRACKER_DISABLE_LISTEN !== '1') {
    const PORT = Number(process.env.PORT ?? 3000);
    const server = createAppServer();
    server.listen(PORT, '127.0.0.1', () => console.log(`http://localhost:${PORT}`));
  }
}
