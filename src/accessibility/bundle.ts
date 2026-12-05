import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { canonical, DeskError, fileSha, sha } from '../episode/inputs.js';
import type { AccessibilityDraft, LayoutSpec } from './model.js';
import type { AccessPlan, RetentionRow } from './planner.js';
import { renderAccessVtt } from './vtt.js';

export interface AccessDecisionRecord {
  conflict: string;
  outcome: 'waive';
  reviewer: string;
  reason: string;
}

export interface AccessReport {
  schema: 1;
  kind: 'accessibility-report';
  episode: string | null;
  locale: string;
  draftFingerprint: string;
  decisions: AccessDecisionRecord[];
  plan: AccessPlan;
}

export interface AccessManifest {
  schema: 1;
  kind: 'access-bundle';
  episode: string | null;
  locale: string;
  delivery: string;
  draftFingerprint: string;
  files: Record<string, { hash: string; bytes: number }>;
  layout: LayoutSpec;
  keySounds: RetentionRow[];
  keyDialogue: RetentionRow[];
  counts: {
    cues: number;
    omitted: number;
    conflictsBlock: number;
    conflictsReview: number;
    waived: number;
  };
}

export interface AccessBundle {
  delivery: string;
  files: Map<string, string>;
  manifest: AccessManifest;
  manifestContent: string;
  report: AccessReport;
  vtt: string;
}

export function buildAccessBundle(
  draft: AccessibilityDraft,
  plan: AccessPlan,
  decisions: readonly AccessDecisionRecord[],
): AccessBundle {
  const draftFingerprint = sha(draft);
  const report: AccessReport = {
    schema: 1,
    kind: 'accessibility-report',
    episode: draft.episode ?? null,
    locale: draft.locale,
    draftFingerprint,
    decisions: [...decisions],
    plan,
  };
  const reportContent = canonical(report) + '\n';
  const vtt = renderAccessVtt(plan);
  const delivery = sha({
    schema: 1,
    kind: 'access-bundle',
    draftFingerprint,
    vttHash: fileSha(vtt),
    reportHash: fileSha(reportContent),
    decisions: [...decisions].map(item => ({ conflict: item.conflict, reviewer: item.reviewer, reason: item.reason })),
  });
  const keySounds = plan.retention.filter(row => row.category !== 'dialogue' && row.critical);
  const keyDialogue = plan.retention.filter(row => row.category === 'dialogue' && row.critical);
  const manifest: AccessManifest = {
    schema: 1,
    kind: 'access-bundle',
    episode: draft.episode ?? null,
    locale: draft.locale,
    delivery,
    draftFingerprint,
    files: {
      'accessibility.vtt': { hash: fileSha(vtt), bytes: Buffer.byteLength(vtt) },
      'accessibility-report.json': { hash: fileSha(reportContent), bytes: Buffer.byteLength(reportContent) },
    },
    layout: draft.layout,
    keySounds,
    keyDialogue,
    counts: {
      cues: plan.blocks.length,
      omitted: plan.omitted.length,
      conflictsBlock: plan.conflicts.filter(c => c.severity === 'block').length,
      conflictsReview: plan.conflicts.filter(c => c.severity === 'review').length,
      waived: decisions.length,
    },
  };
  const manifestContent = canonical(manifest) + '\n';
  const files = new Map<string, string>([
    ['accessibility.vtt', vtt],
    ['accessibility-report.json', reportContent],
    ['manifest.json', manifestContent],
  ]);
  return { delivery, files, manifest, manifestContent, report, vtt };
}

function syncPath(path: string, directory: boolean): void {
  const fd = openSync(path, constants.O_RDONLY | (directory ? constants.O_DIRECTORY : 0));
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function sameBundle(destination: string, files: Map<string, string>): boolean {
  try {
    if (!lstatSync(destination).isDirectory() || realpathSync(destination) !== destination) {
      return false;
    }
    return [...files].every(([filename, content]) => {
      const path = join(destination, filename);
      const info = lstatSync(path);
      return info.isFile() && info.size === Buffer.byteLength(content)
        && fileSha(readFileSync(path)) === fileSha(content);
    });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/** 原子发布无障碍交付目录：<outputRoot>/<deliveryId>/。 */
export function materializeAccessBundle(outputRoot: string, bundle: AccessBundle): string {
  const root = resolve(outputRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory() || root !== realpathSync(root)) {
    throw new DeskError('delivery_path', '交付路径必须是普通目录');
  }
  const destination = join(root, bundle.delivery);
  if (sameBundle(destination, bundle.files)) {
    return destination;
  }
  const temp = mkdtempSync(join(root, '.access-delivery-'));
  const created: string[] = [];
  let published = false;
  try {
    for (const [name, content] of bundle.files) {
      const path = join(temp, name);
      writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
      created.push(path);
      syncPath(path, false);
    }
    syncPath(temp, true);
    try {
      lstatSync(destination);
      if (sameBundle(destination, bundle.files)) {
        return destination;
      }
      throw new DeskError('delivery_exists', '目标目录已有不同的发行文件');
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code !== 'ENOENT') {
        throw error;
      }
    }
    renameSync(temp, destination);
    published = true;
    syncPath(root, true);
    return destination;
  } finally {
    if (!published) {
      for (const path of created) {
        unlinkSync(path);
      }
      rmdirSync(temp);
    }
  }
}
