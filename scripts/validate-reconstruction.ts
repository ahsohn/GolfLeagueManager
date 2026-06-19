// READ-ONLY validation for historical roster reconstruction feasibility.
// Run: npx tsx scripts/validate-reconstruction.ts
import { config } from 'dotenv';
config({ path: '.env.local' });
import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL!);

function h(t: string) { console.log('\n=== ' + t + ' ==='); }

(async () => {
  // 1) Golfer name uniqueness (resolves waiver_log name -> golfer_id ambiguity)
  h('1. Golfer name uniqueness');
  const golfers = await sql`SELECT COUNT(*)::int n, COUNT(DISTINCT name)::int d FROM golfers` as any[];
  console.log(`golfers total=${golfers[0].n}, distinct names=${golfers[0].d}`);
  const dupNames = await sql`SELECT name, COUNT(*)::int c FROM golfers GROUP BY name HAVING COUNT(*) > 1 ORDER BY c DESC` as any[];
  console.log(`duplicate names: ${dupNames.length}`, dupNames.slice(0, 10));

  // 2) espn_id coverage (the manual_entry gap; golfers without espn_id can't be auto-fetched)
  h('2. ESPN ID coverage on golfers');
  const espn = await sql`SELECT COUNT(*)::int n, COUNT(espn_id)::int with_id FROM golfers` as any[];
  console.log(`golfers=${espn[0].n}, with espn_id=${espn[0].with_id}, missing=${espn[0].n - espn[0].with_id}`);

  // 3) Universe of golfers needing scores: distinct golfers in rosters + waiver_log history
  h('3. Universe of golfers ever rostered');
  const rosterG = await sql`SELECT COUNT(DISTINCT golfer_id)::int c FROM rosters` as any[];
  console.log(`distinct golfers in current rosters=${rosterG[0].c}`);
  const everG = await sql`
    SELECT COUNT(DISTINCT name)::int c FROM (
      SELECT g.name FROM rosters r JOIN golfers g ON g.golfer_id = r.golfer_id
      UNION SELECT dropped_golfer FROM waiver_log
      UNION SELECT added_golfer FROM waiver_log
    ) x` as any[];
  console.log(`distinct golfers ever rostered (current + waiver history, by name)=${everG[0].c}`);

  // 4) Closed tournaments (the "previously played" set)
  h('4. Tournaments');
  const tourn = await sql`SELECT status, COUNT(*)::int c FROM tournaments GROUP BY status ORDER BY status` as any[];
  console.log('by status:', tourn);
  const teamCount = await sql`SELECT COUNT(*)::int c FROM teams` as any[];
  console.log(`teams=${teamCount[0].c}`);

  // 5) waiver_log overview
  h('5. waiver_log overview');
  const wl = await sql`SELECT COUNT(*)::int c, MIN(timestamp) mn, MAX(timestamp) mx FROM waiver_log` as any[];
  console.log(`waivers=${wl[0].c}, earliest=${wl[0].mn}, latest=${wl[0].mx}`);

  // 6) Do waiver_log names resolve to the golfers table?
  h('6. waiver_log name resolvability');
  const unresolved = await sql`
    SELECT DISTINCT nm FROM (
      SELECT dropped_golfer nm FROM waiver_log
      UNION SELECT added_golfer FROM waiver_log
    ) w WHERE nm NOT IN (SELECT name FROM golfers)` as any[];
  console.log(`waiver names NOT found in golfers table: ${unresolved.length}`, unresolved.slice(0, 15).map(r => r.nm));

  // 7) Waiver-chain consistency per (team, slot): rewind validator
  h('7. Waiver-chain consistency (rewind validator)');
  const rosters = await sql`
    SELECT r.team_id, r.slot, g.name FROM rosters r JOIN golfers g ON g.golfer_id = r.golfer_id` as any[];
  const curr = new Map<string, string>();
  for (const r of rosters) curr.set(`${r.team_id}-${r.slot}`, r.name);

  const waivers = await sql`
    SELECT team_id, slot, dropped_golfer, added_golfer, timestamp
    FROM waiver_log ORDER BY team_id, slot, timestamp ASC` as any[];

  const bySlot = new Map<string, any[]>();
  for (const w of waivers) {
    const k = `${w.team_id}-${w.slot}`;
    if (!bySlot.has(k)) bySlot.set(k, []);
    bySlot.get(k)!.push(w);
  }

  let chainBreaks = 0, endMismatch = 0, slotsWithWaivers = 0;
  const breakExamples: string[] = [];
  for (const [k, ws] of bySlot) {
    slotsWithWaivers++;
    // adjacent: added of N should equal dropped of N+1
    for (let i = 0; i < ws.length - 1; i++) {
      if (ws[i].added_golfer !== ws[i + 1].dropped_golfer) {
        chainBreaks++;
        if (breakExamples.length < 8)
          breakExamples.push(`slot ${k}: "${ws[i].added_golfer}" -> next dropped "${ws[i + 1].dropped_golfer}"`);
      }
    }
    // final added should equal current roster occupant
    const last = ws[ws.length - 1].added_golfer;
    const cur = curr.get(k);
    if (cur !== undefined && last !== cur) {
      endMismatch++;
      if (breakExamples.length < 16)
        breakExamples.push(`slot ${k}: last added "${last}" != current "${cur}"`);
    }
  }
  console.log(`slots with >=1 waiver: ${slotsWithWaivers}`);
  console.log(`adjacent chain breaks: ${chainBreaks}`);
  console.log(`final-vs-current mismatches: ${endMismatch}`);
  if (breakExamples.length) console.log('examples:', breakExamples);

  // 8) Slots with waivers but current occupant unknown / orphan slots
  h('8. Coverage');
  console.log(`current roster slots: ${rosters.length} (expect teams*10 = ${teamCount[0].c * 10})`);

  console.log('\nDONE (read-only).');
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
