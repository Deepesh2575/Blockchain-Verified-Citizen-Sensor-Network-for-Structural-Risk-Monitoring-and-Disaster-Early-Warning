const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const sourcePath = process.env.SQLITE_DB_PATH || './data/gateway.db';
const backupDirectory = process.env.SQLITE_BACKUP_DIR || './backups';

if (sourcePath === ':memory:') {
    console.error('Cannot back up an in-memory SQLite database.');
    process.exit(1);
}

const resolvedSource = path.resolve(sourcePath);
if (!fs.existsSync(resolvedSource)) {
    console.error(`SQLite source database does not exist: ${resolvedSource}`);
    process.exit(1);
}

fs.mkdirSync(path.resolve(backupDirectory), { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupPath = path.resolve(backupDirectory, `gateway-${stamp}.sqlite`);
const escapedBackupPath = backupPath.replace(/'/g, "''");

const db = new DatabaseSync(resolvedSource, { readOnly: true });
try {
    db.exec(`VACUUM INTO '${escapedBackupPath}'`);
} finally {
    db.close();
}

console.log(`Backup created: ${backupPath}`);
