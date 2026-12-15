
import { gzip as gzipCb } from 'node:zlib';
import { promisify } from 'node:util';

import { createLogger } from '../logger.js';
import {
  panelReadDeps,
  parseBranchDiffPayload,
  parseCommitDiffPayload,
  parseCommitsPayload,
  parseFileDiffPayload,
  parseImagePreviewPayload,
  parseMarkdownPreviewPayload,
  parseReviewDataPayload,
  parseSessionId,
  readReviewBranchDiff,
  readReviewCommitDiff,
  readReviewCommits,
  readReviewData,
  readReviewFileDiff,
  readReviewImagePreview,
  readReviewMarkdownPreview,
  readReviewSummary,
} from './readCore.js';
import { createSshPreviewReaderDeps } from './sshReviewBackendCore.js';
import {
  getTurnChangeSets,
  listTurnChangeSets,
  TURN_CHANGE_SET_DETAIL_ID_LIMIT,
} from '../turn-change-set/store.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('git-review/device-op');

const gzipAsync = promisify(gzipCb);

export const GIT_REVIEW_MAX_JSON_BYTES = 1_800_000;

export interface GitReviewRemoteOpArgs {
  op: string;
  payload: unknown;
}

export type GitReviewRemoteOpResult =
  | { ok: true; result: unknown }
  | { ok: true; resultGz: string }
  | { ok: false; code: 'OVERSIZE' }
  | { ok: false; message: string };

export interface GitReviewDeviceOpDeps {
  panelReadDeps: typeof panelReadDeps;
  withSessionReviewExecution: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>;
  readReviewData: typeof readReviewData;
  readReviewSummary: typeof readReviewSummary;
  readReviewCommits: typeof readReviewCommits;
  readReviewCommitDiff: typeof readReviewCommitDiff;
  readReviewBranchDiff: typeof readReviewBranchDiff;
  readReviewFileDiff: typeof readReviewFileDiff;
  readReviewImagePreview: typeof readReviewImagePreview;
  readReviewMarkdownPreview: typeof readReviewMarkdownPreview;
  listTurnChangeSets: typeof listTurnChangeSets;
  getTurnChangeSets: typeof getTurnChangeSets;
  turnChangeSetDetailIdLimit: number;
}

const READ_OPS = new Set([
  'turn-list',
  'turn-get',
  'get',
  'summary',
  'commits',
  'commit-diff',
  'branch-diff',
  'file-diff',
  'image-preview',
  'markdown-preview',
]);

function bad(message: string): GitReviewRemoteOpResult {
  return { ok: false, message };
}

export async function encodeGitReviewRemoteOpResult(result: unknown): Promise<GitReviewRemoteOpResult> {
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json, 'utf8') <= GIT_REVIEW_MAX_JSON_BYTES) {
    return { ok: true, result };
  }
  const gzB64 = (await gzipAsync(Buffer.from(json, 'utf8'))).toString('base64');
  if (gzB64.length <= GIT_REVIEW_MAX_JSON_BYTES) {
    return { ok: true, resultGz: gzB64 };
  }
  return { ok: false, code: 'OVERSIZE' };
}

function defaultDeviceOpDeps(): GitReviewDeviceOpDeps {
  return {
    panelReadDeps,
    withSessionReviewExecution: async (_sessionId, task) => task(),
    readReviewData: (...args) => readReviewData(...args),
    readReviewSummary: (...args) => readReviewSummary(...args),
    readReviewCommits: (...args) => readReviewCommits(...args),
    readReviewCommitDiff: (...args) => readReviewCommitDiff(...args),
    readReviewBranchDiff: (...args) => readReviewBranchDiff(...args),
    readReviewFileDiff: (...args) => readReviewFileDiff(...args),
    readReviewImagePreview: (...args) => readReviewImagePreview(...args),
    readReviewMarkdownPreview: (...args) => readReviewMarkdownPreview(...args),
    listTurnChangeSets: (...args) => listTurnChangeSets(...args),
    getTurnChangeSets: (...args) => getTurnChangeSets(...args),
    turnChangeSetDetailIdLimit: TURN_CHANGE_SET_DETAIL_ID_LIMIT,
  };
}

export function createGitReviewDeviceOpHandler(
  overrides?: Partial<GitReviewDeviceOpDeps>,
): (args: GitReviewRemoteOpArgs) => Promise<GitReviewRemoteOpResult> {
  const deps: GitReviewDeviceOpDeps = { ...defaultDeviceOpDeps(), ...overrides };

  async function dispatchRemoteOp(op: string, payload: unknown): Promise<unknown> {
    switch (op) {
      case 'turn-list':
        return deps.listTurnChangeSets(parseSessionId(payload));
      case 'turn-get': {
        const sessionId = parseSessionId(payload);
        const ids = (payload as { ids?: unknown }).ids;
        if (
          !Array.isArray(ids) ||
          ids.length > deps.turnChangeSetDetailIdLimit ||
          ids.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 256)
        ) {
          throwIpcError('INVALID_PARAMS', 'Invalid turn change-set ids');
        }
        return deps.getTurnChangeSets(sessionId, ids as string[]);
      }
      case 'get': {
        const { sessionId, options } = parseReviewDataPayload(payload);
        return deps.withSessionReviewExecution(sessionId, () =>
          deps.readReviewData(sessionId, options, deps.panelReadDeps),
        );
      }
      case 'summary': {
        const sessionId = parseSessionId(payload);
        return deps.withSessionReviewExecution(sessionId, () => deps.readReviewSummary(sessionId, deps.panelReadDeps));
      }
      case 'commits': {
        const { sessionId, baseRef } = parseCommitsPayload(payload);
        return deps.withSessionReviewExecution(sessionId, () => deps.readReviewCommits(sessionId, baseRef, deps.panelReadDeps));
      }
      case 'commit-diff': {
        const { sessionId, oid, options } = parseCommitDiffPayload(payload);
        return deps.withSessionReviewExecution(sessionId, () => deps.readReviewCommitDiff(sessionId, oid, options, deps.panelReadDeps));
      }
      case 'branch-diff': {
        const { sessionId, baseRef, options } = parseBranchDiffPayload(payload);
        return deps.withSessionReviewExecution(sessionId, () =>
          deps.readReviewBranchDiff(sessionId, baseRef, options, deps.panelReadDeps),
        );
      }
      case 'file-diff': {
        const { sessionId, request } = parseFileDiffPayload(payload);
        return deps.withSessionReviewExecution(sessionId, () => deps.readReviewFileDiff(sessionId, request, deps.panelReadDeps));
      }
      case 'image-preview': {
        const { sessionId, request } = parseImagePreviewPayload(payload);
        return deps.withSessionReviewExecution(sessionId, () => deps.readReviewImagePreview(sessionId, request, { ...deps.panelReadDeps, createRemotePreviewDeps: createSshPreviewReaderDeps }));
      }
      case 'markdown-preview': {
        const { sessionId, request } = parseMarkdownPreviewPayload(payload);
        return deps.withSessionReviewExecution(sessionId, () => deps.readReviewMarkdownPreview(sessionId, request, { ...deps.panelReadDeps, createRemotePreviewDeps: createSshPreviewReaderDeps }));
      }
      default:
        return null;
    }
  }

  return async function handleRemoteOp(args: GitReviewRemoteOpArgs): Promise<GitReviewRemoteOpResult> {
    if (!args || typeof args.op !== 'string') {
      return bad('invalid remote-op args');
    }
    if (!READ_OPS.has(args.op)) {
      return bad(`unknown op: ${args.op}`);
    }
    try {
      const result = await dispatchRemoteOp(args.op, args.payload);
      return await encodeGitReviewRemoteOpResult(result);
    } catch (err) {
      if (err instanceof Error && /\[(INVALID_PARAMS|PRECONDITION_FAILED)\]/.test(err.message)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      if (/\[SSH_[A-Z_]+\]/.test(message)) {
        log.warn('git-review remote-op SSH backend unavailable', { op: args.op });
        return bad('SSH workspace review is unavailable on the controlled device');
      }
      log.warn('git-review remote-op failed', { op: args.op, message });
      return bad(message);
    }
  };
}
