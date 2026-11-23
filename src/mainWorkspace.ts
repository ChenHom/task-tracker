import type { DatabaseSync } from 'node:sqlite';
import { db } from './db';
import { getUserIdByEmail } from './auth';
import { appendEvent, CommandError } from './eventStore';
import { buildMetadata as meta } from './requestContext';
import {
  changeMemberRole,
  getMemberRole,
  inviteMember,
  joinWorkspace,
  removeMainWorkspaceMember,
  seedOwner,
  syncObserverAdmin,
} from './member';
import {
  MAIN_POLICY_TITLE,
  MAIN_WORKSPACE_ID,
  MAIN_WORKSPACE_NAME,
} from './mainWorkspacePolicy';
import { getProfile } from './profile';
import { changeTaskDescription, createTask, listTasks, normalizeMainDiscussion } from './task';
import { getWorkspaceStatus, renameWorkspace } from './workspace';

function mainOwner(database: DatabaseSync): string {
  const profile = getProfile();
  if (getWorkspaceStatus(MAIN_WORKSPACE_ID, database) !== 'active') {
    throw new CommandError('主工作區不存在或不是 active');
  }
  const ownerId = getUserIdByEmail(profile.mainOwnerEmail, database);
  if (!ownerId || getMemberRole(MAIN_WORKSPACE_ID, ownerId, database) !== 'Owner') {
    throw new CommandError(`${profile.mainOwnerLabel} 不存在或不是主工作區 Owner`);
  }
  return ownerId;
}

function ensureMainRole(ownerId: string, userId: string, database: DatabaseSync): void {
  const profile = getProfile();
  const row = database.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string } | undefined;
  const expectedRole = row?.email === profile.adminEmail ? 'Admin' : 'Commenter';
  const role = getMemberRole(MAIN_WORKSPACE_ID, userId, database);
  if (role === expectedRole) return;
  if (role) {
    changeMemberRole(ownerId, MAIN_WORKSPACE_ID, userId, expectedRole, database);
    return;
  }

  try {
    joinWorkspace(userId, MAIN_WORKSPACE_ID, database);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    inviteMember(ownerId, MAIN_WORKSPACE_ID, userId, expectedRole, database);
    joinWorkspace(userId, MAIN_WORKSPACE_ID, database);
  }
  if (getMemberRole(MAIN_WORKSPACE_ID, userId, database) !== expectedRole) {
    changeMemberRole(ownerId, MAIN_WORKSPACE_ID, userId, expectedRole, database);
  }
}

function isMainWorkspaceSyncUser(userId: string, database: DatabaseSync): boolean {
  const syncEmails = new Set(getProfile().mainWorkspaceSyncEmails);
  const row = database.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string } | undefined;
  return !!row && syncEmails.has(row.email);
}

export function syncMainWorkspaceUser(userId: string, database = db): void {
  const ownerId = mainOwner(database);
  if (userId === ownerId) return;
  if (isMainWorkspaceSyncUser(userId, database)) ensureMainRole(ownerId, userId, database);
  else removeMainWorkspaceMember(ownerId, userId, database);
}

export function syncMainWorkspace(database = db): void {
  const profile = getProfile();
  const ownerId = mainOwner(database);
  const workspace = database
    .prepare('SELECT name FROM workspaces_read_model WHERE workspace_id = ?')
    .get(MAIN_WORKSPACE_ID) as { name: string };
  if (workspace.name !== MAIN_WORKSPACE_NAME) {
    renameWorkspace(ownerId, MAIN_WORKSPACE_ID, MAIN_WORKSPACE_NAME, database);
  }

  const users = database.prepare('SELECT id FROM users').all() as unknown as Array<{ id: string }>;
  for (const user of users) {
    if (user.id === ownerId) continue;
    if (isMainWorkspaceSyncUser(user.id, database)) ensureMainRole(ownerId, user.id, database);
    else removeMainWorkspaceMember(ownerId, user.id, database);
  }
  syncObserverAdmin(database);

  const tasks = listTasks(MAIN_WORKSPACE_ID, database);
  for (const task of tasks) {
    if (task.status !== 'Archived' && task.title !== MAIN_POLICY_TITLE) {
      normalizeMainDiscussion(ownerId, task.task_id, database);
    }
  }

  const policy = tasks.find((task) => task.status !== 'Archived' && task.title === MAIN_POLICY_TITLE);
  if (!policy) {
    createTask(
      ownerId,
      MAIN_WORKSPACE_ID,
      { title: MAIN_POLICY_TITLE, description: profile.mainPolicyDescription },
      database,
    );
  } else if (policy.description !== profile.mainPolicyDescription) {
    changeTaskDescription(ownerId, policy.task_id, profile.mainPolicyDescription, database);
  }
}

// 新主機初始化用：在乾淨資料庫建立固定 UUID 的主協作工作區，指派主控／Owner 並同步成員與規則任務。
export function bootstrapMainWorkspace(database = db): void {
  const profile = getProfile();
  const ownerId = getUserIdByEmail(profile.mainOwnerEmail, database);
  if (!ownerId) {
    throw new CommandError(`${profile.mainOwnerLabel} 帳號不存在，請先執行 seedUsers`);
  }
  if (getWorkspaceStatus(MAIN_WORKSPACE_ID, database) === null) {
    appendEvent('Workspace', MAIN_WORKSPACE_ID, 0, 'workspace.created', { name: MAIN_WORKSPACE_NAME }, meta(ownerId), database);
    seedOwner(MAIN_WORKSPACE_ID, ownerId, database);
  }
  syncMainWorkspace(database);
}
