import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  parseAccessVtt,
  planAccessibility,
  readAccessMaterial,
  readAccessibility,
  renderAccessVtt,
  buildAccessBundle,
  materializeAccessBundle,
  verifyAccessBundle,
  runAccessExport,
  runAccessVerify,
  runAccessInspect,
} from '../dist/accessibility/index.js';
import { parseSrt } from '../dist/episode/track.js';
import { inspect, parseInput } from '../dist/review/inspection.js';
import { sample, temporary } from './support.mjs';

const deskFixture = JSON.parse(readFileSync(new URL('../fixtures/access-desk.json', import.meta.url), 'utf8'));
const conflictFixture = JSON.parse(readFileSync(new URL('../fixtures/access-conflict.json', import.meta.url), 'utf8'));

function planOf(value) {
  return planAccessibility(readAccessMaterial(value));
}

test('accessibility intake enforces the three categories and dialogue attribution', () => {
  const draft = readAccessibility(deskFixture);
  assert.equal(draft.items.length, 9);
  assert.deepEqual(draft.layout.lanes.map(lane => lane.id), ['bottom', 'top']);
  assert.throws(() => readAccessibility({
    locale: 'en',
    items: [{ id: 'x1', category: 'dialogue', start: 0, end: 1000, text: 'Hello' }],
  }), { code: 'attribution_missing' });
  assert.throws(() => readAccessibility({
    locale: 'en',
    items: [{ id: 'x1', category: 'narration', start: 0, end: 1000, text: 'x' }],
  }), { code: 'invalid_choice' });
  assert.throws(() => readAccessibility({
    locale: 'en',
    items: [
      { id: 'x1', category: 'background', start: 0, end: 1000, text: 'x' },
      { id: 'x1', category: 'background', start: 1000, end: 2000, text: 'y' },
    ],
  }), { code: 'duplicate_id' });
  // 无障碍稿允许重叠；普通 SRT 轨仍然拒绝重叠输入。
  const overlapping = readAccessibility(conflictFixture);
  assert.equal(overlapping.items.length, 3);
  const srt = '1\n00:00:01,000 --> 00:00:03,000\nA\n\n2\n00:00:02,000 --> 00:00:04,000\nB\n';
  assert.throws(() => parseSrt(srt, 0), { code: 'overlap' });
  // 完整材料包装也能识别 accessibility 段，语种从 track 回退。
  const material = sample();
  material.accessibility = deskFixture;
  const parsed = parseInput(material);
  assert.ok(parsed.accessibility);
  assert.equal(parsed.accessibility.locale, 'en');
});

test('planner preserves both overlapping speakers in distinct spaces and traces timing/space', () => {
  const plan = planOf(deskFixture);
  assert.equal(plan.schema, 1);
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.stats, {
    items: 9, dialogue: 4, narrative: 2, background: 3, critical: 6,
    blocks: 8, omitted: 1, moved: 1, extended: 2,
    conflictsBlock: 0, conflictsReview: 3, peakConcurrent: 2, lanes: 2,
  });
  const byId = new Map(plan.blocks.map(block => [block.id, block]));
  const bell = byId.get('d-lin-bell');
  const knock = byId.get('k-knock');
  assert.equal(bell.space.lane, 'bottom');
  assert.deepEqual(bell.presentation, { start: 1000, end: 2600 });
  assert.match(bell.lines[0], /^Lin: /u);
  assert.equal(knock.space.lane, 'top');
  assert.deepEqual(knock.presentation, { start: 1200, end: 2150 });
  assert.ok(knock.adjustments.some(a => a.startsWith('extend-end:')));
  // 敲门与对白同一刻：占用轨迹显示两块在不同字幕空间。
  const mid = plan.occupancy.find(segment => segment.start === 1200 && segment.end === 2150);
  assert.ok(mid);
  assert.deepEqual(mid.active.map(entry => [entry.id, entry.lane]).sort(), [
    ['d-lin-bell', 'bottom'], ['k-knock', 'top'],
  ]);
  // 抢话的两句回应都保留，且分属不同空间、归属不互换。
  const mei = byId.get('d-mei-signal');
  const reply = byId.get('d-lin-reply');
  assert.equal(mei.space.lane, 'bottom');
  assert.equal(mei.speaker, 'mei');
  assert.equal(reply.space.lane, 'top');
  assert.equal(reply.speaker, 'lin');
  const clash = plan.occupancy.find(segment => segment.start === 6100 && segment.end === 6400);
  assert.ok(clash);
  assert.deepEqual(clash.active.map(entry => [entry.id, entry.speaker, entry.lane]).sort(), [
    ['d-lin-reply', 'lin', 'top'], ['d-mei-signal', 'mei', 'bottom'],
  ]);
  // 背景音乐在同步范围内平移；超长背景人群无法安置时被省去并记录。
  const music = byId.get('b-music');
  assert.deepEqual(music.presentation, { start: 8600, end: 9300 });
  assert.equal(music.drift.shift, -200);
  assert.equal(plan.omitted[0].id, 'b-crowd');
  assert.equal(plan.omitted[0].reasonCode, 'background_capacity');
  // 所有实际时段相对源时间的偏差都不越过声明的同步范围。
  for (const block of plan.blocks) {
    assert.ok(Math.abs(block.drift.start) <= 900, block.id + ' start drift');
    assert.ok(Math.abs(block.drift.end) <= 900, block.id + ' end drift');
  }
  // 保留矩阵：关键内容全部 planned，被省的只有非关键背景。
  const retention = new Map(plan.retention.map(row => [row.id, row]));
  for (const id of ['d-lin-bell', 'k-knock', 'd-mei-signal', 'd-lin-reply', 'd-mei-quiet', 'k-bell']) {
    assert.equal(retention.get(id).state, 'planned');
    assert.equal(retention.get(id).blockId, id);
  }
  assert.equal(retention.get('b-crowd').state, 'omitted');
  // 联合阅读分析覆盖三个重叠簇，并给出 review 级冲突。
  assert.equal(plan.reading.feasible, false);
  assert.equal(plan.reading.bottlenecks.length, 3);
  const readingCodes = plan.conflicts.filter(c => c.code === 'reading_overload');
  assert.equal(readingCodes.length, 3);
  assert.ok(readingCodes.every(c => c.severity === 'review' && c.items.length >= 2));
});

test('accessibility VTT carries regions, cue ids and overlapping timing round-trip', () => {
  const plan = planOf(deskFixture);
  const vtt = renderAccessVtt(plan);
  assert.match(vtt, /^WEBVTT\n\n/u);
  assert.match(vtt, /REGION\nid=bottom\n/u);
  assert.match(vtt, /REGION\nid=top\n/u);
  const parsed = parseAccessVtt(vtt);
  assert.equal(parsed.regions.length, 2);
  assert.equal(parsed.cues.length, plan.blocks.length);
  for (const block of plan.blocks) {
    const cue = parsed.cues.find(item => item.id === block.id);
    assert.ok(cue, 'cue id ' + block.id);
    assert.equal(cue.start, block.presentation.start);
    assert.equal(cue.end, block.presentation.end);
    assert.equal(cue.settings.region, block.space.lane);
    assert.deepEqual(cue.lines, block.lines);
  }
  // 重叠 cue 同时存在（旧 SRT 解析器会拒绝，这里专用解析器允许）。
  assert.ok(parsed.cues.some(cue => cue.id === 'd-mei-signal' && cue.start === 5000 && cue.end === 6400));
  assert.ok(parsed.cues.some(cue => cue.id === 'd-lin-reply' && cue.start === 6100 && cue.end === 7250));
});

test('bundle build, materialize and receiver verify retain every key sound', t => {
  const root = temporary(t);
  const draft = readAccessibility(deskFixture);
  const plan = planAccessibility(draft);
  const bundle = buildAccessBundle(draft, plan, []);
  const output = materializeAccessBundle(join(root, 'exports'), bundle);
  const verified = verifyAccessBundle(output);
  assert.equal(verified.cues, 8);
  assert.equal(verified.regions, 2);
  assert.deepEqual(verified.keySounds, { total: 2, retained: 2, missing: [] });
  assert.deepEqual(verified.keyDialogue, { total: 4, retained: 4, missing: [] });
  assert.deepEqual(verified.layoutViolations, []);
  assert.equal(verified.delivery, bundle.delivery);
  // 清单指纹可用于独立渠道核对。
  assert.equal(verifyAccessBundle(output, verified.manifestHash).manifestHash, verified.manifestHash);
  assert.throws(() => verifyAccessBundle(output, '0'.repeat(64)), { code: 'release_manifest_hash' });
});

test('unsolvable capacity window yields concrete block conflicts and blocks export', t => {
  const root = temporary(t);
  const plan = planOf(conflictFixture);
  assert.equal(plan.ready, false);
  const codes = new Set(plan.conflicts.map(c => c.code));
  assert.ok(codes.has('screen_capacity'));
  assert.ok(codes.has('attribution_confusion'));
  const attribution = plan.conflicts.find(c => c.code === 'attribution_confusion');
  assert.deepEqual(attribution.items, ['c-d1', 'c-d2']);
  assert.equal(attribution.severity, 'block');
  const capacity = plan.conflicts.find(c => c.code === 'screen_capacity' && c.items.includes('c-k1') && c.message.includes('c-k1'));
  assert.ok(capacity);
  assert.ok(capacity.actions.length >= 2);
  // 导出在冲突未处理时拒绝，并把冲突明细带给编辑。
  const input = join(root, 'conflict.json');
  writeFileSync(input, JSON.stringify(conflictFixture));
  assert.throws(() => runAccessExport(input, join(root, 'out')), error => {
    assert.equal(error.code, 'access_conflicts');
    assert.ok(error.details.conflicts.length >= 5);
    return true;
  });
  // 硬性 block 冲突不能用放行决定覆盖。
  const blockConflict = plan.conflicts.find(c => c.severity === 'block');
  const decisions = join(root, 'decisions.json');
  writeFileSync(decisions, JSON.stringify({ decisions: [{
    conflict: blockConflict.id, reviewer: 'editor', reason: '试图强制放行',
  }] }));
  assert.throws(() => runAccessExport(input, join(root, 'out2'), decisions), { code: 'access_decision_blocked' });
});

test('review conflicts can be waived by the editor and the delivered bundle verifies', t => {
  const root = temporary(t);
  const input = join(root, 'access.json');
  writeFileSync(input, JSON.stringify(deskFixture));
  const inspected = runAccessInspect(input);
  const reviewIds = inspected.plan.conflicts.filter(c => c.severity === 'review').map(c => c.id);
  assert.equal(reviewIds.length, 3);
  const decisions = join(root, 'decisions.json');
  writeFileSync(decisions, JSON.stringify({ decisions: reviewIds.map(id => ({
    conflict: id, reviewer: 'market-editor', reason: '已联合核对阅读负荷并保留全部关键声响',
  })) }));
  const result = runAccessExport(input, join(root, 'exports'), decisions);
  assert.equal(result.summary.waived, 3);
  assert.equal(result.summary.keySoundsRetained, 2);
  const verified = runAccessVerify(result.output);
  assert.equal(verified.keySounds.retained, 2);
  assert.equal(verified.conflicts.review, 3);
  // 重复导出幂等。
  const again = runAccessExport(input, join(root, 'exports'), decisions);
  assert.equal(again.output, result.output);
});

test('ordinary inspection stays on the non-overlap path while carrying the access plan', () => {
  const material = sample();
  material.accessibility = deskFixture;
  const report = inspect(parseInput(material));
  assert.equal(report.accessibility.blocks.length, 8);
  assert.equal(report.stats.cues, 4);
  assert.deepEqual(report.findings, []);
  const ordinary = inspect(parseInput(sample()));
  assert.equal(ordinary.accessibility, null);
  assert.deepEqual(ordinary.stats, {
    utterances: 4, cues: 4, matchedUtterances: 4, matchedCues: 4,
    anchors: 1, blocking: 0, reviewing: 0,
  });
});
