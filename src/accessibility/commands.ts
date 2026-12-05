import { readFileSync, lstatSync } from 'node:fs';
import { DeskError, identifier, sha, text } from '../episode/inputs.js';
import { readAccessMaterial, type AccessibilityDraft } from './model.js';
import { planAccessibility, type AccessConflict } from './planner.js';
import {
  buildAccessBundle, materializeAccessBundle, type AccessDecisionRecord,
} from './bundle.js';
import { verifyAccessBundle, type VerifiedAccessBundle } from './verify.js';

const MAX_INPUT_BYTES = 8 * 1024 * 1024;

export function readJsonFile(path: string): unknown {
  const meta = lstatSync(path);
  if (!meta.isFile() || meta.size > MAX_INPUT_BYTES) {
    throw new DeskError('input_file', '只接受 8 MiB 以内的普通 JSON 文件');
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/u, '')) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new DeskError('input_json', '输入 JSON 无法解析');
    }
    throw error;
  }
}

export function loadAccessDraft(path: string): AccessibilityDraft {
  return readAccessMaterial(readJsonFile(path));
}

export interface AccessInspectResult {
  draftFingerprint: string;
  plan: ReturnType<typeof planAccessibility>;
}

export function runAccessInspect(path: string): AccessInspectResult {
  const draft = loadAccessDraft(path);
  return { draftFingerprint: sha(draft), plan: planAccessibility(draft) };
}

function readDecisions(path: string): AccessDecisionRecord[] {
  const value = readJsonFile(path);
  let rawList: unknown[];
  if (Array.isArray(value)) {
    rawList = value;
  } else if (value !== null && typeof value === 'object' && Array.isArray((value as Record<string, unknown>).decisions)) {
    rawList = (value as Record<string, unknown>).decisions as unknown[];
  } else {
    throw new DeskError('invalid_input', '决定文件须为数组或含 decisions 数组的对象');
  }
  return rawList.map((entry, index): AccessDecisionRecord => {
    const label = '审核决定 ' + (index + 1);
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new DeskError('invalid_input', label + ' 须为对象');
    }
    const row = entry as Record<string, unknown>;
    for (const key of ['conflict', 'reviewer', 'reason']) {
      if (!(key in row)) {
        throw new DeskError('unknown_field', label + ' 缺少字段 ' + key);
      }
    }
    if (typeof row.conflict !== 'string' || !/^[0-9a-f]{64}$/u.test(row.conflict)) {
      throw new DeskError('invalid_fingerprint', label + ' 的 conflict 须为完整 SHA-256');
    }
    const outcome = row.outcome === undefined ? 'waive' : row.outcome;
    if (outcome !== 'waive') {
      throw new DeskError('invalid_choice', label + ' 目前只支持 waive 决定');
    }
    return {
      conflict: row.conflict,
      outcome: 'waive',
      reviewer: identifier(row.reviewer, label + ' 审核人'),
      reason: text(row.reason, label + ' 理由', 400),
    };
  });
}

function publicConflict(conflict: AccessConflict): AccessConflict {
  return conflict;
}

export interface AccessExportResult {
  output: string;
  delivery: string;
  manifestHash: string;
  summary: {
    cues: number;
    omitted: number;
    conflictsBlock: number;
    conflictsReview: number;
    waived: number;
    keySoundsRetained: number;
    keySoundsTotal: number;
    ready: boolean;
  };
  verify: VerifiedAccessBundle;
}

export function runAccessExport(inputPath: string, outputRoot: string, decisionsPath?: string): AccessExportResult {
  const draft = loadAccessDraft(inputPath);
  const decisions = decisionsPath === undefined ? [] : readDecisions(decisionsPath);
  const plan = planAccessibility(draft);

  const known = new Map(plan.conflicts.map(conflict => [conflict.id, conflict]));
  for (const decision of decisions) {
    const conflict = known.get(decision.conflict);
    if (!conflict) {
      throw new DeskError('finding_missing', '决定引用的冲突在当前无障碍计划中不存在');
    }
    if (conflict.severity === 'block') {
      throw new DeskError('access_decision_blocked', '硬性排版冲突须修改无障碍稿或播放方声明，不能以放行决定覆盖', {
        conflict: publicConflict(conflict),
      });
    }
  }
  const waived = new Set(decisions.map(decision => decision.conflict));
  const unresolved = plan.conflicts.filter(conflict => !waived.has(conflict.id));
  if (unresolved.length > 0) {
    throw new DeskError('access_conflicts', '还有 ' + unresolved.length
      + ' 个无障碍排版冲突待处理；请修改稿件/版面声明，或对 review 级冲突提交放行决定', {
        conflicts: unresolved.map(publicConflict),
      });
  }

  const bundle = buildAccessBundle(draft, plan, decisions);
  const output = materializeAccessBundle(outputRoot, bundle);
  const verify = verifyAccessBundle(output);
  return {
    output,
    delivery: bundle.delivery,
    manifestHash: verify.manifestHash,
    summary: {
      cues: plan.blocks.length,
      omitted: plan.omitted.length,
      conflictsBlock: plan.stats.conflictsBlock,
      conflictsReview: plan.stats.conflictsReview,
      waived: decisions.length,
      keySoundsRetained: verify.keySounds.retained,
      keySoundsTotal: verify.keySounds.total,
      ready: plan.ready || decisions.length > 0,
    },
    verify,
  };
}

export function runAccessVerify(path: string, expectedHash?: string): VerifiedAccessBundle {
  return verifyAccessBundle(path, expectedHash);
}

// 便于外部直接以 JSON 材料字符串驱动（测试与编排使用）。
export function planFromJson(value: unknown): ReturnType<typeof planAccessibility> {
  const draft = readAccessMaterial(value);
  return planAccessibility(draft);
}

export function draftFromJson(value: unknown): AccessibilityDraft {
  return readAccessMaterial(value);
}
