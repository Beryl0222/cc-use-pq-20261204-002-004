import { lstatSync, readFileSync } from 'node:fs';
import { bundle, materialize } from './delivery/bundle.js';
import { verifyBundle } from './delivery/verify.js';
import { choice, DeskError, identifier } from './episode/inputs.js';
import { WrapAdvisor } from './language/wrap.js';
import { compare } from './review/compare.js';
import { parseInput, revision } from './review/inspection.js';
import { current, readRequest } from './review/state.js';
import { timeline } from './review/timeline.js';
import { readFilters, worklist } from './review/worklist.js';
import { Journal } from './storage/journal.js';
import { runAccessExport, runAccessInspect, runAccessVerify } from './accessibility/commands.js';

const help = [
  '用法',
  '  node dist/cli.js inspect INPUT.json',
  '  node dist/cli.js apply ROOT EPISODE LOCALE REQUEST.json',
  '  node dist/cli.js status ROOT EPISODE LOCALE',
  '  node dist/cli.js worklist ROOT EPISODE LOCALE [FILTER.json]',
  '  node dist/cli.js timeline ROOT EPISODE LOCALE [SCENE]',
  '  node dist/cli.js compare ROOT EPISODE LOCALE FROM TO',
  '  node dist/cli.js suggest ROOT EPISODE LOCALE CUE',
  '  node dist/cli.js export ROOT EPISODE LOCALE DELIVERY OUTPUT',
  '  node dist/cli.js verify OUTPUT [MANIFEST_SHA256]',
  '  node dist/cli.js access-inspect INPUT.json',
  '  node dist/cli.js access-export INPUT.json OUTPUT_DIR [DECISIONS.json]',
  '  node dist/cli.js access-verify OUTPUT [MANIFEST_SHA256]',
].join('\n');

function jsonInput(path: string): unknown {
  const meta = lstatSync(path);
  if (!meta.isFile() || meta.size > 8 * 1024 * 1024) {
    throw new DeskError('input_file', '只接受 8 MiB 以内的普通 JSON 文件');
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, '')) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new DeskError('input_json', '输入 JSON 无法解析');
    }
    throw error;
  }
}

const arity = {
  apply: [4],
  status: [3],
  worklist: [3, 4],
  timeline: [3, 4],
  compare: [5],
  suggest: [4],
  export: [5],
} as const;

const ACCESS_INSPECT_VERBS = new Set(['access-inspect', 'access-plan', 'accessibility-inspect', 'sdh-inspect']);
const ACCESS_EXPORT_VERBS = new Set(['access-export', 'access-deliver', 'accessibility-export', 'sdh-export']);
const ACCESS_VERIFY_VERBS = new Set(['access-verify', 'accessibility-verify', 'sdh-verify']);

/** 把 access-* 别名与 `access <action>` 分组写法统一成 [action, ...args]。 */
function normalizeAccessVerb(verb: string | undefined, args: readonly string[]): [string, ...string[]] | null {
  if (verb && ACCESS_INSPECT_VERBS.has(verb)) {
    return ['inspect', ...args];
  }
  if (verb && ACCESS_EXPORT_VERBS.has(verb)) {
    return ['export', ...args];
  }
  if (verb && ACCESS_VERIFY_VERBS.has(verb)) {
    return ['verify', ...args];
  }
  if (verb === 'access' || verb === 'accessibility' || verb === 'sdh') {
    const [action, ...rest] = args;
    if (action === 'inspect' || action === 'plan') {
      return ['inspect', ...rest];
    }
    if (action === 'export' || action === 'deliver') {
      return ['export', ...rest];
    }
    if (action === 'verify') {
      return ['verify', ...rest];
    }
  }
  return null;
}

function execute(argv: string[]): unknown {
  const [verb, ...args] = argv;
  if (verb === 'inspect') {
    if (args.length !== 1) {
      throw new DeskError('usage', help);
    }
    const version = revision(parseInput(jsonInput(args[0]!)), null);
    return { revision: version.id, ...version.inspection };
  }
  if (verb === 'verify' && (args.length === 1 || args.length === 2)) {
    return verifyBundle(args[0]!, args[1]);
  }
  const accessVerb = normalizeAccessVerb(verb, args);
  if (accessVerb) {
    const [action, ...rest] = accessVerb;
    if (action === 'inspect') {
      if (rest.length !== 1) {
        throw new DeskError('usage', help);
      }
      const inspected = runAccessInspect(rest[0]!);
      return { draftFingerprint: inspected.draftFingerprint, ...inspected.plan };
    }
    if (action === 'export') {
      if (rest.length < 2 || rest.length > 3) {
        throw new DeskError('usage', help);
      }
      return runAccessExport(rest[0]!, rest[1]!, rest[2]);
    }
    if (action === 'verify') {
      if (rest.length !== 1 && rest.length !== 2) {
        throw new DeskError('usage', help);
      }
      return runAccessVerify(rest[0]!, rest[1]);
    }
  }
  if (!verb || !Object.hasOwn(arity, verb)) {
    throw new DeskError('usage', help);
  }
  const action = choice(verb, ['apply', 'status', 'worklist', 'timeline', 'compare', 'suggest', 'export'], '操作');
  if (!(arity[action] as readonly number[]).includes(args.length)) {
    throw new DeskError('usage', help);
  }
  const [path, episode, locale, first, second] = args;
  const journal = new Journal(path!, episode!, locale!, action === 'apply');
  if (action === 'apply') {
    const request = readRequest(jsonInput(first!));
    const result = journal.commit(request);
    return { ...result.receipt, replay: result.replay };
  }
  const state = journal.load();
  if (action === 'timeline') {
    return timeline(state, first);
  }
  if (action === 'worklist') {
    return worklist(state, readFilters(first ? jsonInput(first) : {}));
  }
  if (action === 'export') {
    const value = bundle(state, first!);
    return { output: materialize(second!, value), manifest: value.manifest };
  }
  if (action === 'compare') {
    return compare(state, first!, second!);
  }
  const version = current(state);
  if (action === 'suggest') {
    const id = identifier(first, '字幕编号');
    const cue = version.input.track.cues.find(item => item.id === id);
    if (!cue) {
      throw new DeskError('cue_missing', '当前审核版本中找不到该字幕');
    }
    return new WrapAdvisor(version.input.profile).suggest(cue);
  }
  return {
    episode: state.episode,
    locale: state.locale,
    generation: state.generation,
    revision: version.id,
    stats: version.inspection.stats,
    revisions: state.revisions.map(item => ({ id: item.id, prior: item.prior })),
    deliveries: state.deliveries.map(item => ({ id: item.id, revision: item.revision, format: item.format })),
  };
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(help + '\n');
  } else {
    process.stdout.write(JSON.stringify(execute(args), null, 2) + '\n');
  }
} catch (error) {
  const response = error instanceof DeskError
    ? {
        error: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      }
    : { error: 'io', message: error instanceof Error ? error.message : String(error) };
  process.stderr.write(JSON.stringify(response) + '\n');
  process.exitCode = response.error === 'usage' ? 2 : 1;
}
