import { Segmenter } from '../language/segment.js';
import type { AccessItem, LayoutSpec, LaneSpec } from './model.js';

export interface TextMetrics {
  characters: number;
  widths: number[];
}

/** 按目标语种的字形/词边界把文本折成不超过 maxColumns 的行；保留显式换行。 */
export function wrapCaption(text: string, locale: string, maxColumns: number): string[] {
  const shape = new Segmenter(locale);
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    const clusters = shape.clusters(paragraph);
    let current: string[] = [];
    let width = 0;
    const flush = () => {
      lines.push(current.map(cluster => cluster).join(''));
      current = [];
      width = 0;
    };
    for (const cluster of clusters) {
      const clusterWidth = shape.measure(cluster).columns;
      if (width + clusterWidth > maxColumns && current.length > 0) {
        // 优先在最后一个空白处断行，避免把拉丁单词从中间切开。
        let lastSpace = -1;
        for (let i = current.length - 1; i >= 0; i--) {
          if (/^\p{White_Space}+$/u.test(current[i]!)) {
            lastSpace = i;
            break;
          }
        }
        if (lastSpace > 0) {
          const kept = current.slice(0, lastSpace);
          const rest = current.slice(lastSpace + 1);
          lines.push(kept.join(''));
          current = rest;
          width = current.reduce((sum, token) => sum + shape.measure(token).columns, 0);
        } else {
          flush();
        }
      }
      current.push(cluster);
      width += clusterWidth;
    }
    if (current.length || paragraph.length === 0) {
      flush();
    }
  }
  return lines.length ? lines : [''];
}

/** 文本是否已经以归属标签开头（避免重复加前缀）。 */
export function alreadyAttributed(text: string, label: string): boolean {
  const normalized = text.normalize('NFKC').trimStart().toLocaleLowerCase();
  const target = label.normalize('NFKC').toLocaleLowerCase();
  if (!normalized.startsWith(target)) {
    return false;
  }
  const rest = normalized.slice(target.length);
  return rest.length === 0 || /^[\s:：·\]）)]/u.test(rest);
}

/**
 * 生成实际要上屏的行：对白按版面开关补说话人前缀，
 * 然后按目标空间宽度折行。返回行与每行宽度。
 */
export function prepareCaption(
  item: AccessItem,
  layout: LayoutSpec,
  lane: LaneSpec,
): { lines: string[]; characters: number; widths: number[]; excessLines: number } {
  let composed = item.text;
  if (item.category === 'dialogue' && layout.speakerPrefix) {
    const label = item.label ?? item.speaker ?? '';
    if (label && !alreadyAttributed(composed, label)) {
      const separator = layout.locale.toLowerCase().startsWith('zh') ? '：' : ': ';
      const paragraphs = composed.split('\n');
      paragraphs[0] = label + separator + paragraphs[0]!;
      composed = paragraphs.join('\n');
    }
  }
  const wrapped = wrapCaption(composed, layout.locale, lane.columns);
  const shape = new Segmenter(layout.locale);
  const widths = wrapped.map(line => shape.measure(line.replace(/<\/?(?:b|i|u)>/gu, '')).columns);
  const characters = wrapped.reduce((total, line) => total + shape.measure(line.replace(/<\/?(?:b|i|u)>/gu, '')).characters, 0);
  return {
    lines: wrapped,
    characters,
    widths,
    excessLines: Math.max(0, wrapped.length - lane.lines),
  };
}

export function cpsOf(characters: number, durationMillis: number): number {
  if (durationMillis <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.ceil((characters * 10000) / durationMillis) / 10;
}
