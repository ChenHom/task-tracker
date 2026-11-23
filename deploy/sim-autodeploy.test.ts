import { strict as assert } from 'node:assert';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const scriptPath = join(process.cwd(), 'deploy/sim-autodeploy.sh');

interface CaseOptions {
  seedDist?: string;
  gitStatusTracked?: string;
  gitStatusRuntime?: string;
  advanceHeadAfterWait?: boolean;
  npmLintCode?: number;
  npmBuildCode?: number;
  npmBuildDistContent?: string;
  curlResponses?: string[];
  extraEnv?: Record<string, string>;
}

function runCase(opts: CaseOptions) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'task-tracker-autodeploy-'));
  const binDir = join(tempRoot, 'bin');
  const stateDir = join(tempRoot, 'state');
  const repoDir = join(tempRoot, 'repo');
  const npmCacheDir = join(tempRoot, 'npm-cache');
  const revSeenFile = join(tempRoot, 'rev-seen');
  const curlCountFile = join(tempRoot, 'curl-count');
  const serviceLog = join(tempRoot, 'service.log');
  const notifyLog = join(tempRoot, 'notify.log');
  const oldRev = 'head-before-wait';
  const newRev = 'head-after-wait';

  const writeExecutable = (name: string, body: string) => {
    const filePath = join(binDir, name);
    writeFileSync(filePath, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(filePath, 0o755);
  };

  try {
    for (const directory of [binDir, stateDir, repoDir, npmCacheDir]) {
      mkdirSync(directory, { recursive: true });
    }
    if (opts.seedDist !== undefined) {
      mkdirSync(join(repoDir, 'dist'), { recursive: true });
      writeFileSync(join(repoDir, 'dist/server.js'), opts.seedDist);
    }
    mkdirSync(join(repoDir, 'sim'), { recursive: true });
    writeFileSync(join(repoDir, 'sim/notify-human.sh'), `#!/usr/bin/env bash\nprintf '%s\\n' "$1" >> "${notifyLog}"\n`);
    chmodSync(join(repoDir, 'sim/notify-human.sh'), 0o755);
    writeFileSync(join(stateDir, 'deployed_rev'), 'already-deployed');

    const advanceAfterWait = opts.advanceHeadAfterWait ?? false;
    writeExecutable('git', `
if [[ "\$*" == "rev-parse master" ]]; then
  if [[ "\${TEST_ADVANCE_AFTER_WAIT}" == "1" ]]; then
    if [[ -e "\${TEST_REV_SEEN_FILE}" ]]; then
      printf '%s\\n' "\${TEST_NEW_REV}"
    else
      touch "\${TEST_REV_SEEN_FILE}"
      printf '%s\\n' "\${TEST_OLD_REV}"
    fi
  else
    printf '%s\\n' "\${TEST_NEW_REV}"
  fi
elif [[ "\$*" == "status --porcelain --untracked-files=no" ]]; then
  printf '%s' "\${TEST_GIT_STATUS_TRACKED}"
elif [[ "\$*" == "status --porcelain -- "* ]]; then
  printf '%s' "\${TEST_GIT_STATUS_RUNTIME}"
else
  exit 2
fi
`);

    writeExecutable('npm', `
if [[ "\$*" == "run lint" ]]; then
  printf 'lint\\n' >> "\${TEST_SERVICE_LOG}"
  exit "\${TEST_NPM_LINT_CODE}"
elif [[ "\$*" == "run build" ]]; then
  printf 'build\\n' >> "\${TEST_SERVICE_LOG}"
  if [[ -n "\${TEST_BUILD_DIST_CONTENT}" ]]; then
    mkdir -p "\${TEST_REPO_DIR}/dist"
    printf '%s' "\${TEST_BUILD_DIST_CONTENT}" > "\${TEST_REPO_DIR}/dist/server.js"
  fi
  exit "\${TEST_NPM_BUILD_CODE}"
else
  exit 2
fi
`);

    writeExecutable('systemctl', `
if [[ "\$1" == "--user" && "\$2" == "restart" ]]; then
  printf 'restart\\n' >> "\${TEST_SERVICE_LOG}"
else
  exit 2
fi
`);
    writeExecutable('pgrep', 'exit 1');
    writeExecutable('sleep', 'exit 0');

    const curlResponses = opts.curlResponses ?? [`{"status":"ok","db":true,"rev":"${newRev}"}`];
    const curlResponsesFile = join(tempRoot, 'curl-responses.json');
    writeFileSync(curlResponsesFile, JSON.stringify(curlResponses));
    writeExecutable('curl', `
idx=0
if [[ -e "\${TEST_CURL_COUNT_FILE}" ]]; then
  idx=$(cat "\${TEST_CURL_COUNT_FILE}")
fi
echo $((idx + 1)) > "\${TEST_CURL_COUNT_FILE}"
node -e "
  const arr = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'));
  const i = Number(process.argv[2]);
  process.stdout.write(arr[Math.min(i, arr.length - 1)]);
" "\${TEST_CURL_RESPONSES_FILE}" "\${idx}"
`);

    const result = spawnSync('bash', [scriptPath], {
      cwd: repoDir,
      env: {
        ...process.env,
        PATH: `${binDir}:${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
        npm_config_cache: npmCacheDir,
        SIM_AUTODEPLOY_REPO: repoDir,
        SIM_AUTODEPLOY_STATE_DIR: stateDir,
        SIM_AUTODEPLOY_HEALTH_URL: 'http://test.invalid/api/health',
        SIM_AUTODEPLOY_HEALTH_RETRIES: '2',
        SIM_AUTODEPLOY_HEALTH_INTERVAL: '0',
        TEST_NEW_REV: newRev,
        TEST_OLD_REV: oldRev,
        TEST_ADVANCE_AFTER_WAIT: advanceAfterWait ? '1' : '0',
        TEST_REV_SEEN_FILE: revSeenFile,
        TEST_GIT_STATUS_TRACKED: opts.gitStatusTracked ?? '',
        TEST_GIT_STATUS_RUNTIME: opts.gitStatusRuntime ?? '',
        TEST_NPM_LINT_CODE: String(opts.npmLintCode ?? 0),
        TEST_NPM_BUILD_CODE: String(opts.npmBuildCode ?? 0),
        TEST_BUILD_DIST_CONTENT: opts.npmBuildDistContent ?? '',
        TEST_REPO_DIR: repoDir,
        TEST_SERVICE_LOG: serviceLog,
        TEST_CURL_COUNT_FILE: curlCountFile,
        TEST_CURL_RESPONSES_FILE: curlResponsesFile,
        ...(opts.extraEnv ?? {}),
      },
      encoding: 'utf8',
    });

    return {
      status: result.status,
      stderr: result.stderr,
      deployedRev: readFileSync(join(stateDir, 'deployed_rev'), 'utf8').trim(),
      deployLog: existsSync(join(stateDir, 'deploy.log')) ? readFileSync(join(stateDir, 'deploy.log'), 'utf8') : '',
      serviceLog: existsSync(serviceLog) ? readFileSync(serviceLog, 'utf8') : '',
      notifyLog: existsSync(notifyLog) ? readFileSync(notifyLog, 'utf8') : '',
      distServer: existsSync(join(repoDir, 'dist/server.js')) ? readFileSync(join(repoDir, 'dist/server.js'), 'utf8') : null,
      revSeenExists: existsSync(revSeenFile),
      newRev,
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

// 1. Refreshes HEAD after sweep wait & deploys cleanly
{
  const out = runCase({ advanceHeadAfterWait: true });
  assert.equal(out.status, 0, `autodeploy should refresh HEAD after wait: ${out.stderr}`);
  assert.equal(out.deployedRev, out.newRev);
  assert.match(out.deployLog, new RegExp(`deployed OK rev=${out.newRev}`));
  assert.equal(out.serviceLog, 'lint\nbuild\nrestart\n');
  assert.ok(out.revSeenExists);
}

// 2. Dirty worktree refuses deployment before lint/build/restart
{
  const out = runCase({ gitStatusTracked: ' M src/server.ts\n' });
  assert.equal(out.status, 1);
  assert.equal(out.serviceLog, '');
  assert.equal(out.deployedRev, 'already-deployed');
  assert.match(out.deployLog, /DIRTY WORKTREE/);
  assert.match(out.notifyLog, /工作樹有未提交變更/);
}

// 3. Lint failure blocks build and restart
{
  const out = runCase({ npmLintCode: 1 });
  assert.equal(out.status, 1);
  assert.equal(out.serviceLog, 'lint\n');
  assert.equal(out.deployedRev, 'already-deployed');
  assert.match(out.deployLog, /LINT FAILED/);
  assert.match(out.notifyLog, /lint FAILED/);
}

// 4. Build failure restores previous dist/ without restarting
{
  const out = runCase({
    seedDist: 'good-old-dist',
    npmBuildCode: 1,
    npmBuildDistContent: 'partial-broken-dist',
  });
  assert.equal(out.status, 1);
  assert.equal(out.serviceLog, 'lint\nbuild\n');
  assert.equal(out.distServer, 'good-old-dist');
  assert.equal(out.deployedRev, 'already-deployed');
  assert.match(out.deployLog, /BUILD FAILED/);
  assert.match(out.notifyLog, /build FAILED/);
}

// 5. Health readback mismatch triggers automatic dist/ rollback & restart
{
  const out = runCase({
    seedDist: 'good-old-dist',
    npmBuildDistContent: 'bad-runtime-dist',
    curlResponses: [
      '{"status":"ok","db":false,"rev":"bad"}',
      '{"status":"ok","db":true,"rev":"wrong-rev"}',
      '{"status":"ok","db":true,"rev":"already-deployed"}',
    ],
  });
  assert.equal(out.status, 1);
  assert.equal(out.serviceLog, 'lint\nbuild\nrestart\nrestart\n');
  assert.equal(out.distServer, 'good-old-dist');
  assert.equal(out.deployedRev, 'already-deployed');
  assert.match(out.deployLog, /READBACK MISMATCH/);
  assert.match(out.deployLog, /ROLLBACK dist restored service_health=ok/);
  assert.match(out.notifyLog, /已回復舊版 dist/);
}

// 6. Pilot dry-run skips restart and logs health_rev
{
  const out = runCase({
    extraEnv: {
      SIM_AUTODEPLOY_SKIP_RESTART: '1',
      SIM_AUTODEPLOY_SKIP_BUS_CHECK: '1',
    },
  });
  assert.equal(out.status, 0, `pilot dry-run should succeed: ${out.stderr}`);
  assert.equal(out.serviceLog, 'lint\nbuild\n');
  assert.equal(out.deployedRev, 'already-deployed');
  assert.match(out.deployLog, new RegExp(`PILOT DRY RUN active=skipped/skipped health_rev=${out.newRev}`));
}

console.log('sim-autodeploy.test.ts OK');
