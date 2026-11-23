import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { db } from './db';
import { createUser, destroySessionsForUser, getUserIdByEmail, hashPassword } from './auth';
import { CommandError, resetProjections } from './eventStore';
import { getMemberRole, inviteMember, joinWorkspace, registerMemberProjections } from './member';
import { bootstrapMainWorkspace } from './mainWorkspace';
import { createWorkspace, registerWorkspaceProjections } from './workspace';
import { registerTaskProjections } from './task';
import { registerNotificationProjections } from './notification';
import { registerGoalProjections } from './goal';
import { getProfile } from './profile';
import { seedUsers, type SeedResult } from './seed';

export interface InitHostOptions {
  adminPassword?: string;
  agentPassword?: string;
  workspaceName?: string;
}

export interface InitHostResult {
  seed: SeedResult;
  workspaceId: string | null;
  joinedAgentEmails: string[];
}

export function joinProfileAgentsToWorkspace(workspaceId: string, actorId: string, database = db): string[] {
  const profile = getProfile();
  const joined: string[] = [];
  for (const agent of profile.agents) {
    const agentUserId = getUserIdByEmail(agent.email, database);
    if (!agentUserId) continue;
    if (getMemberRole(workspaceId, agentUserId, database)) {
      joined.push(agent.email);
      continue;
    }
    const targetRole = agent.role === 'owner' ? 'Admin' : 'Member';
    try {
      joinWorkspace(agentUserId, workspaceId, database);
    } catch (err) {
      if (!(err instanceof CommandError)) throw err;
      inviteMember(actorId, workspaceId, agentUserId, targetRole, database);
      joinWorkspace(agentUserId, workspaceId, database);
    }
    joined.push(agent.email);
  }
  return joined;
}

export function initHost(options: InitHostOptions = {}, database = db): InitHostResult {
  const seed = seedUsers(database, {
    adminPassword: options.adminPassword,
    agentPassword: options.agentPassword,
  });
  bootstrapMainWorkspace(database);

  let workspaceId: string | null = null;
  let joinedAgentEmails: string[] = [];
  const wsName = options.workspaceName?.trim();
  if (wsName) {
    const profile = getProfile();
    const adminId = getUserIdByEmail(profile.adminEmail, database);
    if (!adminId) throw new CommandError(`找不到系統管理者帳號：${profile.adminEmail}`);
    const existing = database
      .prepare("SELECT workspace_id FROM workspaces_read_model WHERE name = ? AND status = 'active' LIMIT 1")
      .get(wsName) as { workspace_id: string } | undefined;
    workspaceId = existing ? existing.workspace_id : createWorkspace(adminId, wsName, database);
    joinedAgentEmails = joinProfileAgentsToWorkspace(workspaceId, adminId, database);
  }

  return { seed, workspaceId, joinedAgentEmails };
}

export function addUserAccount(email: string, name: string, password?: string, database = db): {
  id: string;
  email: string;
  name: string;
  password: string;
} {
  const norm = email.trim().toLowerCase();
  const displayName = name.trim();
  const resolvedPassword = password ?? randomBytes(12).toString('base64url');
  const id = createUser(norm, displayName, resolvedPassword, database);
  return { id, email: norm, name: displayName, password: resolvedPassword };
}

export function resetUserPassword(email: string, password?: string, database = db): {
  email: string;
  password: string;
} {
  const norm = email.trim().toLowerCase();
  const userId = getUserIdByEmail(norm, database);
  if (!userId) throw new CommandError(`找不到使用者：${norm}`);
  const resolvedPassword = password ?? randomBytes(12).toString('base64url');
  database.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(resolvedPassword), userId);
  destroySessionsForUser(userId, database);
  return { email: norm, password: resolvedPassword };
}

function registerAllProjections(): void {
  resetProjections();
  registerWorkspaceProjections();
  registerMemberProjections();
  registerTaskProjections();
  registerNotificationProjections();
  registerGoalProjections();
}

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

if (require.main === module) {
  registerAllProjections();
  const args = process.argv.slice(2);
  const passwordFlag = flagValue(args, '--password');

  if (args.includes('--add-user')) {
    const idx = args.indexOf('--add-user');
    const email = args[idx + 1];
    const name = args[idx + 2];
    if (!email || !name) {
      console.error('用法: npm run init:host -- --add-user <email> <name> [--password <pw>]');
      process.exit(1);
    }
    const created = addUserAccount(email, name, passwordFlag);
    console.log(`Created user ${created.email} (${created.name}) id=${created.id} password=${created.password}`);
    process.exit(0);
  }

  if (args.includes('--reset-password')) {
    const email = flagValue(args, '--reset-password');
    if (!email) {
      console.error('用法: npm run init:host -- --reset-password <email> [--password <pw>]');
      process.exit(1);
    }
    const updated = resetUserPassword(email, passwordFlag);
    console.log(`Reset password for ${updated.email}: password=${updated.password}`);
    process.exit(0);
  }

  if (args.includes('--join-agents')) {
    const workspaceId = flagValue(args, '--join-agents');
    if (!workspaceId) {
      console.error('用法: npm run init:host -- --join-agents <workspaceId>');
      process.exit(1);
    }
    const profile = getProfile();
    const adminId = getUserIdByEmail(profile.adminEmail);
    if (!adminId) {
      console.error(`找不到管理者帳號：${profile.adminEmail}`);
      process.exit(1);
    }
    const joined = joinProfileAgentsToWorkspace(workspaceId, adminId);
    console.log(`Workspace ${workspaceId} agents ready: ${joined.join(', ')}`);
    process.exit(0);
  }

  const workspaceName = flagValue(args, '--workspace');
  const adminPassword = flagValue(args, '--admin-password');
  const agentPassword = flagValue(args, '--agent-password');
  const result = initHost({ adminPassword, agentPassword, workspaceName });
  console.log(`Host initialized (profile=${result.seed.profile}, created=${result.seed.created.length}, existing=${result.seed.existingEmails.length})`);
  for (const acc of result.seed.created) {
    console.log(`  [NEW] ${acc.email} (${acc.name}, ${acc.role}) password=${acc.password}`);
  }
  for (const email of result.seed.existingEmails) {
    console.log(`  [OK]  ${email} (already exists)`);
  }
  if (result.workspaceId) {
    console.log(`  [WS]  ${workspaceName} (${result.workspaceId}) agents=[${result.joinedAgentEmails.join(', ')}]`);
  }
}
