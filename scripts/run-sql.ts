// Apply a .sql file to the database in .env.local.
// Usage: npx tsx scripts/run-sql.ts drizzle/migrations/0008_golfer_tournament_scores.sql
import { config } from 'dotenv';
config({ path: '.env.local' });
import { neon } from '@neondatabase/serverless';
import { readFileSync } from 'fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: tsx scripts/run-sql.ts <file.sql>');
  process.exit(1);
}

const stripComments = (s: string) =>
  s.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim();

const statements = readFileSync(file, 'utf8')
  .split(';')
  .map(stripComments)
  .filter(Boolean);

const sql = neon(process.env.DATABASE_URL!);

(async () => {
  for (const stmt of statements) {
    await sql.query(stmt);
    console.log('OK:', stmt.split('\n')[0].slice(0, 70));
  }
  console.log(`Done (${statements.length} statements).`);
})().catch((e) => {
  console.error('ERROR:', e.message);
  process.exit(1);
});
