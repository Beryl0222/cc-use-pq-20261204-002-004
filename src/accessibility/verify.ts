import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  canonical, DeskError, exactKeys, fields, fileSha, identifier, integer, language, list,
} from '../episode/inputs.js';
import { Segmenter } from '../language/segment.js';
import type { AccessManifest, AccessReport } from './bundle.js';
import type { RetentionRow } from './planner.js';
import { parseAccessVtt } from './vtt.js';

const MAX_FILE_BYTES = 16 * 1024 * 1024;

function checkedRead(path: string, size?: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_FILE_BYTES || (size !== undefined && size !== info.size)) {
      throw new DeskError('release_size', '交付文件长度不符');
    }
    const encoded = readFileSync(fd);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(encoded);
    if (Buffer.byteLength(text) !== encoded.length) {
      throw new DeskError('release_encoding', '交付文件必须使用无 BOM 的 UTF-8');
    }
    return text;
  } finally {
    closeSync(fd);
  }
}

function hashValue(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new DeskError('release_hash', name + ' 缺少有效 SHA-256');
  }
  return value;
}

function readRetention(value: unknown, path: string): RetentionRow {
  const row = fields(value, path);
  exactKeys(row, ['id', 'category', 'critical', 'state', 'blockId', 'presentation'], path);
  const presentation = row.presentation === null
    ? null
    : (() => {
        const bounds = fields(row.presentation, path + ' 时段');
        exactKeys(bounds, ['start', 'end'], path + ' 时段');
        return {
          start: integer(bounds.start, 0, 86399999, path + ' 起点'),
          end: integer(bounds.end, 1, 86399999, path + ' 终点'),
        };
      })();
  return {
    id: identifier(row.id, path + ' ID'),
    category: row.category as RetentionRow['category'],
    critical: row.critical === true,
    state: row.state as RetentionRow['state'],
    blockId: row.blockId === null ? null : identifier(row.blockId, path + ' 字幕'),
    presentation,
  };
}

function readManifest(content: string): AccessManifest {
  const root = fields(JSON.parse(content) as unknown, '发行清单');
  exactKeys(root, [
    'schema', 'kind', 'episode', 'locale', 'delivery', 'draftFingerprint',
    'files', 'layout', 'keySounds', 'keyDialogue', 'counts',
  ], '发行清单');
  if (root.schema !== 1 || root.kind !== 'access-bundle') {
    throw new DeskError('release_schema', '不支持此无障碍发行清单版本');
  }
  const files = fields(root.files, '发行文件');
  const names = Object.keys(files).sort();
  if (names.length !== 2 || !names.includes('accessibility.vtt') || !names.includes('accessibility-report.json')) {
    throw new DeskError('release_files', '无障碍发行清单须包含 accessibility.vtt 与审核报告');
  }
  const manifestFiles: AccessManifest['files'] = {};
  for (const [name, value] of Object.entries(files)) {
    const meta = fields(value, name);
    exactKeys(meta, ['hash', 'bytes'], name);
    manifestFiles[name] = { hash: hashValue(meta.hash, name), bytes: integer(meta.bytes, 1, MAX_FILE_BYTES, name) };
  }
  const layoutRow = fields(root.layout, '同屏排版限制');
  exactKeys(layoutRow, [
    'locale', 'maxConcurrent', 'maxLines', 'maxColumns', 'maxCps',
    'minDuration', 'maxDuration', 'maxShift', 'speakerPrefix', 'lanes',
  ], '同屏排版限制');
  const lanes = list(layoutRow.lanes, '字幕空间', 8, 1).map(value => {
    const lane = fields(value, '字幕空间');
    exactKeys(lane, ['id', 'anchor', 'lines', 'columns', 'width'], '字幕空间');
    return {
      id: identifier(lane.id, '字幕空间 ID'),
      anchor: choiceAnchor(lane.anchor),
      lines: integer(lane.lines, 1, 8, '字幕空间行数'),
      columns: integer(lane.columns, 4, 120, '字幕空间列宽'),
      ...(lane.width === undefined ? {} : { width: integer(lane.width, 1, 100, '字幕空间宽度') }),
    };
  });
  const countsRow = fields(root.counts, '交付计数');
  exactKeys(countsRow, ['cues', 'omitted', 'conflictsBlock', 'conflictsReview', 'waived'], '交付计数');
  const manifest: AccessManifest = {
    schema: 1,
    kind: 'access-bundle',
    episode: root.episode === null ? null : identifier(root.episode, '集号'),
    locale: language(root.locale, '发行语种'),
    delivery: hashValue(root.delivery, '交付版本'),
    draftFingerprint: hashValue(root.draftFingerprint, '稿件指纹'),
    files: manifestFiles,
    layout: {
      locale: language(layoutRow.locale ?? root.locale, '排版语种'),
      maxConcurrent: integer(layoutRow.maxConcurrent, 1, 8, 'maxConcurrent'),
      maxLines: integer(layoutRow.maxLines, 1, 8, 'maxLines'),
      maxColumns: integer(layoutRow.maxColumns, 4, 120, 'maxColumns'),
      maxCps: integer(layoutRow.maxCps, 1, 80, 'maxCps'),
      minDuration: integer(layoutRow.minDuration, 1, 10000, 'minDuration'),
      maxDuration: integer(layoutRow.maxDuration, Number(layoutRow.minDuration ?? 1), 30000, 'maxDuration'),
      maxShift: integer(layoutRow.maxShift, 0, 10000, 'maxShift'),
      speakerPrefix: layoutRow.speakerPrefix !== false,
      lanes,
    },
    keySounds: list(root.keySounds, '关键声响', 1200).map(value => readRetention(value, '关键声响')),
    keyDialogue: list(root.keyDialogue, '关键对白', 1200).map(value => readRetention(value, '关键对白')),
    counts: {
      cues: integer(countsRow.cues, 0, 1200, 'cues'),
      omitted: integer(countsRow.omitted, 0, 1200, 'omitted'),
      conflictsBlock: integer(countsRow.conflictsBlock, 0, 10000, 'conflictsBlock'),
      conflictsReview: integer(countsRow.conflictsReview, 0, 10000, 'conflictsReview'),
      waived: integer(countsRow.waived, 0, 4000, 'waived'),
    },
  };
  if (canonical(manifest) + '\n' !== content) {
    throw new DeskError('release_manifest', '发行清单并非交付时的标准编码');
  }
  return manifest;
}

function choiceAnchor(value: unknown): AccessManifest['layout']['lanes'][number]['anchor'] {
  if (value === 'bottom' || value === 'top' || value === 'left' || value === 'right') {
    return value;
  }
  throw new DeskError('invalid_choice', '字幕空间锚点须为 bottom、top、left、right 中的一项');
}

export interface VerifiedAccessBundle {
  manifestHash: string;
  delivery: string;
  locale: string;
  cues: number;
  regions: number;
  blockCount: number;
  conflicts: { block: number; review: number };
  keySounds: { total: number; retained: number; missing: string[] };
  keyDialogue: { total: number; retained: number; missing: string[] };
  layoutViolations: string[];
}

export function verifyAccessBundle(path: string, expectedHash?: string): VerifiedAccessBundle {
  const root = resolve(path);
  if (!lstatSync(root).isDirectory() || root !== realpathSync(root)) {
    throw new DeskError('release_directory', '交付目录必须是普通目录');
  }
  const manifestText = checkedRead(join(root, 'manifest.json'));
  const manifestHash = fileSha(manifestText);
  if (expectedHash !== undefined && manifestHash !== hashValue(expectedHash, '发行清单指纹')) {
    throw new DeskError('release_manifest_hash', '交付清单与另外收到的指纹不符');
  }
  const manifest = readManifest(manifestText);

  const expectedNames = ['manifest.json', ...Object.keys(manifest.files)].sort();
  const diskNames = readdirSync(root).sort();
  if (canonical(expectedNames) !== canonical(diskNames)) {
    throw new DeskError('release_contents', '发行目录的实际文件集合与清单不一致');
  }
  const contents = new Map<string, string>();
  for (const [name, metadata] of Object.entries(manifest.files)) {
    const text = checkedRead(join(root, name), metadata.bytes);
    if (fileSha(text) !== metadata.hash) {
      throw new DeskError('release_file_hash', '文件指纹不符 ' + name);
    }
    contents.set(name, text);
  }

  const report = JSON.parse(contents.get('accessibility-report.json')!) as AccessReport;
  if (report.kind !== 'accessibility-report' || report.draftFingerprint !== manifest.draftFingerprint) {
    throw new DeskError('release_report', '无障碍审核报告与清单不匹配');
  }
  if (report.plan.schema !== 1) {
    throw new DeskError('release_report', '无障碍审核报告结构无效');
  }

  const parsed = parseAccessVtt(contents.get('accessibility.vtt')!);
  const cueById = new Map<string, (typeof parsed.cues)[number]>();
  for (const cue of parsed.cues) {
    if (cue.id) {
      cueById.set(cue.id, cue);
    }
  }

  // 报告中的每个计划块都必须在交付 VTT 中以同一标识、同一时段、同一文本出现。
  if (parsed.cues.length !== report.plan.blocks.length) {
    throw new DeskError('access_release_cues', '交付 VTT 的 cue 数量与计划块数量不符');
  }
  for (const block of report.plan.blocks) {
    const cue = cueById.get(block.id);
    if (!cue) {
      throw new DeskError('access_release_missing_cue', '交付字幕缺少条目 ' + block.id);
    }
    if (cue.start !== block.presentation.start || cue.end !== block.presentation.end) {
      throw new DeskError('access_release_timing', '条目 ' + block.id + ' 的交付时段与计划不符');
    }
    if (canonical(cue.lines) !== canonical(block.lines)) {
      throw new DeskError('access_release_text', '条目 ' + block.id + ' 的交付文本与计划不符');
    }
  }

  // 独立按播放方声明的同屏排版限制复核交付文件。
  const shape = new Segmenter(manifest.layout.locale);
  const laneById = new Map(manifest.layout.lanes.map(lane => [lane.id, lane]));
  const layoutViolations: string[] = [];
  const regionById = new Map(parsed.regions.map(region => [region.id, region]));
  for (const lane of manifest.layout.lanes) {
    const region = regionById.get(lane.id);
    if (!region) {
      continue; // 未被任何 cue 使用的声明空间不必写入 VTT
    }
    const regionLines = Number(region.settings.lines);
    if (Number.isInteger(regionLines) && regionLines !== lane.lines) {
      layoutViolations.push('REGION ' + lane.id + ' 的 lines=' + region.settings.lines + ' 与声明的 ' + lane.lines + ' 不符');
    }
  }
  for (const cue of parsed.cues) {
    const regionId = cue.settings.region;
    const lane = regionId ? laneById.get(regionId) : undefined;
    const maxLines = lane?.lines ?? manifest.layout.maxLines;
    const maxColumns = lane?.columns ?? manifest.layout.maxColumns;
    if (regionId && (!lane || !regionById.has(regionId))) {
      layoutViolations.push('cue ' + (cue.id ?? '?') + ' 引用了未声明的空间 ' + regionId);
    }
    if (cue.lines.length > maxLines) {
      layoutViolations.push('cue ' + (cue.id ?? '?') + ' 行数 ' + cue.lines.length + ' 超过 ' + maxLines);
    }
    cue.lines.forEach((line, index) => {
      const width = shape.measure(line.replace(/<\/?(?:b|i|u)>/gu, '')).columns;
      if (width > maxColumns) {
        layoutViolations.push('cue ' + (cue.id ?? '?') + ' 第 ' + (index + 1) + ' 行宽 ' + width + ' 超过 ' + maxColumns);
      }
    });
  }
  const events = parsed.cues.flatMap(cue => [
    { time: cue.start, delta: 1 },
    { time: cue.end, delta: -1 },
  ]).sort((a, b) => a.time - b.time || a.delta - b.delta);
  let active = 0;
  let peak = 0;
  for (const event of events) {
    active += event.delta;
    peak = Math.max(peak, active);
  }
  if (peak > manifest.layout.maxConcurrent) {
    layoutViolations.push('同屏峰值 ' + peak + ' 超过 maxConcurrent=' + manifest.layout.maxConcurrent);
  }
  if (layoutViolations.length) {
    throw new DeskError('access_layout_violation', '交付版本不符合播放方同屏排版限制', { violations: layoutViolations });
  }

  // 关键声响/关键对白保留核对：清单中的每条关键内容都必须能在 VTT 中找到。
  const checkRetention = (rows: RetentionRow[]) => {
    const missing: string[] = [];
    let retained = 0;
    for (const row of rows) {
      const cue = row.blockId ? cueById.get(row.blockId) : undefined;
      if (row.state === 'planned' && cue) {
        retained++;
      } else {
        missing.push(row.id);
      }
    }
    return { total: rows.length, retained, missing };
  };
  const keySounds = checkRetention(manifest.keySounds);
  const keyDialogue = checkRetention(manifest.keyDialogue);
  if (keySounds.missing.length) {
    throw new DeskError('access_key_sound_missing', '交付字幕缺少关键声响：' + keySounds.missing.join('、'), { missing: keySounds.missing });
  }
  if (keyDialogue.missing.length) {
    throw new DeskError('access_key_dialogue_missing', '交付字幕缺少关键对白：' + keyDialogue.missing.join('、'), { missing: keyDialogue.missing });
  }

  return {
    manifestHash,
    delivery: manifest.delivery,
    locale: manifest.locale,
    cues: parsed.cues.length,
    regions: parsed.regions.length,
    blockCount: report.plan.blocks.length,
    conflicts: {
      block: report.plan.conflicts.filter(c => c.severity === 'block').length,
      review: report.plan.conflicts.filter(c => c.severity === 'review').length,
    },
    keySounds,
    keyDialogue,
    layoutViolations: [],
  };
}
