import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 无障碍字幕稿端到端验收：
// 导入重叠稿 -> 规划时段/空间与冲突 -> 编辑放行 review 冲突 -> 签发 WebVTT 包
// -> 接收端复核排版限制与关键声响保留 -> 无法满足的时段被明确拦截。
const workspace = fileURLToPath(new URL('..', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'access-release-'));
const exportsDir = join(folder, 'exports');
const scope = [workspace];
const deskFixture = join(workspace, 'fixtures', 'access-desk.json');
const conflictFixture = join(workspace, 'fixtures', 'access-conflict.json');
const cli = join(workspace, 'dist', 'cli.js');

function cliRun(args, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: workspace, encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(status === 0 ? result.stdout : result.stderr);
}

try {
  // 1. 规划：两类抢话对白与敲门/对白重叠都保留，背景人群声被省去。
  const plan = cliRun(['access-inspect', deskFixture]);
  assert.equal(plan.ready, true);
  assert.equal(plan.stats.blocks, 8);
  assert.equal(plan.stats.omitted, 1);
  assert.equal(plan.omitted[0].id, 'b-crowd');
  const byId = new Map(plan.blocks.map(block => [block.id, block]));
  assert.equal(byId.get('d-lin-bell').space.lane, 'bottom');
  assert.equal(byId.get('k-knock').space.lane, 'top');
  assert.equal(byId.get('d-mei-signal').space.lane, 'bottom');
  assert.equal(byId.get('d-lin-reply').space.lane, 'top');
  assert.equal(plan.conflicts.filter(c => c.code === 'reading_overload').length, 3);

  // 别名入口同样可用。
  const alias = cliRun(['sdh-inspect', deskFixture]);
  assert.equal(alias.stats.blocks, 8);

  // 2. 编辑对三个联合阅读 review 冲突提交放行决定（硬性冲突不能这样处理）。
  const decisionsFile = join(folder, 'decisions.json');
  writeFileSync(decisionsFile, JSON.stringify({
    decisions: plan.conflicts
      .filter(conflict => conflict.severity === 'review')
      .map(conflict => ({
        conflict: conflict.id,
        reviewer: 'access-editor',
        reason: '已在审片时核对同屏阅读负荷，关键对白与声响全部保留',
      })),
  }));

  // 3. 签发发给播放方的 WebVTT 包。
  const released = cliRun(['access-export', deskFixture, exportsDir, decisionsFile]);
  assert.equal(released.summary.cues, 8);
  assert.equal(released.summary.keySoundsRetained, 2);
  assert.equal(released.summary.keySoundsTotal, 2);
  assert.equal(released.summary.waived, 3);

  // 4. 接收端按清单复核：哈希、排版限制、关键声响保留。
  const received = cliRun(['access-verify', released.output]);
  assert.equal(received.cues, 8);
  assert.equal(received.regions, 2);
  assert.deepEqual(received.keySounds.missing, []);
  assert.deepEqual(received.keyDialogue.missing, []);
  assert.deepEqual(received.layoutViolations, []);
  assert.equal(received.delivery, released.delivery);

  // 清单 SHA-256 可从独立渠道核对。
  const hashCheck = cliRun(['access-verify', released.output, received.manifestHash]);
  assert.equal(hashCheck.delivery, released.delivery);

  // 5. 无法同时满足的时段：导出被拦截，编辑拿到具体冲突明细。
  const blocked = cliRun(['access-export', conflictFixture, join(folder, 'conflict-out')], 1);
  assert.equal(blocked.error, 'access_conflicts');
  assert.ok(blocked.details.conflicts.length >= 5);
  const codes = new Set(blocked.details.conflicts.map(conflict => conflict.code));
  assert.ok(codes.has('attribution_confusion'));
  assert.ok(codes.has('screen_capacity'));
  const named = blocked.details.conflicts.find(c => c.message.includes('c-d2'));
  assert.ok(named, '冲突明细应点名待处理条目');

  console.log(JSON.stringify({
    episode: plan.episode,
    cues: received.cues,
    regions: received.regions,
    retainedKeySounds: received.keySounds.retained,
    retainedKeyDialogue: received.keyDialogue.retained,
    omittedBackground: plan.omitted.map(item => item.id),
    conflictsReported: plan.conflicts.length,
    blockedConflictCodes: [...codes],
    verifiedDelivery: received.delivery,
  }, null, 2));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
