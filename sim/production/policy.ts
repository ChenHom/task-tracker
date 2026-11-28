// 正式環境 sim 協調器的純 scheduling policy。
//
// 這個檔案只能是 pure functions over plain data：CoordinatorSnapshot 進、
// CoordinatorAction[] 出。**不得** import node:http、node:sqlite 或任何 I/O module。
// node:crypto 是唯一例外——taskEvidenceFingerprint 只用它做同步、確定性的 hashing，
// 不牽涉任何檔案／網路 I/O。
import { createHash } from 'node:crypto';
import { mainDiscussionDeadlineAt } from '../../src/mainWorkspacePolicy';
import type { TaskRun, WorkPhase } from './types';
import type { SeedFile } from '../../src/repoRegistry'; // 只取型別，不引入 repoRegistry 的 I/O

// ---------------------------------------------------------------------------
// 固定 workspace allowlist：正式環境只服務這兩個 workspace。
// ---------------------------------------------------------------------------
export const MAIN_WORKSPACE_ID = '11a82028-fc50-466a-a723-e002032cd9a6';
export const CANONICAL_WORKSPACE_ID = 'd9da9945-ce5f-400f-806e-1d75e95e313a';
export const ALLOWED_WORKSPACE_IDS: readonly string[] = [MAIN_WORKSPACE_ID, CANONICAL_WORKSPACE_ID];

// ---------------------------------------------------------------------------
// CUTOVER_TASKS／MAIN_POLICY_TITLE／LEGACY_CANONICAL_DISCUSSION_TITLE：權威定義在
// ./cutoverTasks（零依賴的中立模組，見該檔頭註解）。這裡只 re-export，不得另外
// 維護一份副本——sim/production/migrate.ts（任務 9）import 的是同一個模組，
// 保證兩邊永遠是同一份字面值，不可能漂移。
// ---------------------------------------------------------------------------
export { CUTOVER_TASKS, MAIN_POLICY_TITLE, LEGACY_CANONICAL_DISCUSSION_TITLE } from './cutoverTasks';
import { CUTOVER_TASKS, MAIN_POLICY_TITLE, LEGACY_CANONICAL_DISCUSSION_TITLE } from './cutoverTasks';

// ---------------------------------------------------------------------------
// 共用型別
// ---------------------------------------------------------------------------
export type TaskStatus = 'Todo' | 'Doing' | 'Review' | 'Done' | 'Archived';

/** api.ts 讀回並整形後的看板 task（camelCase，供 policy 消費）。 */
export interface TaskSnapshot {
  taskId: string;
  workspaceId: string;
  title: string;
  description?: string;
  status: TaskStatus;
  assigneeId: string | null;
  dueAt: string | null;
  updatedAt: string | null;
  version: number;
  goalId?: string | null;
  goalStatus?: string | null;
  goalPauseRequested?: boolean;
  projectId?: string | null;
  targetRepo?: string | null;
  verificationChecks?: string[];
  /** registry 為該 repo 設定的可修改路徑前綴；未設定則沿用預設。 */
  allowedPrefixes?: string[];
  /** registry 的 seedFiles／workCommands，原樣帶進成員 session（同 allowedPrefixes）。 */
  seedFiles?: SeedFile[];
  workCommands?: string[];
  /** Goal 的 data_scope（資料範圍與硬性限制）；由 api.ts 讀 Goal 時一併帶入。 */
  goalDataScope?: string;
  /** registry 的 network / denyRead，原樣帶給成員與 owner session 的 sandbox。 */
  sandboxNetwork?: boolean;
  denyRead?: string[];
  /** registry 的 claudeOnly；true = 這個 repo 的成員／owner_review 只能用 claude confined 路線（codex、agy 不得用）。 */
  claudeOnly?: boolean;
  deployment?: 'task-tracker' | 'not_required' | null;
  deploymentNotRequired?: boolean;
  /** Goal synthesis 的 dependsOn 對應的 Task ID；舊資料無此欄位視為沒有依賴。 */
  dependsOnTaskIds?: string[];
  repoUnavailable?: boolean;
}

export interface CommentSnapshot {
  commentId: string;
  taskId: string;
  userId: string;
  content: string;
  createdAt: string;
}

export interface NotificationSnapshot {
  notificationId: string;
  recipientId: string;
  sourceTaskId: string;
  sourceCommentId: string;
  snippet: string;
  createdAt: string;
  readAt: string | null;
}

/**
 * 單一 task 的「可執行變化」證據：用來算 evidenceFingerprint，判斷從上次 checkpoint
 * 到現在，這個 task 是否發生任何值得重新評估的變化（留言、指派、期限、狀態）。
 */
export interface TaskEvidence {
  taskId: string;
  status: TaskStatus;
  assigneeId: string | null;
  dueAt: string | null;
  commentCount: number;
  lastCommentId: string | null;
  lastCommentAt: string | null;
  /** 最新完整 OWNER想法；只供主討論到期喚醒，不納入一般 task fingerprint。 */
  latestOwnerThoughtAt?: string | null;
}

export type WorkClass = 'bug' | 'maintenance' | 'approved' | 'new-feature';

/**
 * Owner 對一筆 task 的分類主張與可佐證的證據旗標。validateOwnerClassification
 * 只信證據旗標，不信 `claim` 本身——避免 Owner 隨口宣稱 bug／maintenance 就繞過
 * 新功能必須走主討論固定回覆窗口的政策。
 */
export interface OwnerClassification {
  claim: WorkClass;
  restoresDocumentedBehavior: boolean;
  isUserInvisibleMaintenance: boolean;
  approvedDiscussionId: string | null;
  approvedByUser09: boolean;
}

/**
 * `00123ef0...`（completedPrerequisite）專用的完成證據鏈。每個欄位對應任務 1
 * 留下的其中一環；任一環缺漏或不相符，cutover 都必須整批拒絕（見
 * validatePrerequisiteEvidence）。Git ancestry／live rev 比對本身需要 I/O，
 * 由呼叫端（未來的 git.ts／migrate.ts）算好布林值再交給這裡消費，policy.ts
 * 本身不做任何 ancestry 查詢。
 */
export interface PrerequisiteEvidence {
  status: TaskStatus;
  task1AuthorizedAt: string;
  canonicalOwnerId: string;
  user03CanonicalId: string;
  /** user09 的 canonical user ID：完成通知的 recipient 必須恰好是這個人，不是任意使用者。 */
  user09CanonicalId: string;
  assignmentEvent: {
    eventId: string;
    actorId: string;
    payloadAssigneeId: string;
    createdAt: string;
  } | null;
  acceptedHead: {
    sha: string;
    branch: string;
    hasTaskIdTrailer: boolean;
  } | null;
  ownerAcceptance: {
    acceptanceId: string;
    referencedHeadSha: string;
  } | null;
  acceptedMerge: {
    sha: string;
    headIsAncestor: boolean;
  } | null;
  liveRev: string | null;
  liveRevIsMergeOrDescendant: boolean;
  completionComment: {
    commentId: string;
    referencesTask1AuthorizedAt: boolean;
    referencesAssignmentEventId: string | null;
    referencesAcceptanceId: string | null;
    referencesHeadSha: string | null;
    referencesMergeSha: string | null;
    referencesLiveRev: string | null;
  } | null;
  notification: {
    notificationId: string;
    recipientId: string;
    sourceCommentId: string;
  } | null;
}

/** 協調器單次 tick 決策要吃的完整輸入快照——全部是 plain data，沒有任何 I/O handle。 */
export interface CoordinatorSnapshot {
  tasks: TaskSnapshot[];
  taskRuns: Record<string, TaskRun | undefined>;
  taskEvidence: Record<string, TaskEvidence | undefined>;
  prerequisiteEvidence: PrerequisiteEvidence | null;
  /** email -> canonical user ID，由呼叫端（有 I/O 能力那層）先解析好。 */
  userIdsByEmail: Record<string, string>;
  agentIds?: string[];
  warnings?: string[];
}

export type CoordinatorActionKind =
  | 'owner_review'
  | 'owner_dispatch'
  | 'member_work'
  | 'assign_member'
  | 'main_discussion_owner'
  | 'cutover_prerequisite_missing';

export interface CoordinatorAction {
  kind: CoordinatorActionKind;
  taskId: string;
  workspaceId: string;
  reason: string;
  assigneeId?: string | null;
  errorCode?: 'CutoverPrerequisiteMissing';
}

export interface CoordinatorSkip {
  taskId: string;
  reason: string;
}

export interface CoordinatorPlan {
  actions: CoordinatorAction[];
  skips: CoordinatorSkip[];
}

// ---------------------------------------------------------------------------
// 排除規則：ID + canonical title 雙重規則
// ---------------------------------------------------------------------------

/**
 * 排除 `CUTOVER_TASKS.mainPolicy` 與 `CUTOVER_TASKS.legacyCanonicalDiscussion`。
 * 以 ID 為主要判斷依據，title 只是 defense-in-depth 的第二道檢查：其他 workspace
 * 剛好也叫「[討論] 方向與下一步」的 task 不會被誤排除（ID 不符就不算）。
 */
export function isExcludedTask(task: TaskSnapshot): boolean {
  if (task.taskId === CUTOVER_TASKS.mainPolicy && task.title === MAIN_POLICY_TITLE) return true;
  if (task.taskId === CUTOVER_TASKS.legacyCanonicalDiscussion && task.title === LEGACY_CANONICAL_DISCUSSION_TITLE) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// validateOwnerClassification
// ---------------------------------------------------------------------------

/**
 * 重新推導 task 的 WorkClass，不信任 Owner 自稱的 `claim`。若無法明確證明
 * 是在恢復既有文件行為、進行不影響使用者的維護，或引用已核准 discussion／
 * user09 決策，一律預設 `new-feature`（必須走主討論固定回覆窗口）。
 */
export function validateOwnerClassification(input: OwnerClassification): WorkClass {
  if (input.restoresDocumentedBehavior) return 'bug';
  if (input.isUserInvisibleMaintenance) return 'maintenance';
  if (input.approvedDiscussionId || input.approvedByUser09) return 'approved';
  return 'new-feature';
}

// ---------------------------------------------------------------------------
// taskEvidenceFingerprint
// ---------------------------------------------------------------------------

/**
 * 把 TaskEvidence 的欄位以固定順序序列化後 sha256——刻意用陣列（而非物件）序列化，
 * 讓結果與呼叫端建構物件時的 key 插入順序無關，維持跨呼叫的確定性。
 */
export function taskEvidenceFingerprint(input: TaskEvidence): string {
  const canonical = JSON.stringify([
    input.taskId,
    input.status,
    input.assigneeId,
    input.dueAt,
    input.commentCount,
    input.lastCommentId,
    input.lastCommentAt,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

// ---------------------------------------------------------------------------
// recordMemberAttempt / shouldResumeHumanBlocked
// ---------------------------------------------------------------------------

const OWNER_INTERVENTION_THRESHOLD = 2;

/**
 * 依單次嘗試的結果更新 TaskRun 的 noProgressCount／ownerIntervened／phase。
 *
 * 契約（呼叫端必須遵守）：provider／network failure（登入失敗、逾時、連線中斷等
 * 與「這次嘗試有沒有做出可驗證進展」無關的失敗）永遠不算一次無進展嘗試——
 * 呼叫端必須以 `evidenceChanged: true` 呼叫（等同於「這次不計分」），不得傳
 * `false`，否則會誤增 noProgressCount、提早觸發 Owner 介入或 human_blocked。
 *
 * 連續兩次真正「完整嘗試但沒有可驗證進展」會先標記 ownerIntervened；已介入後
 * 再有一次無進展嘗試，直接轉為 human_blocked。
 */
export function recordMemberAttempt(run: TaskRun, evidenceChanged: boolean): TaskRun {
  if (evidenceChanged) {
    return { ...run, noProgressCount: 0, ownerIntervened: false };
  }
  const noProgressCount = run.noProgressCount + 1;
  if (run.ownerIntervened) {
    const phase: WorkPhase = 'human_blocked';
    return { ...run, noProgressCount, phase };
  }
  if (noProgressCount >= OWNER_INTERVENTION_THRESHOLD) {
    return { ...run, noProgressCount, ownerIntervened: true };
  }
  return { ...run, noProgressCount };
}

/**
 * human_blocked 的 task 是否應該恢復嘗試：只有在目前的證據 fingerprint 與
 * 卡關當下記錄的 evidenceFingerprint 不同時（代表期限事件、新留言，或
 * user09／人工決策造成可執行變化）才恢復。
 */
export function shouldResumeHumanBlocked(run: TaskRun, snapshot: TaskEvidence): boolean {
  if (run.phase !== 'human_blocked') return false;
  return taskEvidenceFingerprint(snapshot) !== run.evidenceFingerprint;
}

// ---------------------------------------------------------------------------
// completedPrerequisite 的完成證據鏈驗證
// ---------------------------------------------------------------------------

/**
 * 驗證 `00123ef0...` 的完成證據鏈是否完整、且全部指向同一組授權／assignment
 * event／acceptance／head／merge／live rev。任一環節缺漏或不相符都回傳 false，
 * 呼叫端（selectCoordinatorActions）必須把整批結果視為 `CutoverPrerequisiteMissing`。
 */
export function validatePrerequisiteEvidence(evidence: PrerequisiteEvidence | null): boolean {
  if (!evidence) return false;
  if (evidence.status !== CUTOVER_TASKS.completedPrerequisite.requiredStatus) return false;

  const { assignmentEvent, acceptedHead, ownerAcceptance, acceptedMerge, completionComment, notification } = evidence;
  if (!assignmentEvent || !acceptedHead || !ownerAcceptance || !acceptedMerge || !completionComment || !notification) {
    return false;
  }

  // assignment event 必須在本次 Task 1 授權後由 canonical Owner 產生，payload 是 user03 canonical ID。
  if (!(assignmentEvent.createdAt > evidence.task1AuthorizedAt)) return false;
  if (assignmentEvent.actorId !== evidence.canonicalOwnerId) return false;
  if (assignmentEvent.payloadAssigneeId !== evidence.user03CanonicalId) return false;

  // accepted head 必須在固定 task branch 上且含 Task-Id trailer。
  if (acceptedHead.branch !== CUTOVER_TASKS.completedPrerequisite.taskBranch) return false;
  if (!acceptedHead.hasTaskIdTrailer) return false;

  // Owner acceptance 必須引用該 exact head。
  if (ownerAcceptance.referencedHeadSha !== acceptedHead.sha) return false;

  // accepted merge 必須保留該 head 為 ancestor；live rev 必須等於該 merge 或其後代。
  if (!acceptedMerge.headIsAncestor) return false;
  if (!evidence.liveRev) return false;
  if (!evidence.liveRevIsMergeOrDescendant) return false;

  // 完成留言必須引用同一組授權／assignment event／acceptance／head／merge／live rev。
  if (!completionComment.referencesTask1AuthorizedAt) return false;
  if (completionComment.referencesAssignmentEventId !== assignmentEvent.eventId) return false;
  if (completionComment.referencesAcceptanceId !== ownerAcceptance.acceptanceId) return false;
  if (completionComment.referencesHeadSha !== acceptedHead.sha) return false;
  if (completionComment.referencesMergeSha !== acceptedMerge.sha) return false;
  if (completionComment.referencesLiveRev !== evidence.liveRev) return false;

  // notification 必須指向該留言，且 recipient 必須恰好是 user09（不是任意使用者）。
  if (notification.sourceCommentId !== completionComment.commentId) return false;
  if (notification.recipientId !== evidence.user09CanonicalId) return false;

  return true;
}

/**
 * 把 `00123ef0...` 完整完成證據鏈的每一環序列化成一個確定性 fingerprint（沿用
 * taskEvidenceFingerprint 的手法：固定順序的陣列，不依賴物件 key 插入順序）。
 *
 * 供 sim/production/migrate.ts（任務 9）的唯讀 manifest／generation-bound preflight
 * 共用：兩邊都必須呼叫「同一個」fingerprint 函式，manifest 產生時把它跟 cutover
 * generation 一起持久化，preflight 重新 read back 證據鏈後再算一次、比對是否仍然
 * 相同——如果各自維護一份計算邏輯，兩邊的 hash 算法本身就可能漂移，讓比對失去意義。
 * `null` evidence（找不到 00123ef0 或還沒有任何完成留言）回傳空字串，與任何真正算出
 * 來的 hash 都不同，因此天生就會讓 preflight 判定不相符。
 */
export function prerequisiteEvidenceFingerprint(evidence: PrerequisiteEvidence | null): string {
  if (!evidence) return '';
  const canonical = JSON.stringify([
    evidence.status,
    evidence.task1AuthorizedAt,
    evidence.canonicalOwnerId,
    evidence.user03CanonicalId,
    evidence.user09CanonicalId,
    evidence.assignmentEvent?.eventId ?? null,
    evidence.assignmentEvent?.actorId ?? null,
    evidence.assignmentEvent?.payloadAssigneeId ?? null,
    evidence.assignmentEvent?.createdAt ?? null,
    evidence.acceptedHead?.sha ?? null,
    evidence.acceptedHead?.branch ?? null,
    evidence.acceptedHead?.hasTaskIdTrailer ?? null,
    evidence.ownerAcceptance?.acceptanceId ?? null,
    evidence.ownerAcceptance?.referencedHeadSha ?? null,
    evidence.acceptedMerge?.sha ?? null,
    evidence.acceptedMerge?.headIsAncestor ?? null,
    evidence.liveRev,
    evidence.liveRevIsMergeOrDescendant,
    evidence.completionComment?.commentId ?? null,
    evidence.completionComment?.referencesTask1AuthorizedAt ?? null,
    evidence.completionComment?.referencesAssignmentEventId ?? null,
    evidence.completionComment?.referencesAcceptanceId ?? null,
    evidence.completionComment?.referencesHeadSha ?? null,
    evidence.completionComment?.referencesMergeSha ?? null,
    evidence.completionComment?.referencesLiveRev ?? null,
    evidence.notification?.notificationId ?? null,
    evidence.notification?.recipientId ?? null,
    evidence.notification?.sourceCommentId ?? null,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

// ---------------------------------------------------------------------------
// 主討論（10e65231）：只有 fingerprint 變化或已到期才建立 Owner action
// ---------------------------------------------------------------------------

export function mainDiscussionEvidenceFingerprint(evidence: TaskEvidence, now: Date): string {
  const evidenceFingerprint = taskEvidenceFingerprint(evidence);
  const deadlineAt = evidence.latestOwnerThoughtAt ? mainDiscussionDeadlineAt(evidence.latestOwnerThoughtAt) : null;
  if (deadlineAt === null || deadlineAt > now.getTime()) return evidenceFingerprint;
  return createHash('sha256').update(JSON.stringify([evidenceFingerprint, 'past_due', evidence.latestOwnerThoughtAt])).digest('hex');
}

function buildMainDiscussionAction(
  task: TaskSnapshot,
  snapshot: CoordinatorSnapshot,
  now: Date,
): CoordinatorAction | null {
  if (task.status !== 'Todo') return null; // 非 Todo（已結案／Doing）不是這裡的責任範圍

  const evidence = snapshot.taskEvidence[task.taskId];
  const run = snapshot.taskRuns[task.taskId];
  const previousFingerprint = run?.evidenceFingerprint ?? '';
  const currentFingerprint = evidence ? mainDiscussionEvidenceFingerprint(evidence, now) : '';
  const fingerprintChanged = currentFingerprint !== previousFingerprint;
  const deadlineAt = evidence?.latestOwnerThoughtAt ? mainDiscussionDeadlineAt(evidence.latestOwnerThoughtAt) : null;
  const isPastDue = deadlineAt !== null && deadlineAt <= now.getTime();

  if (run && !fingerprintChanged) return null;

  return {
    kind: 'main_discussion_owner',
    taskId: task.taskId,
    workspaceId: task.workspaceId,
    reason: fingerprintChanged
      ? '主討論證據自上次 checkpoint 後已變化（期限事件或新留言）'
      : isPastDue
        ? '主討論已超過固定回覆期限'
        : '主工作區 Todo 進入討論流程',
  };
}

// ---------------------------------------------------------------------------
// Generic（非固定 cutover disposition）task 的排序 tier
// ---------------------------------------------------------------------------
// 0 = Review（驗收優先於新派工）；1 = 已指派 Doing（優先於 Todo）；2 = Todo（新派工）。
function genericTier(task: TaskSnapshot): 0 | 1 | 2 | null {
  if (task.status === 'Review') return 0;
  if (task.status === 'Doing' && task.assigneeId) return 1;
  if (task.status === 'Todo') return 2;
  return null;
}

/** `queued` checkpoint：coordinator metadata 層級的暫停，只在 generic 排程階段生效。 */
function isQueued(taskId: string, snapshot: CoordinatorSnapshot): boolean {
  return snapshot.taskRuns[taskId]?.phase === 'queued';
}

/**
 * 尚未可恢復的 human_blocked。這個檢查也適用於固定 cutover disposition 的
 * 專屬 handler（activeReview／deferredAssignment／主討論）——但 `queued` 不適用：
 * `queued` 描述的是「這個 task 目前還沒輪到」，而固定 disposition handler
 * 本身就是負責判斷「現在是不是輪到了」的邏輯，不能被同一個 flag 反過來擋住。
 */
function isUnresumableHumanBlocked(taskId: string, snapshot: CoordinatorSnapshot): boolean {
  const run = snapshot.taskRuns[taskId];
  if (!run || run.phase !== 'human_blocked') return false;
  const evidence = snapshot.taskEvidence[taskId];
  if (!evidence) return true; // 沒有證據可比對，保守地維持卡關
  return !shouldResumeHumanBlocked(run, evidence);
}

/** Generic 排程階段用的完整封鎖判斷：queued 或尚未可恢復的 human_blocked 都排除。 */
function isBlockedTask(taskId: string, snapshot: CoordinatorSnapshot): boolean {
  return isQueued(taskId, snapshot) || isUnresumableHumanBlocked(taskId, snapshot);
}

// ---------------------------------------------------------------------------
// selectCoordinatorActions
// ---------------------------------------------------------------------------

export function isCutoverSettled(tasks: TaskSnapshot[]): boolean {
  const tasksById = new Map(tasks.map((task) => [task.taskId, task] as const));
  return [
    CUTOVER_TASKS.mainDiscussion,
    CUTOVER_TASKS.activeReview.taskId,
    CUTOVER_TASKS.queuedReview.taskId,
    CUTOVER_TASKS.completedPrerequisite.taskId,
    CUTOVER_TASKS.deferredAssignment.taskId,
  ].every((taskId) => {
    const status = tasksById.get(taskId)?.status;
    return status === 'Done' || status === 'Archived';
  });
}

export function selectCoordinatorPlan(snapshot: CoordinatorSnapshot, now: Date): CoordinatorPlan {
  snapshot = {
    ...snapshot,
    tasks: snapshot.tasks.filter((task) => !task.goalId || (
      task.goalStatus === 'Executing'
      && (!task.goalPauseRequested || task.status === 'Doing' || task.status === 'Review')
    )),
  };
  const tasksById = new Map(snapshot.tasks.map((t) => [t.taskId, t] as const));
  const cutoverSettled = isCutoverSettled(snapshot.tasks);
  const reservedAssignees = new Set<string>();
  const actions: CoordinatorAction[] = [];
  const skips: CoordinatorSkip[] = [];

  // 1) Fixed cutover disposition：activeReview（938aa035）是 user06 唯一可執行 action，
  //    優先於一般排序，且不受同狀態 task 的 updated_at 影響。
  const activeReviewTask = tasksById.get(CUTOVER_TASKS.activeReview.taskId);
  if (!cutoverSettled && activeReviewTask && !isExcludedTask(activeReviewTask) && !isUnresumableHumanBlocked(activeReviewTask.taskId, snapshot)) {
    if (activeReviewTask.status === 'Review') {
      const assigneeId = activeReviewTask.assigneeId ?? snapshot.userIdsByEmail[CUTOVER_TASKS.activeReview.assigneeEmail] ?? null;
      if (assigneeId) reservedAssignees.add(assigneeId);
      if (!snapshot.taskRuns[activeReviewTask.taskId]?.branch) {
        skips.push({ taskId: activeReviewTask.taskId, reason: 'owner_review skipped: no coordinator run' });
      } else {
        actions.push({
          kind: 'owner_review',
          taskId: activeReviewTask.taskId,
          workspaceId: activeReviewTask.workspaceId,
          assigneeId,
          reason: 'fixed cutover disposition：activeReview 等待 Owner 驗收',
        });
      }
    } else if (activeReviewTask.status === 'Doing') {
      const assigneeId = activeReviewTask.assigneeId ?? snapshot.userIdsByEmail[CUTOVER_TASKS.activeReview.assigneeEmail] ?? null;
      actions.push({
        kind: 'member_work',
        taskId: activeReviewTask.taskId,
        workspaceId: activeReviewTask.workspaceId,
        assigneeId,
        reason: 'fixed cutover disposition：activeReview 是 user06 唯一授權 WIP',
      });
      if (assigneeId) reservedAssignees.add(assigneeId);
    }
  }

  // 2) completedPrerequisite（00123ef0）：只驗證證據鏈，永遠不產生指派／branch／AI action。
  const prerequisiteTask = tasksById.get(CUTOVER_TASKS.completedPrerequisite.taskId);
  if (!cutoverSettled && prerequisiteTask) {
    const satisfied = validatePrerequisiteEvidence(snapshot.prerequisiteEvidence);
    if (!satisfied) {
      actions.push({
        kind: 'cutover_prerequisite_missing',
        taskId: prerequisiteTask.taskId,
        workspaceId: prerequisiteTask.workspaceId,
        reason: 'completedPrerequisite 完成證據鏈缺漏或不相符',
        errorCode: 'CutoverPrerequisiteMissing',
      });
    }
    // 不論 satisfied 與否，00123ef0 都不落入 generic 排程——cutover 不得再次指派或執行。
  }

  // 3) deferredAssignment（027c0052）：只有在 activeReview 的 readback 狀態是 Done
  //    之後，才產生指派 user05 的 action；在此之前保持 queued／unassigned、零 action。
  const deferredTask = tasksById.get(CUTOVER_TASKS.deferredAssignment.taskId);
  if (!cutoverSettled && deferredTask && !isUnresumableHumanBlocked(deferredTask.taskId, snapshot)) {
    const gateTask = tasksById.get(CUTOVER_TASKS.deferredAssignment.afterTaskId);
    const gateDone = gateTask?.status === 'Done';
    if (gateDone && !deferredTask.assigneeId) {
      const assigneeId = snapshot.userIdsByEmail[CUTOVER_TASKS.deferredAssignment.assigneeEmail] ?? null;
      actions.push({
        kind: 'assign_member',
        taskId: deferredTask.taskId,
        workspaceId: deferredTask.workspaceId,
        assigneeId,
        reason: 'fixed cutover disposition：activeReview 已 Done，deferredAssignment 解除 queued',
      });
      if (assigneeId) reservedAssignees.add(assigneeId);
    }
  }

  // 4) 主討論（10e65231）：mainDiscussionNeedsOwner(status) 不再是 production policy；
  //    只有 fingerprint 變化或已到期才建立 Owner action。
  const mainDiscussionTask = tasksById.get(CUTOVER_TASKS.mainDiscussion);
  if (!cutoverSettled && mainDiscussionTask && !isUnresumableHumanBlocked(mainDiscussionTask.taskId, snapshot)) {
    const action = buildMainDiscussionAction(mainDiscussionTask, snapshot, now);
    if (action) actions.push(action);
  }

  // 5) 其餘所有 in-scope task 走 generic 排序：Review > 已指派 Doing > Todo，
  //    同一 assignee 在本次 tick 只會取得一個非 blocked WIP action（WIP1）。
  const handledIds = new Set<string>(cutoverSettled ? [] : [
    CUTOVER_TASKS.activeReview.taskId,
    CUTOVER_TASKS.completedPrerequisite.taskId,
    CUTOVER_TASKS.deferredAssignment.taskId,
    CUTOVER_TASKS.mainDiscussion,
  ]);

  const genericCandidates = snapshot.tasks.filter(
    (task) =>
      (ALLOWED_WORKSPACE_IDS.includes(task.workspaceId) || Boolean(task.goalId && task.targetRepo)) &&
      !isExcludedTask(task) &&
      !(task.goalId && task.repoUnavailable) &&
      !handledIds.has(task.taskId) &&
      !isBlockedTask(task.taskId, snapshot) &&
      !task.dependsOnTaskIds?.some((id) => {
        const status = tasksById.get(id)?.status; // 不在 snapshot 的依賴視為已滿足
        return status !== undefined && status !== 'Done' && status !== 'Archived';
      }) &&
      genericTier(task) !== null,
  );

  genericCandidates.sort((a, b) => {
    const tierA = genericTier(a) as number;
    const tierB = genericTier(b) as number;
    if (tierA !== tierB) return tierA - tierB;
    const updatedA = a.updatedAt ?? '';
    const updatedB = b.updatedAt ?? '';
    if (updatedA !== updatedB) return updatedA < updatedB ? -1 : 1;
    return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;
  });

  for (const task of genericCandidates) {
    if (task.assigneeId) {
      if (reservedAssignees.has(task.assigneeId)) continue; // WIP1：這個 member 這次 tick 已經有動作了
      reservedAssignees.add(task.assigneeId);
    }
    const tier = genericTier(task);
    if (tier === 0) {
      if (!snapshot.taskRuns[task.taskId]?.branch) {
        skips.push({ taskId: task.taskId, reason: 'owner_review skipped: no coordinator run' });
        continue;
      }
      actions.push({
        kind: 'owner_review',
        taskId: task.taskId,
        workspaceId: task.workspaceId,
        assigneeId: task.assigneeId,
        reason: 'task 在 Review，等待 Owner 驗收',
      });
    } else if (tier === 1) {
      if (task.goalId && task.assigneeId && snapshot.agentIds && !snapshot.agentIds.includes(task.assigneeId)) continue;
      actions.push({
        kind: 'member_work',
        taskId: task.taskId,
        workspaceId: task.workspaceId,
        assigneeId: task.assigneeId,
        reason: '已指派的 Doing task 繼續 member 工作',
      });
    } else {
      if (task.workspaceId === MAIN_WORKSPACE_ID) {
        const action = buildMainDiscussionAction(task, snapshot, now);
        if (action) actions.push(action);
        continue;
      }
      if (task.goalId && task.assigneeId) {
        if (snapshot.agentIds && !snapshot.agentIds.includes(task.assigneeId)) continue;
        actions.push({
          kind: 'assign_member', taskId: task.taskId, workspaceId: task.workspaceId,
          assigneeId: task.assigneeId, reason: 'Goal Task 保留 Owner synthesis 指派',
        });
        continue;
      }
      const run = snapshot.taskRuns[task.taskId];
      const evidence = snapshot.taskEvidence[task.taskId];
      const currentFingerprint = evidence ? taskEvidenceFingerprint(evidence) : '';
      if (run && currentFingerprint === run.evidenceFingerprint) continue;
      actions.push({
        kind: 'owner_dispatch',
        taskId: task.taskId,
        workspaceId: task.workspaceId,
        assigneeId: task.assigneeId ?? null,
        reason: '未指派的 Todo 等待 Owner 分類與派工',
      });
    }
  }

  return { actions, skips };
}

export function selectCoordinatorActions(snapshot: CoordinatorSnapshot, now: Date): CoordinatorAction[] {
  return selectCoordinatorPlan(snapshot, now).actions;
}
