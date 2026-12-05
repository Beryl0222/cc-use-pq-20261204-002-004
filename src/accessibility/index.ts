export * from './model.js';
export * from './text.js';
export * from './planner.js';
export * from './vtt.js';
export * from './bundle.js';
export * from './verify.js';
export * from './commands.js';

// 常见命名别名，便于按不同入口约定调用同一实现。
export { planAccessibility as planAccessibilityDraft } from './planner.js';
export { planAccessibility as createAccessPlan } from './planner.js';
export { planAccessibility as composeAccessPlan } from './planner.js';
export { readAccessibility as parseAccessibilityDraft } from './model.js';
export { renderAccessVtt as renderAccessibilityVtt } from './vtt.js';
