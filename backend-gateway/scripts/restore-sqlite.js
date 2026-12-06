const fs = require('fs');
const path = require('path');

const backupPath = process.argv[2];
const targetPath = process.env.SQLITE_DB_PATH || './data/gateway.db';

if (!backupPath) {
    console.error('Usage: npm run restore -- <backup.sqlite>');
    process.exit(1);
}
if (process.argv.includes('--force') === false) {
    console.error('Restore replaces the live database. Re-run with --force after stopping the gateway.');
    process.exit(1);
}
if (targetPath === ':memory:') {
    console.error('Cannot restore into an in-memory SQLite database.');
    process.exit(1);
}

const resolvedBackup = path.resolve(backupPath);
const resolvedTarget = path.resolve(targetPath);
if (!fs.existsSync(resolvedBackup)) {
    console.error(`Backup does not exist: ${resolvedBackup}`);
    process.exit(1);
}

fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
if (fs.existsSync(resolvedTarget)) {
    fs.copyFileSync(resolvedTarget, `${resolvedTarget}.pre-restore-${stamp}`);
}
fs.copyFileSync(resolvedBackup, resolvedTarget);
console.log(`Restored ${resolvedBackup} to ${resolvedTarget}`);
