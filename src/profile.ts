export type ProfileName = 'legacy' | 'orchestrator';

export const AGENT_SPECIALTIES = ['orchestrator', 'implementer', 'qa', 'knowledge', 'general'] as const;
export type AgentSpecialty = (typeof AGENT_SPECIALTIES)[number];

export interface KnowledgeSourceConfig {
  type: 'external_rag';
  queryMethod: 'skill';
  preserveSourceAndVersion: boolean;
}

export interface ProfileAgentDefinition {
  email: string;
  name: string;
  role: 'owner' | 'member';
  specialty: AgentSpecialty;
  summary: string;
  skills: string[];
  primaryAdapter: 'claude' | 'codex' | 'agy';
  primaryModel: string;
  fallbackAdapter?: 'claude' | 'codex' | 'agy';
  fallbackModel?: string;
  knowledgeSource?: KnowledgeSourceConfig;
}

export interface RuntimeProfile {
  name: ProfileName;
  adminEmail: string;
  adminName: string;
  mainOwnerEmail: string;
  mainOwnerLabel: string;
  mainWorkspaceSyncEmails: readonly string[];
  mainPolicyDescription: string;
  earlyConsensusCount: number;
  earlyConsensusLabel: string;
  autoAddAdminToAllWorkspaces: boolean;
  seedExtraDemoUsers: boolean;
  loginHint: string;
  agents: readonly ProfileAgentDefinition[];
}

const LEGACY_AGENTS: readonly ProfileAgentDefinition[] = [
  {
    email: 'user01@test.local',
    name: '阿哲',
    role: 'owner',
    specialty: 'orchestrator',
    summary: 'Goal scoping, synthesis, review and delivery decisions',
    skills: ['planning', 'review', 'delivery'],
    primaryAdapter: 'claude',
    primaryModel: 'claude-sonnet-5-5',
    fallbackAdapter: 'codex',
    fallbackModel: 'gpt-5.6-sol',
  },
  {
    email: 'user02@test.local',
    name: '小美',
    role: 'member',
    specialty: 'general',
    summary: 'Small auth and security fixes with focused tests',
    skills: ['auth', 'security', 'api', 'tests'],
    primaryAdapter: 'codex',
    primaryModel: 'gpt-5.6-sol',
  },
  {
    email: 'user03@test.local',
    name: '阿凱',
    role: 'member',
    specialty: 'general',
    summary: 'Cross-file and architectural implementation',
    skills: ['architecture', 'backend', 'state'],
    primaryAdapter: 'codex',
    primaryModel: 'gpt-5.6-terra',
  },
  {
    email: 'user04@test.local',
    name: '婷婷',
    role: 'member',
    specialty: 'general',
    summary: 'File IO and defensive implementation',
    skills: ['file', 'io', 'backend'],
    primaryAdapter: 'codex',
    primaryModel: 'gpt-5.6-luna',
  },
  {
    email: 'user05@test.local',
    name: '大熊',
    role: 'member',
    specialty: 'general',
    summary: 'Small changes with current-state verification',
    skills: ['verification', 'tests', 'maintenance'],
    primaryAdapter: 'codex',
    primaryModel: 'gpt-5.6-luna',
  },
  {
    email: 'user06@test.local',
    name: '小芸',
    role: 'member',
    specialty: 'general',
    summary: 'Frontend interaction, responsive UI and browser verification',
    skills: ['frontend', 'ui', 'browser', 'responsive'],
    primaryAdapter: 'codex',
    primaryModel: 'gpt-5.6-sol',
  },
];

const ORCHESTRATOR_AGENTS: readonly ProfileAgentDefinition[] = [
  {
    email: 'orchestrator@task-tracker.local',
    name: '主控 Agent',
    role: 'owner',
    specialty: 'orchestrator',
    summary: '拆解需求、建立與派發 task、追蹤進度，依 QA 結果決定結案或退回',
    skills: ['orchestration', 'planning', 'dispatch', 'review', 'delivery'],
    primaryAdapter: 'claude',
    primaryModel: 'claude-sonnet-5-5',
    fallbackAdapter: 'codex',
    fallbackModel: 'gpt-5.6-sol',
  },
  {
    email: 'builder@task-tracker.local',
    name: '實作 Agent',
    role: 'member',
    specialty: 'implementer',
    summary: '執行開發、提交變更與驗證證據',
    skills: ['implementation', 'coding', 'git', 'verification'],
    primaryAdapter: 'codex',
    primaryModel: 'gpt-5.6-sol',
  },
  {
    email: 'qa@task-tracker.local',
    name: 'QA Agent',
    role: 'member',
    specialty: 'qa',
    summary: '獨立檢查成果、執行測試、回報缺陷，不通過交回主控 Agent 安排修正',
    skills: ['qa', 'testing', 'regression', 'verification'],
    primaryAdapter: 'claude',
    primaryModel: 'claude-sonnet-5-5',
  },
  {
    email: 'knowledge@task-tracker.local',
    name: '知識管理 Agent',
    role: 'member',
    specialty: 'knowledge',
    summary: '透過外部 RAG 系統與查詢 skill 整理、更新並提供專案文件，保留來源與版本，支援其他 Agent',
    skills: ['knowledge', 'rag', 'documentation', 'versioning'],
    primaryAdapter: 'claude',
    primaryModel: 'claude-sonnet-5-5',
    knowledgeSource: {
      type: 'external_rag',
      queryMethod: 'skill',
      preserveSourceAndVersion: true,
    },
  },
];

const LEGACY_POLICY_DESCRIPTION = [
  '此處供目前七位成員提出工作問題、改善方向與優化想法；只討論，不直接實作。',
  '所有成員都可建立 Todo 討論與留言；user01 先留下 OWNER想法，成員隨時可以回覆。',
  '完整 OWNER想法建立固定 2 天期限；期限前須有四位不同成員留下「【同意】」，且必含 user09，才可收尾。',
  '期限到後，user01 可依「【結論】」「【結論：不實作】」或「【未達共識】」將 Todo 直接完成為 Done；系統不追蹤缺席或提供期限 UI。',
  '需要實作時在對應工作區另建 TASK，原討論只記錄工作區與 TASK 名稱，不提供連結。',
].join('\n');

function buildOrchestratorPolicyDescription(adminName: string): string {
  return [
    `此處供系統管理者（${adminName}）與四位協作 Agent（主控、實作、QA、知識管理）對齊需求與架構；只討論，不直接實作。`,
    `所有成員都可建立 Todo 討論與留言；主控 Agent 先留下 OWNER想法，各專業 Agent 與 ${adminName} 隨時可以回覆。`,
    `完整 OWNER想法建立固定 2 天期限；期限前須有三位不同成員留下「【同意】」，且必含 ${adminName}，才可收尾。`,
    '期限到後，主控 Agent 可依「【結論】」「【結論：不實作】」或「【未達共識】」將 Todo 直接完成為 Done；知識管理 Agent 依外部 RAG skill 整理文件並保留來源與版本。',
    '需要實作時在對應工作區另建 TASK（主控拆解派工 → 實作 → QA → 主控結案），原討論只記錄工作區與 TASK 名稱，不提供連結。',
  ].join('\n');
}

export function getProfile(overrideName?: string): RuntimeProfile {
  const raw = (overrideName ?? process.env.TASK_TRACKER_PROFILE ?? 'legacy').trim().toLowerCase() || 'legacy';
  if (raw === 'legacy') {
    const mainOwnerEmail = 'user01@test.local';
    const adminEmail = 'user09@test.local';
    return {
      name: 'legacy',
      adminEmail,
      adminName: '老闆',
      mainOwnerEmail,
      mainOwnerLabel: 'user01',
      mainWorkspaceSyncEmails: [
        mainOwnerEmail,
        'user02@test.local',
        'user03@test.local',
        'user04@test.local',
        'user05@test.local',
        'user06@test.local',
        adminEmail,
      ],
      mainPolicyDescription: LEGACY_POLICY_DESCRIPTION,
      earlyConsensusCount: 4,
      earlyConsensusLabel: '四位不同成員',
      autoAddAdminToAllWorkspaces: false,
      seedExtraDemoUsers: true,
      loginHint: '預設帳號: user09@test.local / test1234',
      agents: LEGACY_AGENTS,
    };
  }
  if (raw === 'orchestrator') {
    const adminEmail = process.env.TASK_TRACKER_ADMIN_EMAIL?.trim().toLowerCase() || 'tenno@task-tracker.local';
    const adminName = 'tenno';
    const mainOwnerEmail = 'orchestrator@task-tracker.local';
    return {
      name: 'orchestrator',
      adminEmail,
      adminName,
      mainOwnerEmail,
      mainOwnerLabel: '主控 Agent',
      mainWorkspaceSyncEmails: [
        mainOwnerEmail,
        ...ORCHESTRATOR_AGENTS.filter((a) => a.email !== mainOwnerEmail).map((a) => a.email),
        adminEmail,
      ],
      mainPolicyDescription: buildOrchestratorPolicyDescription(adminName),
      earlyConsensusCount: 3,
      earlyConsensusLabel: '三位不同成員',
      autoAddAdminToAllWorkspaces: true,
      seedExtraDemoUsers: false,
      loginHint: `系統管理者登入識別: ${adminEmail}（非可收信信箱）`,
      agents: ORCHESTRATOR_AGENTS,
    };
  }
  throw new Error(`不支援的 TASK_TRACKER_PROFILE：${raw}`);
}

export function isWorkspaceArchiveManager(email: string | undefined | null, profile = getProfile()): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  return normalized === profile.mainOwnerEmail || normalized === profile.adminEmail;
}
