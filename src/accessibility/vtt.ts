import { DeskError } from '../episode/inputs.js';
import { formatTime, parseTime } from '../episode/time.js';
import type { AccessPlan, PlannedBlock } from './planner.js';

export interface VttRegion {
  id: string;
  settings: Record<string, string>;
}

export interface VttCue {
  id: string | null;
  start: number;
  end: number;
  settings: Record<string, string>;
  lines: string[];
}

export interface ParsedVtt {
  regions: VttRegion[];
  cues: VttCue[];
}

/**
 * 渲染带 REGION 与 cue 设置的 WebVTT：每个计划块对应一个以条目 id
 * 为标识的 cue，其 region 设置指向该条目实际分配到的字幕空间。
 * 重叠 cue 是合法的——这正是无障碍稿相对普通非重叠 SRT 的关键能力。
 */
export function renderAccessVtt(plan: AccessPlan): string {
  const usedLanes = new Map<string, PlannedBlock['space']>();
  for (const block of plan.blocks) {
    if (!usedLanes.has(block.space.lane)) {
      usedLanes.set(block.space.lane, block.space);
    }
  }
  const output: string[] = ['WEBVTT', ''];
  for (const space of usedLanes.values()) {
    output.push('REGION');
    output.push('id=' + space.region);
    output.push('width=' + space.widthPercent + '%');
    output.push('lines=' + space.regionLines);
    output.push('regionanchor=' + space.regionAnchor[0] + '%,' + space.regionAnchor[1] + '%');
    output.push('viewportanchor=' + space.viewportAnchor[0] + '%,' + space.viewportAnchor[1] + '%');
    output.push('');
  }
  for (const block of plan.blocks) {
    const settings = [
      'region:' + block.space.region,
      'align:' + block.space.align,
    ].join(' ');
    output.push(block.id);
    output.push(
      formatTime(block.presentation.start, '.') + ' --> ' + formatTime(block.presentation.end, '.') + ' ' + settings,
    );
    output.push(...block.lines);
    output.push('');
  }
  return output.join('\n') + '\n';
}

const TIMING_LINE = /^(\S+)\s+-->\s+(\S+)(?:\s+(.*))?$/u;
const SETTING = /([a-zA-Z-]+):(\S+)/gu;

function parseSettings(value: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!value) {
    return result;
  }
  for (const match of value.matchAll(SETTING)) {
    result[match[1]!] = match[2]!;
  }
  return result;
}

/** 解析无障碍 WebVTT：保留 REGION、cue 标识、设置与重叠 cue。 */
export function parseAccessVtt(content: string): ParsedVtt {
  const source = content.replace(/^﻿/u, '').replaceAll('\r\n', '\n').trimEnd();
  if (!source.startsWith('WEBVTT')) {
    throw new DeskError('release_vtt', 'WebVTT 缺少文本头');
  }
  const blocks = source.split(/\n[ \t]*\n+/u);
  const regions: VttRegion[] = [];
  const cues: VttCue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const first = lines[0]!.trim();
    if (first === 'WEBVTT' || first.startsWith('NOTE')) {
      continue;
    }
    if (first === 'REGION') {
      const settings: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const match = /^([a-zA-Z-]+)=(.+)$/u.exec(line.trim());
        if (match) {
          settings[match[1]!] = match[2]!.trim();
        }
      }
      if (!settings.id) {
        throw new DeskError('access_vtt_region', 'REGION 缺少 id');
      }
      regions.push({ id: settings.id, settings });
      continue;
    }
    const timingIndex = lines.findIndex(line => line.includes('-->'));
    if (timingIndex < 0) {
      throw new DeskError('access_vtt_cue', '字幕块缺少时间范围');
    }
    const timing = TIMING_LINE.exec(lines[timingIndex]!.trim());
    if (!timing) {
      throw new DeskError('access_vtt_time', '时间范围格式错误');
    }
    const before = lines.slice(0, timingIndex).map(line => line.trim()).filter(Boolean);
    const id = before.length === 1 && !before[0]!.includes('-->') ? before[0]! : null;
    const textLines = lines.slice(timingIndex + 1);
    if (!textLines.some(line => line.trim())) {
      throw new DeskError('access_vtt_text', '字幕块没有文本');
    }
    cues.push({
      id,
      start: parseTime(timing[1]!, '无障碍 VTT 起点'),
      end: parseTime(timing[2]!, '无障碍 VTT 终点'),
      settings: parseSettings(timing[3]),
      lines: textLines,
    });
  }
  return { regions, cues };
}
