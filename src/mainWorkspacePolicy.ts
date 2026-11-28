import { getProfile } from './profile';

export const MAIN_WORKSPACE_ID = '11a82028-fc50-466a-a723-e002032cd9a6';
export const MAIN_WORKSPACE_NAME = '主協作工作區';
export const MAIN_OWNER_EMAIL = getProfile().mainOwnerEmail;
// 管理者／老闆（真人）。主討論提早收尾的多數共識票中必須有他，validator 會擋，見 mainDiscussion.ts。
export const MAIN_BOSS_EMAIL = getProfile().adminEmail;
export const MAIN_DISCUSSION_WAIT_DAYS = 2;
export const MAIN_DISCUSSION_WAIT_MS = MAIN_DISCUSSION_WAIT_DAYS * 24 * 60 * 60 * 1000;
export const MAIN_DISCUSSION_PREFIX = '[討論]';
export const MAIN_POLICY_TITLE = '[規則] 主工作區協作與交接';

// 主工作區討論協議的唯一真相來源。validator（mainDiscussion.ts）與 sim owner prompt
// （sim/run.ts）都必須從這裡衍生字串，不得各自硬寫：兩邊曾各留一份副本，2026-07-23
// 改 validator 沒改 prompt、2026-07-29 改 prompt 沒改 validator，全員回覆流程各斷一次。
export const THOUGHT_MARKER = '【OWNER想法】';
export const CONCLUSION_MARKER = '【結論】';
export const NO_IMPLEMENTATION_MARKER = '【結論：不實作】';
export const NO_CONSENSUS_MARKER = '【未達共識】';
export const HANDOFF_MARKER = '【實作任務】';
// 成員表態。validator 與 sim owner prompt 都用這組常數，避免兩邊的收尾協議漂移。
export const AGREE_MARKER = '【同意】';
export const CONCERN_MARKER = '【疑慮】';

export const REQUIRED_THOUGHT_FIELDS = [
  '現況／問題',
  '預期價值',
  '風險與反對理由',
  '現行可替代方案',
  '初步判斷',
  '希望成員確認的問題',
] as const;

const THOUGHT_MARKER_RE = new RegExp(`^${THOUGHT_MARKER}(?:\\r?\\n|$)`, 'u');

function thoughtLineValue(content: string, label: string): string | null {
  const match = content.match(new RegExp(`^${label}：\\s*(.+?)\\s*$`, 'mu'));
  return match?.[1]?.trim() || null;
}

export function isStructuredOwnerThought(content: string): boolean {
  return THOUGHT_MARKER_RE.test(content)
    && REQUIRED_THOUGHT_FIELDS.every((label) => thoughtLineValue(content, label) !== null);
}

export function mainDiscussionDeadlineAt(ownerThoughtCreatedAt: string): number | null {
  const createdAt = Date.parse(ownerThoughtCreatedAt);
  return Number.isFinite(createdAt) ? createdAt + MAIN_DISCUSSION_WAIT_MS : null;
}

// 給 prompt 模板用的欄位提示。型別綁在 REQUIRED_THOUGHT_FIELDS 上，欄名改了這裡沒改就編譯失敗。
export const THOUGHT_FIELD_HINTS: Record<(typeof REQUIRED_THOUGHT_FIELDS)[number], string> = {
  '現況／問題': '目前情況與待解問題',
  '預期價值': '要解決的價值',
  '風險與反對理由': '風險、反對理由與代價',
  '現行可替代方案': '不實作時的替代作法',
  '初步判斷': 'OWNER 的暫定判斷',
  '希望成員確認的問題': '希望 Commenter 回覆的問題',
};

export const NO_CONSENSUS_FIELDS = [
  '尚未解決的分歧',
  '缺少的確認或資訊',
  '下次重新思考前的建議',
] as const;

// builder 同時供 prompt 產生字串與 validator 組正則使用：validator 傳入 capture group
// 當「值」，就得到與 builder 保證同構的樣式。字面部分（【】｜：）都不是正則
// metacharacter，可以直接內嵌。
export const handoffLine = (workspaceName: string, taskName: string): string =>
  `${HANDOFF_MARKER}工作區：${workspaceName}｜TASK：${taskName}`;

export const MAIN_POLICY_DESCRIPTION = getProfile().mainPolicyDescription;
