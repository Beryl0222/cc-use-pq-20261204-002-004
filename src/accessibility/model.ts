import {
  choice,
  DeskError,
  exactKeys,
  fields,
  identifier,
  integer,
  language,
  list,
  text,
  unique,
} from '../episode/inputs.js';
import { MAX_TIME, type Interval } from '../episode/time.js';

/**
 * 无障碍字幕稿（SDH）的数据模型。
 *
 * 三类内容必须显式区分：
 * - dialogue：对白，必须绑定说话人归属；
 * - narrative：叙事性声音（推动剧情理解的关键声响，如敲门、铃声）；
 * - background：背景声音（环境声、音乐等，容量不足时可移动或省去）。
 *
 * 与普通字幕轨不同，无障碍稿允许条目在源时间上重叠，
 * 重叠如何落到实际呈现时段与屏幕空间由 planner 决定。
 */
export type AccessCategory = 'dialogue' | 'narrative' | 'background';
export type LaneAnchor = 'bottom' | 'top' | 'left' | 'right';

export interface AccessItem {
  id: string;
  category: AccessCategory;
  scene?: string;
  start: number;
  end: number;
  /** 目标语种的字幕文本，可含显式换行与 <b>/<i>/<u> 标记。 */
  text: string;
  /** 对白的说话人标识；dialogue 类别必填。 */
  speaker?: string;
  /** 屏幕上展示的归属标签；缺省使用 speaker。 */
  label?: string;
  /** 是否为必须保留的关键内容；缺省：对白/叙事为 true，背景为 false。 */
  critical: boolean;
  /** 单条目允许的同步偏差（毫秒），覆盖 layout.maxShift。 */
  maxShift?: number;
}

export interface LaneSpec {
  id: string;
  anchor: LaneAnchor;
  /** 该空间内一块字幕最多行数。 */
  lines: number;
  /** 每行最大显示宽度（按 Segmenter 列宽计）。 */
  columns: number;
  /** 区域宽度（视口百分比），缺省 100。 */
  width?: number;
}

export interface LayoutSpec {
  locale: string;
  /** 播放方声明的同屏最多字幕块数量。 */
  maxConcurrent: number;
  maxLines: number;
  maxColumns: number;
  /** 单块阅读速度上限（字符/秒）。 */
  maxCps: number;
  minDuration: number;
  maxDuration: number;
  /** 允许相对源时间移动的合理同步范围（毫秒，端点偏差）。 */
  maxShift: number;
  /** 是否为对白自动补说话人前缀。 */
  speakerPrefix: boolean;
  lanes: LaneSpec[];
}

export interface AccessibilityDraft {
  episode?: string;
  locale: string;
  layout: LayoutSpec;
  items: AccessItem[];
}

export const ACCESS_CATEGORIES = ['dialogue', 'narrative', 'background'] as const satisfies readonly AccessCategory[];

export const LAYOUT_DEFAULTS = {
  locale: 'en',
  maxConcurrent: 2,
  maxLines: 2,
  maxColumns: 34,
  maxCps: 18,
  minDuration: 650,
  maxDuration: 7000,
  maxShift: 1200,
  speakerPrefix: true,
} as const;

function booleanValue(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    throw new DeskError('invalid_boolean', path + ' 须为布尔值');
  }
  return value;
}

const ALLOWED_MARKUP = /<\/?(?:b|i|u)>/gu;

/** 与普通 SRT 相同的标记规则：只允许成对闭合的 b/i/u，且不能出现裸露尖括号。 */
function captionMarkup(value: string, label: string): string {
  const literal = value.replace(ALLOWED_MARKUP, '');
  if (literal.includes('<') || literal.includes('>') || value.includes('-->')) {
    throw new DeskError('subtitle_markup', label + ' 含无效的字幕标记');
  }
  const stack: string[] = [];
  for (const tag of value.matchAll(/<(\/?)(b|i|u)>/gu)) {
    const name = tag[2]!;
    if (tag[1] === '/') {
      if (stack.pop() !== name) {
        throw new DeskError('subtitle_markup', label + ' 的字幕标记未正确闭合');
      }
    } else {
      stack.push(name);
    }
  }
  if (stack.length) {
    throw new DeskError('subtitle_markup', label + ' 的字幕标记未闭合');
  }
  return value;
}

function readLane(value: unknown, index: number, layout: Pick<LayoutSpec, 'maxLines' | 'maxColumns'>): LaneSpec {
  const label = '字幕空间 ' + (index + 1);
  const row = fields(value, label);
  exactKeys(row, ['id', 'anchor', 'lines', 'columns', 'width'], label);
  const id = identifier(row.id, label + ' ID');
  const anchor = choice(row.anchor ?? 'bottom', ['bottom', 'top', 'left', 'right'] as const, label + ' 锚点');
  return {
    id,
    anchor,
    lines: integer(row.lines ?? layout.maxLines, 1, 8, label + ' 行数'),
    columns: integer(row.columns ?? layout.maxColumns, 4, 120, label + ' 列宽'),
    ...(row.width === undefined ? {} : { width: integer(row.width, 1, 100, label + ' 宽度') }),
  };
}

export function readLayout(value: unknown, localeFallback: string): LayoutSpec {
  const data = value === undefined || value === null ? {} : fields(value, '同屏排版限制');
  if (value !== undefined && value !== null) {
    exactKeys(data, [
      'locale', 'maxConcurrent', 'maxLines', 'maxColumns', 'maxCps',
      'minDuration', 'maxDuration', 'maxShift', 'speakerPrefix', 'lanes',
    ], '同屏排版限制');
  }
  const locale = data.locale === undefined ? localeFallback : language(data.locale, '排版语种');
  const maxLines = integer(data.maxLines ?? LAYOUT_DEFAULTS.maxLines, 1, 8, 'maxLines');
  const minDuration = integer(data.minDuration ?? LAYOUT_DEFAULTS.minDuration, 1, 10000, 'minDuration');
  const maxDuration = integer(data.maxDuration ?? LAYOUT_DEFAULTS.maxDuration, minDuration, 30000, 'maxDuration');
  const maxConcurrent = integer(data.maxConcurrent ?? LAYOUT_DEFAULTS.maxConcurrent, 1, 8, 'maxConcurrent');
  const maxColumns = integer(data.maxColumns ?? LAYOUT_DEFAULTS.maxColumns, 4, 120, 'maxColumns');
  const maxCps = integer(data.maxCps ?? LAYOUT_DEFAULTS.maxCps, 1, 80, 'maxCps');
  const maxShift = integer(data.maxShift ?? LAYOUT_DEFAULTS.maxShift, 0, 10000, 'maxShift');
  const speakerPrefix = data.speakerPrefix === undefined
    ? LAYOUT_DEFAULTS.speakerPrefix
    : booleanValue(data.speakerPrefix, 'speakerPrefix');
  const lanes = data.lanes === undefined
    ? Array.from({ length: maxConcurrent }, (_, index): LaneSpec => ({
        id: 'lane-' + (index + 1),
        anchor: index % 2 === 0 ? 'bottom' : 'top',
        lines: maxLines,
        columns: maxColumns,
      }))
    : list(data.lanes, '字幕空间', 8, 1).map((item, index) => readLane(item, index, { maxLines, maxColumns }));
  unique(lanes, lane => lane.id, '字幕空间');
  return {
    locale,
    maxConcurrent,
    maxLines,
    maxColumns,
    maxCps,
    minDuration,
    maxDuration,
    maxShift,
    speakerPrefix,
    lanes,
  };
}

export function readAccessibility(value: unknown, localeFallback: string = LAYOUT_DEFAULTS.locale): AccessibilityDraft {
  const data = fields(value, '无障碍字幕稿');
  exactKeys(data, ['episode', 'locale', 'layout', 'items'], '无障碍字幕稿');
  const locale = data.locale === undefined ? localeFallback : language(data.locale, '无障碍稿语种');
  const layout = readLayout(data.layout, locale);
  const items = list(data.items ?? [], '无障碍条目', 1200, 0).map((value, index): AccessItem => {
    const label = '无障碍条目 ' + (index + 1);
    const row = fields(value, label);
    exactKeys(row, [
      'id', 'category', 'scene', 'start', 'end', 'text',
      'speaker', 'label', 'critical', 'maxShift',
    ], label);
    const id = identifier(row.id, label + ' ID');
    const category = choice(row.category, ACCESS_CATEGORIES, label + ' 类别');
    const start = integer(row.start, 0, MAX_TIME - 1, label + ' 起点');
    const end = integer(row.end, start + 1, MAX_TIME, label + ' 终点');
    const textValue = captionMarkup(text(row.text, label + ' 文本', 900, true), label);
    const speaker = row.speaker === undefined ? undefined : identifier(row.speaker, label + ' 说话人');
    if (category === 'dialogue' && speaker === undefined) {
      throw new DeskError('attribution_missing', label + '（' + id + '）是对白却没有声明说话人归属');
    }
    const item: AccessItem = {
      id,
      category,
      start,
      end,
      text: textValue,
      ...(speaker === undefined ? {} : { speaker }),
      ...(row.scene === undefined ? {} : { scene: identifier(row.scene, label + ' 场景') }),
      ...(row.label === undefined ? {} : { label: text(row.label, label + ' 归属标签', 64) }),
      critical: row.critical === undefined ? category !== 'background' : booleanValue(row.critical, label + ' 关键标记'),
      ...(row.maxShift === undefined ? {} : { maxShift: integer(row.maxShift, 0, 10000, label + ' 同步偏差') }),
    };
    return item;
  });
  unique(items, item => item.id, '无障碍条目');
  return {
    ...(data.episode === undefined ? {} : { episode: identifier(data.episode, '集号') }),
    locale,
    layout,
    items,
  };
}

/**
 * 接受两种输入：
 * 1. 独立的无障碍稿 `{ locale, layout, items }`；
 * 2. 完整审核材料 `{ script, track, profile, accessibility }`，
 *    语种可从 track/profile 回退。
 */
export function readAccessMaterial(value: unknown): AccessibilityDraft {
  const data = fields(value, '无障碍材料');
  if (Object.hasOwn(data, 'accessibility')) {
    const wrapper = data.accessibility;
    const wrapperRow = wrapper === null || typeof wrapper !== 'object' || Array.isArray(wrapper)
      ? undefined
      : wrapper as Record<string, unknown>;
    const fallback =
      (data.track !== null && typeof data.track === 'object' && !Array.isArray(data.track)
        ? (data.track as Record<string, unknown>).locale
        : undefined)
      ?? (data.profile !== null && typeof data.profile === 'object' && !Array.isArray(data.profile)
        ? (data.profile as Record<string, unknown>).locale
        : undefined);
    return readAccessibility(wrapper, typeof fallback === 'string' ? fallback : LAYOUT_DEFAULTS.locale);
  }
  if (Object.hasOwn(data, 'items')) {
    return readAccessibility(data, LAYOUT_DEFAULTS.locale);
  }
  throw new DeskError('invalid_input', '无障碍材料须包含 items 或 accessibility 字段');
}

export function itemInterval(item: AccessItem): Interval {
  return { start: item.start, end: item.end };
}

/** 同步容差：条目级覆盖优先，否则用版面声明的全局范围。 */
export function syncTolerance(item: AccessItem, layout: LayoutSpec): number {
  return item.maxShift ?? layout.maxShift;
}
