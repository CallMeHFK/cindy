 

import fs from 'node:fs';
import path from 'node:path';
import { FILE_BROWSER_REMOTE_OP_CHANNEL } from '@cindy/device-link';
import { MAKER_INVOKE } from '../../desktop/src/main/maker-ipc/channels.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import {
  getSystemPathBlocklistWithRealpaths,
  isPathAllowedAgainst,
} from '../../desktop/src/main/filePathPolicy.js';
import { readTextFilePreview } from '../../desktop/src/main/text-file-preview.js';
import { resolveWorkspacePathCached } from '../../desktop/src/main/pathResolver.js';
import {
  type ScanAtResourcesMakerPort,
} from '../../desktop/src/main/maker-ipc/scanAtResourcesCore.js';
import { checkRemoteWorkingDir } from '../../desktop/src/main/device-link/remote-workdir-guard.js';
import {
  createFileBrowserRemoteOpHandler,
  type RemoteOpArgs,
} from '../../desktop/src/main/file-browser/deviceOpCore.js';
import { hostRuntimeLayout } from './runtime-layout.mjs';

export interface HostDeviceLinkFileOpsPorts {
   
  getMaker?: () => ScanAtResourcesMakerPort | null;
   
  getRipgrepBinaryPath?: () => string | null;
}

export interface HostFileOpRegistrationDeps extends HostDeviceLinkFileOpsPorts {
  profileDir: string;
  assertCurrent: () => void;
  refuseWhileHeld: () => void;
}

export interface HostInvokeRegistrar {
  register(channel: string, handler: (args: unknown[]) => unknown): void;
}

const log = createLogger('host-device-link-file-ops');

function isPathAllowed(filePath: string): boolean {
  return isPathAllowedAgainst(filePath, getSystemPathBlocklistWithRealpaths());
}

 
export function registerHostFileOpChannels(
  registry: HostInvokeRegistrar,
  deps: HostFileOpRegistrationDeps,
): void {
  let fallbackRipgrepResolver: (() => string) | null = null;
  const resolveRipgrepBinaryPath = (): string => {
    const injected = deps.getRipgrepBinaryPath?.();
    if (injected) return injected;
    if (!fallbackRipgrepResolver) {
      const key = `${process.platform}-${process.arch}`;
      const name = process.platform === 'win32' ? 'rg.exe' : 'rg';
      const candidate = path.join(hostRuntimeLayout().harnessRoot, 'ripgrep-bin', key, name);
      if (!fs.existsSync(candidate)) {
        throw new Error(`Bundled ripgrep not found for ${key}`);
      }
      fallbackRipgrepResolver = () => candidate;
    }
    return fallbackRipgrepResolver();
  };

  
  
  
  registry.register('text-file:read-preview', async ([params]) => {
    deps.assertCurrent();
    const result = await readTextFilePreview(params, {
      isPathAllowed,
      canServeFileTransfer: false,
    });
    deps.assertCurrent();
    return result;
  });

  
  registry.register('fs:resolve-path', async ([raw]) => {
    deps.assertCurrent();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { status: 'none' as const, candidates: [] as string[] };
    }
    const params = raw as { href?: unknown; workingDir?: unknown; refresh?: unknown };
    if (typeof params.href !== 'string' || typeof params.workingDir !== 'string') {
      return { status: 'none' as const, candidates: [] as string[] };
    }
    try {
      const result = await resolveWorkspacePathCached(params.href, params.workingDir, {
        isPathAllowed,
        refresh: params.refresh === true,
      });
      deps.assertCurrent();
      return result;
    } catch (err) {
      log.warn('fs:resolve-path failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { status: 'none' as const, candidates: [] as string[] };
    }
  });

  
  
  
  const handleFileBrowserRemoteOp = createFileBrowserRemoteOpHandler({
    checkRemoteWorkingDir: (dir) => checkRemoteWorkingDir(dir),
    getRipgrepBinaryPath: () => resolveRipgrepBinaryPath(),
    assertWriteAllowed: () => deps.refuseWhileHeld(),
    assertCurrent: () => deps.assertCurrent(),
    capabilities: {
      fileRead: false,
      dirExport: false,
      folderAttachment: false,
    },
  });

  registry.register(FILE_BROWSER_REMOTE_OP_CHANNEL, async ([args]) =>
    handleFileBrowserRemoteOp(args as RemoteOpArgs),
  );
}
