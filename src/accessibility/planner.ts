import { sha } from '../episode/inputs.js';
import { MAX_TIME, overlapMillis, type Interval } from '../episode/time.js';
import type {
  AccessCategory,
  AccessibilityDraft,
  AccessItem,
  LaneSpec,
  LayoutSpec,
} from './model.js';
import { syncTolerance } from './model.js';
import { cpsOf, prepareCaption } from './text.js';

export type ConflictSeverity = 'block' | 'review';

export type AccessConflictCode =
  | 'screen_capacity'
  | 'sync_limit'
  | 'reading_overload'
  | 'too_many_lines'
  | 'line_too_wide'
  | 'attribution_confusion';

export interface AccessConflict {
  id: string;
  code: AccessConflictCode;
  severity: ConflictSeverity;
  start: number;
  end: number;
  items: string[];
  lane: string | null;
  evidence: Record<string, string | number | boolean | null | string[] | number[]>;
  message: string;
  actions: string[];
}

export interface SpacePlacement {
  lane: string;
  anchor: LaneSpec['anchor'];
  region: string;
  widthPercent: number;
  regionLines: number;
  regionAnchor: [number, number];
  viewportAnchor: [number, number];
  align: 'start' | 'center' | 'end';
}

export interface PlannedBlock {
  id: string;
  category: AccessCategory;
  scene: string | null;
  speaker: string | null;
  label: string | null;
  critical: boolean;
  source: Interval;
  presentation: Interval;
  drift: { start: number; end: number; shift: number };
  space: SpacePlacement;
  lines: string[];
  characters: number;
  widths: number[];
  cps: number;
  adjustments: string[];
  status: 'placed' | 'shifted' | 'extended' | 'best_effort';
}

export interface OmittedItem {
  id: string;
  category: AccessCategory;
  reasonCode: 'background_capacity';
  message: string;
  window: Interval;
}

export interface RetentionRow {
  id: string;
  category: AccessCategory;
  critical: boolean;
  state: 'planned' | 'omitted';
  blockId: string | null;
  presentation: Interval | null;
}

export interface OccupancyEntry {
  id: string;
  category: AccessCategory;
  speaker: string | null;
  lane: string;
}

export interface OccupancySegment {
  start: number;
  end: number;
  active: OccupancyEntry[];
}

export interface ReadingCluster {
  start: number;
  end: number;
  items: string[];
  characters: number;
  spanMillis: number;
  jointCps: number;
  requiredReadMillis: number;
}

export interface ReadingBottleneck {
  start: number;
  end: number;
  items: string[];
  requiredReadMillis: number;
  availableMillis: number;
}

export interface ReadingReport {
  maxCps: number;
  feasible: boolean;
  clusters: ReadingCluster[];
  bottlenecks: ReadingBottleneck[];
  /** 兼容字段：第一个瓶颈。 */
  bottleneck: ReadingBottleneck | null;
}

export interface AccessStats {
  items: number;
  dialogue: number;
  narrative: number;
  background: number;
  critical: number;
  blocks: number;
  omitted: number;
  moved: number;
  extended: number;
  conflictsBlock: number;
  conflictsReview: number;
  peakConcurrent: number;
  lanes: number;
}

export interface AccessPlan {
  schema: 1;
  episode: string | null;
  locale: string;
  layout: LayoutSpec;
  blocks: PlannedBlock[];
  omitted: OmittedItem[];
  conflicts: AccessConflict[];
  retention: RetentionRow[];
  occupancy: OccupancySegment[];
  reading: ReadingReport;
  stats: AccessStats;
  ready: boolean;
}

interface PreparedCaption {
  lines: string[];
  characters: number;
  widths: number[];
  excessLines: number;
}

interface Working {
  item: AccessItem;
  lane: LaneSpec;
  start: number;
  end: number;
  delta: number;
  adjustments: string[];
  bestEffort: boolean;
  caption: PreparedCaption | null;
}

function conflict(input: Omit<AccessConflict, 'id'>): AccessConflict {
  return {
    ...input,
    id: sha({
      code: input.code,
      start: input.start,
      end: input.end,
      items: input.items,
      evidence: input.evidence,
    }),
  };
}

function disjoint(first: Interval, second: Interval): boolean {
  return overlapMillis(first, second) === 0;
}

/** 窗口内（含候选块自身时由调用方决定）任意时刻的最大同屏块数。 */
function peakActive(workers: readonly Working[], window: Interval): number {
  let current = 0;
  for (const worker of workers) {
    if (worker.start <= window.start && worker.end > window.start) {
      current++;
    }
  }
  let peak = current;
  const events = workers
    .filter(worker => worker.end > window.start && worker.start < window.end)
    .flatMap(worker => [
      { time: worker.start, delta: 1 },
      { time: worker.end, delta: -1 },
    ])
    .sort((a, b) => a.time - b.time || a.delta - b.delta);
  for (const event of events) {
    if (event.time <= window.start || event.time >= window.end) {
      continue;
    }
    current += event.delta;
    if (current > peak) {
      peak = current;
    }
  }
  return peak;
}

function laneIsFree(
  laneWorkers: readonly Working[],
  interval: Interval,
  ignoreId: string | null,
): boolean {
  return laneWorkers
    .filter(worker => worker.item.id !== ignoreId)
    .every(worker => disjoint(worker, interval));
}

function spaceFor(lane: LaneSpec): SpacePlacement {
  const anchors: Record<LaneSpec['anchor'], { ra: [number, number]; va: [number, number]; align: SpacePlacement['align'] }> = {
    bottom: { ra: [0, 100], va: [0, 100], align: 'center' },
    top: { ra: [0, 0], va: [0, 0], align: 'center' },
    left: { ra: [0, 50], va: [0, 50], align: 'start' },
    right: { ra: [100, 50], va: [100, 50], align: 'end' },
  };
  const anchor = anchors[lane.anchor];
  return {
    lane: lane.id,
    anchor: lane.anchor,
    region: lane.id,
    widthPercent: lane.width ?? 100,
    regionLines: lane.lines,
    regionAnchor: anchor.ra,
    viewportAnchor: anchor.va,
    align: anchor.align,
  };
}

interface PlacementChoice {
  lane: LaneSpec;
  start: number;
  end: number;
  delta: number;
}

export function planAccessibility(draft: AccessibilityDraft): AccessPlan {
  const layout = draft.layout;
  const lanesById = new Map(layout.lanes.map(lane => [lane.id, lane]));
  const laneWorkers = new Map<string, Working[]>();
  for (const lane of layout.lanes) {
    laneWorkers.set(lane.id, []);
  }
  const workers: Working[] = [];
  const omitted: OmittedItem[] = [];

  const ordered = [...draft.items].sort((a, b) =>
    Number(b.critical) - Number(a.critical)
    || a.start - b.start
    || a.id.localeCompare(b.id, 'en'),
  );

  const capacityOk = (lane: LaneSpec, interval: Interval, ignoreId: string | null): boolean => {
    const inLane = laneWorkers.get(lane.id) ?? [];
    if (!laneIsFree(inLane, interval, ignoreId)) {
      return false;
    }
    const peers = ignoreId === null ? workers : workers.filter(w => w.item.id !== ignoreId);
    return peakActive(peers, interval) < layout.maxConcurrent;
  };

  const tryCandidate = (item: AccessItem, delta: number, lane: LaneSpec): PlacementChoice | null => {
    const start = item.start + delta;
    const end = item.end + delta;
    if (start < 0 || end > MAX_TIME || end <= start) {
      return null;
    }
    if (Math.abs(delta) > syncTolerance(item, layout)) {
      return null;
    }
    const interval = { start, end };
    if (!capacityOk(lane, interval, null)) {
      return null;
    }
    return { lane, start, end, delta };
  };

  const place = (item: AccessItem): Working | null => {
    // 第一优先：源时间不变，按声明空间顺序找一个不冲突的位置。
    for (const lane of layout.lanes) {
      const choice = tryCandidate(item, 0, lane);
      if (choice) {
        const working: Working = {
          item, lane, start: choice.start, end: choice.end, delta: 0,
          adjustments: [], bestEffort: false, caption: null,
        };
        workers.push(working);
        laneWorkers.get(lane.id)!.push(working);
        return working;
      }
    }
    // 第二优先：在合理同步范围内平移，候选位移由所有已占区间的边界给出。
    const deltas = new Set<number>();
    for (const worker of workers) {
      deltas.add(worker.start - item.end);
      deltas.add(worker.end - item.start);
    }
    const sortedDeltas = [...deltas].sort((a, b) => Math.abs(a) - Math.abs(b) || a - b);
    for (const delta of sortedDeltas) {
      if (delta === 0) {
        continue;
      }
      for (const lane of layout.lanes) {
        const choice = tryCandidate(item, delta, lane);
        if (choice) {
          const working: Working = {
            item, lane, start: choice.start, end: choice.end, delta,
            adjustments: ['shift:' + (delta > 0 ? '+' : '') + delta + 'ms'],
            bestEffort: false, caption: null,
          };
          workers.push(working);
          laneWorkers.get(lane.id)!.push(working);
          return working;
        }
      }
    }
    // 第三优先：背景声音允许省去；其余内容不能丢，给一个尽力位置并留冲突。
    if (item.category === 'background' && !item.critical) {
      omitted.push({
        id: item.id,
        category: item.category,
        reasonCode: 'background_capacity',
        message: '背景声音 ' + item.id + ' 在同步范围 ±' + syncTolerance(item, layout)
          + 'ms 内无法放入 ' + layout.lanes.length + ' 个同屏空间，按容量优先级省去',
        window: { start: item.start, end: item.end },
      });
      return null;
    }
    let bestLane = layout.lanes[0]!;
    let bestOverlap = Number.POSITIVE_INFINITY;
    for (const lane of layout.lanes) {
      const overlap = (laneWorkers.get(lane.id) ?? [])
        .reduce((total, worker) => total + overlapMillis(item, worker), 0);
      if (overlap < bestOverlap) {
        bestOverlap = overlap;
        bestLane = lane;
      }
    }
    const working: Working = {
      item, lane: bestLane, start: item.start, end: item.end, delta: 0,
      adjustments: ['best-effort-space'], bestEffort: true, caption: null,
    };
    workers.push(working);
    laneWorkers.get(bestLane.id)!.push(working);
    return working;
  };

  for (const item of ordered) {
    place(item);
  }

  // 文本测量与时长补足：阅读速度或最短可见时间不足时，在同步范围内延展区间。
  for (const working of workers) {
    const prepared = prepareCaption(working.item, layout, working.lane);
    working.caption = prepared;
    const duration = working.end - working.start;
    const needed = Math.max(
      layout.minDuration,
      Math.ceil((prepared.characters * 1000) / layout.maxCps),
    );
    if (duration >= needed) {
      continue;
    }
    const extra = needed - duration;
    const tolerance = syncTolerance(working.item, layout);
    const oldStart = working.start;
    const oldEnd = working.end;
    // 先尝试向右延展（保持入点）。
    const rightEnd = oldEnd + extra;
    working.end = rightEnd;
    if (
      rightEnd <= MAX_TIME
      && Math.abs(working.end - working.item.end) <= tolerance
      && laneIsFree(laneWorkers.get(working.lane.id) ?? [], working, working.item.id)
      && peakActive(workers, working) <= layout.maxConcurrent
    ) {
      working.adjustments.push('extend-end:+' + extra + 'ms');
      continue;
    }
    working.end = oldEnd;
    // 再尝试向左延展（保持出点）。
    const leftStart = oldStart - extra;
    working.start = leftStart;
    if (
      leftStart >= 0
      && Math.abs(working.start - working.item.start) <= tolerance
      && laneIsFree(laneWorkers.get(working.lane.id) ?? [], working, working.item.id)
      && peakActive(workers, working) <= layout.maxConcurrent
    ) {
      working.adjustments.push('extend-start:-' + extra + 'ms');
      continue;
    }
    working.start = oldStart;
  }

  const blocks: PlannedBlock[] = workers.map(working => {
    const caption = working.caption ?? prepareCaption(working.item, layout, working.lane);
    const presentation = { start: working.start, end: working.end };
    const status: PlannedBlock['status'] = working.bestEffort
      ? 'best_effort'
      : working.adjustments.some(a => a.startsWith('shift:'))
        ? (working.adjustments.some(a => a.startsWith('extend-')) ? 'extended' : 'shifted')
        : working.adjustments.some(a => a.startsWith('extend-'))
          ? 'extended'
          : 'placed';
    return {
      id: working.item.id,
      category: working.item.category,
      scene: working.item.scene ?? null,
      speaker: working.item.speaker ?? null,
      label: working.item.label ?? working.item.speaker ?? null,
      critical: working.item.critical,
      source: { start: working.item.start, end: working.item.end },
      presentation,
      drift: {
        start: working.start - working.item.start,
        end: working.end - working.item.end,
        shift: working.start - working.item.start,
      },
      space: spaceFor(working.lane),
      lines: caption.lines,
      characters: caption.characters,
      widths: caption.widths,
      cps: cpsOf(caption.characters, working.end - working.start),
      adjustments: [...working.adjustments],
      status,
    };
  });
  blocks.sort((a, b) => a.presentation.start - b.presentation.start || a.id.localeCompare(b.id, 'en'));

  // ---- 同屏占用轨迹：每个事件段列出实际在屏的条目及其空间。 ----
  const occupancy = buildOccupancy(blocks);

  // ---- 联合阅读负荷（单读者注意力的抢占式 EDF 可行性）。 ----
  const reading = analyzeReading(blocks, layout.maxCps);

  // ---- 冲突诊断。 ----
  const conflicts: AccessConflict[] = [];
  const blockById = new Map(blocks.map(block => [block.id, block]));

  for (const block of blocks) {
    const tolerance = syncTolerance(
      draft.items.find(item => item.id === block.id)!,
      layout,
    );
    if (block.lines.length > block.space.regionLines) {
      conflicts.push(conflict({
        code: 'too_many_lines',
        severity: 'block',
        start: block.presentation.start,
        end: block.presentation.end,
        items: [block.id],
        lane: block.space.lane,
        evidence: { actual: block.lines.length, limit: block.space.regionLines },
        message: '条目 ' + block.id + ' 的字幕占 ' + block.lines.length
          + ' 行，超过播放方空间 ' + block.space.lane + ' 声明的 ' + block.space.regionLines + ' 行',
        actions: ['shorten_text', 'increase_lane_lines', 'split_into_two_items'],
      }));
    }
    const widest = Math.max(...block.widths, 0);
    const laneColumns = lanesById.get(block.space.lane)?.columns ?? layout.maxColumns;
    if (widest > laneColumns) {
      conflicts.push(conflict({
        code: 'line_too_wide',
        severity: 'block',
        start: block.presentation.start,
        end: block.presentation.end,
        items: [block.id],
        lane: block.space.lane,
        evidence: { actual: widest, limit: laneColumns },
        message: '条目 ' + block.id + ' 有行宽度 ' + widest + ' 列，超过空间 ' + block.space.lane + ' 的 ' + laneColumns + ' 列限制',
        actions: ['rewrap_text', 'shorten_text', 'increase_max_columns'],
      }));
    }
    if (Math.abs(block.drift.start) > tolerance || Math.abs(block.drift.end) > tolerance) {
      conflicts.push(conflict({
        code: 'sync_limit',
        severity: 'block',
        start: block.presentation.start,
        end: block.presentation.end,
        items: [block.id],
        lane: block.space.lane,
        evidence: {
          driftStart: block.drift.start,
          driftEnd: block.drift.end,
          limit: tolerance,
        },
        message: '条目 ' + block.id + ' 的实际呈现相对源时间偏差超出合理同步范围 ±' + tolerance + 'ms',
        actions: ['retime_source_item', 'increase_max_shift', 'replan_manually'],
      }));
    }
    if (block.status === 'best_effort') {
      const colliders = blocks
        .filter(other => other.id !== block.id && overlapMillis(block.source, other.source) > 0)
        .map(other => other.id)
        .sort();
      conflicts.push(conflict({
        code: 'screen_capacity',
        severity: 'block',
        start: block.source.start,
        end: block.source.end,
        items: [block.id, ...colliders],
        lane: block.space.lane,
        evidence: {
          maxConcurrent: layout.maxConcurrent,
          laneCount: layout.lanes.length,
          lanes: layout.lanes.map(lane => lane.id),
          maxShift: tolerance,
          category: block.category,
          critical: block.critical,
        },
        message: '时段 ' + block.source.start + '–' + block.source.end
          + ' 无法在同步范围 ±' + tolerance + 'ms 内把条目 ' + block.id
          + '（' + categoryLabel(block.category) + '）安排进声明的同屏空间；冲突条目：'
          + [block.id, ...colliders].join('、'),
        actions: ['retime_items', 'add_lane_or_increase_max_concurrent', 'increase_max_shift', 'mark_background_optional'],
      }));
    }
  }

  // 同一空间内的时间重叠会造成归属混淆或空间重叠。
  const byLane = new Map<string, PlannedBlock[]>();
  for (const block of blocks) {
    const list = byLane.get(block.space.lane) ?? [];
    list.push(block);
    byLane.set(block.space.lane, list);
  }
  for (const [laneId, laneBlocks] of byLane) {
    for (let i = 0; i < laneBlocks.length; i++) {
      for (let j = i + 1; j < laneBlocks.length; j++) {
        const a = laneBlocks[i]!;
        const b = laneBlocks[j]!;
        if (overlapMillis(a.presentation, b.presentation) === 0) {
          continue;
        }
        const bothDialogue = a.category === 'dialogue' && b.category === 'dialogue';
        conflicts.push(conflict({
          code: bothDialogue ? 'attribution_confusion' : 'screen_capacity',
          severity: 'block',
          start: Math.max(a.presentation.start, b.presentation.start),
          end: Math.min(a.presentation.end, b.presentation.end),
          items: [a.id, b.id].sort(),
          lane: laneId,
          evidence: { lane: laneId, overlapMillis: overlapMillis(a.presentation, b.presentation) },
          message: bothDialogue
            ? '两条对白 ' + a.id + '（' + (a.speaker ?? '?') + '）与 ' + b.id + '（' + (b.speaker ?? '?')
              + '）被放进同一字幕空间 ' + laneId + ' 且时间重叠，说话人归属可能被误解'
            : '同一字幕空间 ' + laneId + ' 内 ' + a.id + ' 与 ' + b.id + ' 的呈现时段重叠',
          actions: ['assign_distinct_lanes', 'sequentialize_within_sync', 'shorten_overlap'],
        }));
      }
    }
  }

  // 全局同屏块数上限。
  for (const segment of occupancy) {
    if (segment.active.length > layout.maxConcurrent) {
      conflicts.push(conflict({
        code: 'screen_capacity',
        severity: 'block',
        start: segment.start,
        end: segment.end,
        items: segment.active.map(entry => entry.id).sort(),
        lane: null,
        evidence: {
          actual: segment.active.length,
          limit: layout.maxConcurrent,
          lanes: layout.lanes.map(lane => lane.id),
        },
        message: '时段 ' + segment.start + '–' + segment.end + ' 同屏有 ' + segment.active.length
          + ' 块字幕，超过播放方声明的 maxConcurrent=' + layout.maxConcurrent,
        actions: ['retime_items', 'add_lane_or_increase_max_concurrent', 'omit_background'],
      }));
    }
  }

  if (!reading.feasible) {
    for (const bottleneck of reading.bottlenecks) {
      const bottleneckItem = bottleneck.items[0] ?? null;
      const cluster = reading.clusters.find(c => c.items.includes(bottleneckItem ?? ''))
        ?? reading.clusters.find(c => c.items.some(id => bottleneck.items.includes(id)))
        ?? null;
      const items = cluster ? cluster.items : bottleneck.items;
      const chars = cluster?.characters ?? blocks
        .filter(block => items.includes(block.id))
        .reduce((total, block) => total + block.characters, 0);
      const windowStart = cluster?.start ?? bottleneck.start;
      const windowEnd = cluster?.end ?? bottleneck.end;
      conflicts.push(conflict({
        code: 'reading_overload',
        severity: 'review',
        start: windowStart,
        end: windowEnd,
        items: [...items].sort(),
        lane: null,
        evidence: {
          maxCps: layout.maxCps,
          characters: chars,
          spanMillis: windowEnd - windowStart,
          requiredReadMillis: cluster?.requiredReadMillis ?? bottleneck.requiredReadMillis,
          jointCps: cluster?.jointCps ?? null,
          bottleneck: bottleneckItem,
        },
        message: '时段 ' + windowStart + '–' + windowEnd + ' 多块字幕同屏，合计 ' + chars
          + ' 字，按 ' + layout.maxCps + ' 字/秒需要约 ' + (cluster?.requiredReadMillis ?? bottleneck.requiredReadMillis)
          + 'ms 阅读时间，观众无法同时读完；可缩短文本、延长呈现或错峰',
        actions: ['shorten_text', 'extend_within_sync', 'shift_stagger', 'waive_with_reason'],
      }));
    }
  }

  conflicts.sort((a, b) => a.start - b.start
    || (a.severity === b.severity ? 0 : a.severity === 'block' ? -1 : 1)
    || a.code.localeCompare(b.code, 'en')
    || a.id.localeCompare(b.id, 'en'));

  const retention: RetentionRow[] = draft.items.map(item => {
    const omittedRow = omitted.find(row => row.id === item.id);
    if (omittedRow) {
      return { id: item.id, category: item.category, critical: item.critical, state: 'omitted', blockId: null, presentation: null };
    }
    const block = blockById.get(item.id);
    return {
      id: item.id,
      category: item.category,
      critical: item.critical,
      state: 'planned',
      blockId: item.id,
      presentation: block ? { ...block.presentation } : null,
    };
  });

  const peakConcurrent = occupancy.reduce((peak, segment) => Math.max(peak, segment.active.length), 0);
  const stats: AccessStats = {
    items: draft.items.length,
    dialogue: draft.items.filter(item => item.category === 'dialogue').length,
    narrative: draft.items.filter(item => item.category === 'narrative').length,
    background: draft.items.filter(item => item.category === 'background').length,
    critical: draft.items.filter(item => item.critical).length,
    blocks: blocks.length,
    omitted: omitted.length,
    moved: blocks.filter(block => block.drift.shift !== 0).length,
    extended: blocks.filter(block => block.adjustments.some(a => a.startsWith('extend-'))).length,
    conflictsBlock: conflicts.filter(c => c.severity === 'block').length,
    conflictsReview: conflicts.filter(c => c.severity === 'review').length,
    peakConcurrent,
    lanes: layout.lanes.length,
  };

  return {
    schema: 1,
    episode: draft.episode ?? null,
    locale: draft.locale,
    layout,
    blocks,
    omitted,
    conflicts,
    retention,
    occupancy,
    reading,
    stats,
    ready: !conflicts.some(c => c.severity === 'block'),
  };
}

function categoryLabel(category: AccessCategory): string {
  return category === 'dialogue' ? '对白' : category === 'narrative' ? '叙事性声音' : '背景声音';
}

function buildOccupancy(blocks: readonly PlannedBlock[]): OccupancySegment[] {
  const events = blocks.flatMap(block => [
    { time: block.presentation.start, kind: 1 as const, entry: { id: block.id, category: block.category, speaker: block.speaker, lane: block.space.lane } },
    { time: block.presentation.end, kind: -1 as const, entry: { id: block.id, category: block.category, speaker: block.speaker, lane: block.space.lane } },
  ]).sort((a, b) => a.time - b.time || a.kind - b.kind);
  const segments: OccupancySegment[] = [];
  const active = new Map<string, OccupancyEntry>();
  let cursor = events[0]?.time ?? 0;
  let index = 0;
  while (index < events.length) {
    const time = events[index]!.time;
    if (time > cursor && active.size > 0) {
      segments.push({ start: cursor, end: time, active: [...active.values()].map(entry => ({ ...entry })) });
    }
    while (index < events.length && events[index]!.time === time) {
      const event = events[index]!;
      if (event.kind === 1) {
        active.set(event.entry.id, { ...event.entry });
      } else {
        active.delete(event.entry.id);
      }
      index++;
    }
    cursor = time;
  }
  return segments;
}

function buildClusters(blocks: readonly PlannedBlock[], maxCps: number): ReadingCluster[] {
  const sorted = [...blocks].sort((a, b) => a.presentation.start - b.presentation.start);
  const clusters: ReadingCluster[] = [];
  let current: PlannedBlock[] = [];
  let clusterEnd = -1;
  for (const block of sorted) {
    if (current.length > 0 && block.presentation.start >= clusterEnd) {
      clusters.push(toCluster(current, maxCps));
      current = [];
      clusterEnd = -1;
    }
    current.push(block);
    clusterEnd = Math.max(clusterEnd, block.presentation.end);
  }
  if (current.length) {
    clusters.push(toCluster(current, maxCps));
  }
  return clusters;
}

function toCluster(blocks: readonly PlannedBlock[], maxCps: number): ReadingCluster {
  const start = Math.min(...blocks.map(b => b.presentation.start));
  const end = Math.max(...blocks.map(b => b.presentation.end));
  const characters = blocks.reduce((total, b) => total + b.characters, 0);
  const spanMillis = Math.max(1, end - start);
  return {
    start,
    end,
    items: blocks.map(b => b.id).sort(),
    characters,
    spanMillis,
    jointCps: Math.ceil((characters * 10000) / spanMillis) / 10,
    requiredReadMillis: Math.ceil(blocks.reduce((total, b) => total + (b.characters * 1000) / maxCps, 0)),
  };
}

interface EdfJob {
  id: string;
  release: number;
  deadline: number;
  remaining: number;
  required: number;
}

/**
 * 把阅读注意力视为单资源、可抢占调度：每块字幕需要
 * ceil(characters / maxCps) ms 的阅读时间，且必须在其呈现窗口内完成。
 * 每个时间连通簇独立做 EDF 模拟，收集所有“读不完”的时段。
 */
function analyzeReading(blocks: readonly PlannedBlock[], maxCps: number): ReadingReport {
  const clusters = buildClusters(blocks, maxCps);
  const bottlenecks: ReadingBottleneck[] = [];
  for (const cluster of clusters) {
    const clusterBlocks = blocks.filter(block => cluster.items.includes(block.id));
    const jobs: EdfJob[] = clusterBlocks.map(block => {
      const required = Math.max(1, Math.ceil((block.characters * 1000) / maxCps));
      return {
        id: block.id,
        release: block.presentation.start,
        deadline: block.presentation.end,
        remaining: required,
        required,
      };
    });
    const bottleneck = edfSchedule(jobs);
    if (bottleneck) {
      bottlenecks.push(bottleneck);
    }
  }
  return {
    maxCps,
    feasible: bottlenecks.length === 0,
    clusters,
    bottlenecks,
    bottleneck: bottlenecks[0] ?? null,
  };
}

function edfSchedule(jobs: EdfJob[]): ReadingBottleneck | null {
  let time = jobs.length ? Math.min(...jobs.map(job => job.release)) : 0;
  // 防御性上限：每次循环要么推进时间要么消耗工作量。
  for (let guard = 0; guard < 1_000_000 && jobs.some(job => job.remaining > 0); guard++) {
    const available = jobs
      .filter(job => job.remaining > 0 && job.release <= time && job.deadline > time)
      .sort((a, b) => a.deadline - b.deadline || a.id.localeCompare(b.id, 'en'));
    if (!available.length) {
      const nextRelease = jobs
        .filter(job => job.remaining > 0 && job.release > time)
        .map(job => job.release)
        .sort((a, b) => a - b)[0];
      if (nextRelease === undefined) {
        const missed = jobs.find(job => job.remaining > 0)!;
        return {
          start: missed.release,
          end: missed.deadline,
          items: [missed.id],
          requiredReadMillis: missed.required,
          availableMillis: missed.deadline - missed.release,
        };
      }
      time = nextRelease;
      continue;
    }
    const job = available[0]!;
    const nextRelease = jobs
      .filter(candidate => candidate.remaining > 0 && candidate.release > time)
      .map(candidate => candidate.release)
      .sort((a, b) => a - b)[0] ?? Number.POSITIVE_INFINITY;
    const runUntil = Math.min(job.deadline, nextRelease);
    const run = Math.min(job.remaining, Math.max(0, runUntil - time));
    if (run <= 0) {
      return {
        start: job.release,
        end: job.deadline,
        items: [job.id],
        requiredReadMillis: job.required,
        availableMillis: job.deadline - job.release,
      };
    }
    job.remaining -= run;
    time += run;
    if (job.remaining > 0 && time >= job.deadline) {
      return {
        start: job.release,
        end: job.deadline,
        items: [job.id],
        requiredReadMillis: job.required,
        availableMillis: job.deadline - job.release,
      };
    }
  }
  return null;
}
