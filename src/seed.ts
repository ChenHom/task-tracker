import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { db } from './db';
import { createUser } from './auth';
import { CommandError } from './eventStore';
import { syncAgents } from './agent';
import { getProfile, type ProfileName } from './profile';

const LEGACY_COUNT = 30;
const LEGACY_PASSWORD = 'test1234';

const FIXED_NAMES: Record<string, string> = {
  'user01@test.local': '阿哲',
  'user02@test.local': '小美',
  'user03@test.local': '阿凱',
  'user04@test.local': '婷婷',
  'user05@test.local': '大熊',
  'user06@test.local': '小芸',
  'user09@test.local': '老闆', // 真人使用者在看板上的身份；sim owner 視其留言為最高指示
};

const RANDOM_NAME_POOL = [
  '小明',
  '小華',
  '小安',
  '小宇',
  '小晴',
  '小杰',
  '阿哲',
  '阿倫',
  '阿翔',
  '阿豪',
  '佳佳',
  '雅婷',
  '怡君',
  '志明',
  '家豪',
  '冠宇',
  '宜蓁',
  '佩珊',
  '柏翰',
  '采薇',
];

function randomName(): string {
  return RANDOM_NAME_POOL[Math.floor(Math.random() * RANDOM_NAME_POOL.length)];
}

function backfillSeedName(email: string, name: string, force: boolean, database = db): void {
  if (force) {
    database.prepare('UPDATE users SET name = ? WHERE email = ?').run(name, email);
    return;
  }
  database.prepare("UPDATE users SET name = ? WHERE email = ? AND (trim(name) = '' OR name = '未命名')").run(name, email);
}

export interface SeedOptions {
  adminPassword?: string;
  agentPassword?: string;
}

export interface SeedCreatedAccount {
  email: string;
  name: string;
  role: string;
  password: string;
}

export interface SeedResult {
  profile: ProfileName;
  created: SeedCreatedAccount[];
  existingEmails: string[];
}

// idempotent：email 固定可預期，重複執行時 createUser 對已存在的 email 丟 CommandError，直接跳過。
export function seedUsers(database = db, options: SeedOptions = {}): SeedResult {
  const profile = getProfile();
  const created: SeedCreatedAccount[] = [];
  const existingEmails: string[] = [];

  if (profile.seedExtraDemoUsers) {
    for (let i = 1; i <= LEGACY_COUNT; i++) {
      const email = `user${String(i).padStart(2, '0')}@test.local`;
      const name = FIXED_NAMES[email] ?? randomName();
      try {
        createUser(email, name, LEGACY_PASSWORD, database);
        created.push({ email, name, role: email === profile.adminEmail ? 'admin' : 'user', password: LEGACY_PASSWORD });
      } catch (e) {
        if (!(e instanceof CommandError)) throw e;
        backfillSeedName(email, name, email in FIXED_NAMES, database);
        existingEmails.push(email);
      }
    }
    syncAgents(database, profile);
    return { profile: profile.name, created, existingEmails };
  }

  const adminPassword =
    options.adminPassword
    ?? process.env.TASK_TRACKER_ADMIN_PASSWORD
    ?? process.env.TASK_TRACKER_SEED_PASSWORD
    ?? randomBytes(12).toString('base64url');
  const agentPassword =
    options.agentPassword
    ?? process.env.TASK_TRACKER_AGENT_PASSWORD
    ?? process.env.TASK_TRACKER_SEED_PASSWORD
    ?? randomBytes(12).toString('base64url');

  const accounts: SeedCreatedAccount[] = [
    { email: profile.adminEmail, name: profile.adminName, role: 'system-admin', password: adminPassword },
    ...profile.agents.map((agent) => ({
      email: agent.email,
      name: agent.name,
      role: `agent:${agent.specialty}`,
      password: agentPassword,
    })),
  ];

  for (const account of accounts) {
    try {
      createUser(account.email, account.name, account.password, database);
      created.push(account);
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      backfillSeedName(account.email, account.name, true, database);
      existingEmails.push(account.email);
    }
  }
  syncAgents(database, profile);
  return { profile: profile.name, created, existingEmails };
}

if (require.main === module) {
  const result = seedUsers();
  if (result.profile === 'legacy') {
    console.log(`Seeded ${LEGACY_COUNT} users (user01@test.local ~ user${LEGACY_COUNT}@test.local, password: ${LEGACY_PASSWORD})`);
  } else {
    console.log(`Seeded profile=${result.profile} (created=${result.created.length}, existing=${result.existingEmails.length})`);
    for (const acc of result.created) {
      console.log(`  [NEW] ${acc.email} (${acc.name}, ${acc.role}) password=${acc.password}`);
    }
    for (const email of result.existingEmails) {
      console.log(`  [OK]  ${email} (already exists)`);
    }
  }
}
