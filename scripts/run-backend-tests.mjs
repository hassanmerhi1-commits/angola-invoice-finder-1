/**
 * Run backend integration tests with Electron's Node (better-sqlite3 ABI).
 * Usage: npm test   (from repo root or backend)
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const backendRoot = path.join(root, 'backend');
const require = createRequire(import.meta.url);

const testFiles = [
  'test/backup.test.js',
  'test/transactionEngine.test.js',
  'test/stockAdjustmentFixes.test.js',
  'test/postingContract.test.js',
  'test/documentSequences.test.js',
  'test/documentSequenceFailClosed.test.js',
  'test/companySettings.test.js',
  'test/resolveBranchCaixaGlAccount.test.js',
  'test/fiscalInvoiceType.test.js',
  'test/agtFePayload.test.js',
  'test/agtRequestPayload.test.js',
  'test/agtFeSpec.test.js',
  'test/fiscalNoteMirror.test.js',
  'test/branchPostingAccounts.test.js',
  'test/expensePaymentScope.test.js',
  'test/expenseApprovers.test.js',
  'test/expenseGlPick.test.js',
  'test/notificationVisibility.test.js',
  'test/rolePermissions.test.js',
  'test/caixaOpenAccess.test.js',
  'test/accountStatement.test.js',
  'test/branchScope.test.js',
  'test/searchScope.test.js',
  'test/dateRangeFilter.test.js',
  'test/repairParentEntityCoa.test.js',
  'test/saleJournalAmounts.test.js',
  'test/incomeStatement.test.js',
  'test/purchaseReceiveGl.test.js',
  'test/trialBalanceDateFilter.test.js',
  'test/erpAuditHighRisk.test.js',
  'test/purchaseInvoiceEntryPoints.test.js',
  'test/purchaseInvoicePgIntegrity.test.js',
  'test/coaEntityNameSync.test.js',
  'test/entityCoaMoveCategory.test.js',
  'test/entityCoaClaimCode.test.js',
  'test/transactionDataReset.test.js',
  'test/closeAccountCodeGap.test.js',
  'test/goLiveGuards.test.js',
  'test/monthControl.test.js',
  'test/saleLineCost.test.js',
  'test/mixedPaymentAndTransferCost.test.js',
  'test/manualJournalEdit.test.js',
  'test/ensureAuthUsersReady.test.js',
  'test/passwordAuth.test.js',
  'test/restoreStockCost.test.js',
  'test/stockBySku.test.js',
  'test/inventoryGridBranch.test.js',
  'test/inventoryGridServerCache.test.js',
  'test/lastSaleDates.test.js',
  'test/serverUpdate.test.js',
  'test/branchCaixaOnCheckoutClient.test.js',
  'test/cityUiCache.test.js',
  'test/desktopShell.test.js',
  'test/agingAsOf.test.js',
  'test/coaAuditFixes.test.js',
  'test/supplierAuditFixes.test.js',
  'test/journalInvoiceAuditFixes.test.js',
];

function resolveElectronBinary() {
  try {
    const pkgJson = require.resolve('electron/package.json', { paths: [root] });
    const distDir = path.join(path.dirname(pkgJson), 'dist');
    if (process.platform === 'win32') {
      const exe = path.join(distDir, 'electron.exe');
      if (fs.existsSync(exe)) return exe;
    }
    if (process.platform === 'darwin') {
      const mac = path.join(distDir, 'Electron.app', 'Contents', 'MacOS', 'Electron');
      if (fs.existsSync(mac)) return mac;
    }
    const linux = path.join(distDir, 'electron');
    if (fs.existsSync(linux)) return linux;
  } catch {
    /* fall through */
  }
  return null;
}

const sqliteNode = path.join(
  backendRoot,
  'node_modules',
  'better-sqlite3',
  'build',
  'Release',
  'better_sqlite3.node',
);

if (!fs.existsSync(sqliteNode)) {
  console.error('[test] Missing better_sqlite3.node — run: cd backend && npm install');
  console.error('[test] Then: npm run rebuild:backend');
  process.exit(1);
}

const electron = resolveElectronBinary();
const nodeArgs = ['--test', ...testFiles];
const isolatedSqlitePath = path.join(os.tmpdir(), `nexor-erp-test-runner-${randomUUID()}.db`);
const isolatedEnv = {
  ...process.env,
  DB_ENGINE: 'sqlite',
  DATABASE_URL: '',
  SQLITE_PATH: isolatedSqlitePath,
  USE_POSTGRES: '',
};

if (electron) {
  console.log('[test] Running with Electron Node (ELECTRON_RUN_AS_NODE)…');
  console.log('[test] Isolated SQLITE_PATH=', isolatedSqlitePath);
  const result = spawnSync(electron, nodeArgs, {
    cwd: backendRoot,
    stdio: 'inherit',
    env: {
      ...isolatedEnv,
      ELECTRON_RUN_AS_NODE: '1',
      ELECTRON_NO_ATTACH_CONSOLE: '1',
    },
  });
  process.exit(result.status ?? 1);
}

console.log('[test] Electron not found — falling back to system Node…');
console.log('[test] Isolated SQLITE_PATH=', isolatedSqlitePath);
console.log('[test] If this fails, run: npm run rebuild:backend && use Electron from repo root.');
const result = spawnSync(process.execPath, nodeArgs, {
  cwd: backendRoot,
  stdio: 'inherit',
  env: isolatedEnv,
});
process.exit(result.status ?? 1);
