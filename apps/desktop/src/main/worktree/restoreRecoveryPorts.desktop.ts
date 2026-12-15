
import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard.js';
import {
  extractRecoveryArchive,
  inventoryWorktree,
  verifyRecoveryArchive,
} from './recoveryArchive.js';
import { configureRestoreRecoveryPorts } from './restoreRecoveryPorts.js';

configureRestoreRecoveryPorts({
  supportsEncryptedArchive: true,
  withLegacyWorktreeRuntimeGuard: (task) => withLegacyWorktreeRuntimeGuard(task),
  inventoryWorktree: (...args) => inventoryWorktree(...args),
  verifyRecoveryArchive: (...args) => verifyRecoveryArchive(...args),
  extractRecoveryArchive: (...args) => extractRecoveryArchive(...args),
});
