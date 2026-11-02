// Consistent copy of the live database (safe while the hub is running): node scripts/snapshot.js /app/data/backups/x.db
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const out = process.argv[2];
if (!out) { console.error('Usage: node scripts/snapshot.js <output.db>'); process.exit(1); }
const db = new DatabaseSync(path.join(process.env.DATA_DIR || '/app/data', 'hub.db'));
db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
console.error(`snapshot written to ${out}`);
