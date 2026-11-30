// Do Training Grounds matches end honestly?
//
//   - the client can't declare a winner the server's bar doesn't agree with,
//     and an empty room can't be won
//   - a judge outage records nothing, rather than a loss
//   - a match the player walked away from is settled on its merits by the
//     server; an empty one is removed after a day, not scored
//   - the setup body is clamped to what the setup screen offers
//   - transcripts are pruned from the OLDEST matches, not the one just played
//   - medals don't count wins against opponents you wrote yourself
//
// Needs the server running and Postgres/Redis up. The sweep check needs the
// server started with ARENA_ABANDON_SWEEP_MS=8000 so a pass happens while this
// waits. Makes three or four Haiku calls (verdict sentences).
//
//   npm run arena:verify

import { PrismaClient } from "@prisma/client";
import { createClient } from "redis";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const U = "arena-probe-u";
const P = "arena-aprobe-";                 // every probe room starts with this
const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let token = "";
let rexId = "", createdRex = false;
const OWN_BOTS = [`${P}cb1`, `${P}cb2`, `${P}cb3`];

async function clean() {
  await prisma.$executeRawUnsafe(`DELETE FROM "ArenaMatch" WHERE "userId" = $1 OR "roomName" LIKE $2`, U, `${P}%`).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Message" WHERE "roomId" IN (SELECT id FROM "Room" WHERE name LIKE $1)`, `${P}%`).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE name LIKE $1 OR "creatorId" = $2`, `${P}%`, U).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "CustomBot" WHERE "ownerId" = $1`, U).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = $1`, U).catch(() => {});
  if (createdRex && rexId) await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = $1`, rexId).catch(() => {});
  const redis = createClient({ url: process.env.REDIS_URL });
  await redis.connect().then(async () => {
    await redis.del(`arena:day:${U}:${new Date().toISOString().slice(0, 10)}`);
    await redis.quit();
  }).catch(() => {});
}

type Line = { who: "u" | "bot"; score?: number; agoMs?: number };
async function seedRoom(name: string, cfg: Record<string, unknown>, lines: Line[], createdAgoMs = 0, botId = "rex") {
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Room" (id, name, "isPrivate", "creatorId", "isBotRoom", "botId", "matchConfig", "createdAt")
     VALUES ($1, $1, false, $2, true, $3, $4, NOW() - ($5::int * INTERVAL '1 millisecond'))`,
    name, U, botId, JSON.stringify(cfg), createdAgoMs);
  await prisma.$executeRawUnsafe(`INSERT INTO "RoomMember" (id, "userId", "roomId") VALUES ($1, $2, $3)`, `${name}-${U}`, U, name);
  let i = 0;
  for (const l of lines) {
    const who = l.who === "u" ? U : rexId;
    const msgId = `${name}-m${i++}`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Message" (id, content, "senderType", "roomId", "userId", "createdAt")
       VALUES ($1, $2, 'HUMAN', $3, $4, NOW() - ($5::int * INTERVAL '1 millisecond'))`,
      msgId, l.who === "u" ? "Cities that removed cars from their centres saw retail footfall rise." : "Delivery costs rose and some shops closed.",
      name, who, l.agoMs ?? 0);
    if (l.score != null) {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "Claim" (id, "messageId", "roomId", "claimantId", text, status, score, "updatedAt")
         VALUES ($1, $2, $3, $4, 'probe claim', 'SUPPORTED', $5, NOW())`,
        `${msgId}-c`, msgId, name, who, l.score);
    }
  }
}
const judge = (room: string, body: Record<string, unknown> = {}) =>
  fetch(`${SERVER}/api/arena-judge`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ roomName: room, ...body }),
  });
const arenaRow = async (room: string) =>
  (await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "ArenaMatch" WHERE "roomName" = $1`, room))[0];
const msgCount = async (room: string) =>
  (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "Message" WHERE "roomId" = $1`, room))[0].n;

async function main() {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET not set");
  token = await encode({ token: { id: U, username: "arena_probe_u", isAdmin: false }, secret, maxAge: 900 });

  await clean();
  await prisma.$executeRawUnsafe(
    `INSERT INTO "User" (id, username, email, password, "emailVerified") VALUES ($1, 'arena_probe_u', 'arena-probe-u@probe.local', 'x', NOW())`, U);
  // The built-in bot's account, as the engine finds or creates it.
  const rex = await prisma.user.findUnique({ where: { username: "Rex" }, select: { id: true } });
  if (rex) rexId = rex.id;
  else {
    rexId = (await prisma.user.create({ data: { username: "Rex", email: "bot.rex@veritas.internal", password: "__bot__" } as any })).id;
    createdRex = true;
  }
  const prop = (threshold: number, ranked = false) => ({ type: "proposition", threshold, topic: "Probe topic", ranked });

  console.log("\nThe client can't declare the winner");
  await seedRoom(`${P}empty`, prop(70), []);
  let r = await judge(`${P}empty`, { forcedWinner: "human" });
  let row = await arenaRow(`${P}empty`);
  check("an empty room asserting a win is recorded as a loss", r.ok && row?.winner === "bot", `HTTP ${r.status}, winner=${row?.winner}, "${row?.verdict}"`);

  await seedRoom(`${P}behind`, prop(70), [{ who: "u", score: 40 }, { who: "bot", score: 80 }]);
  r = await judge(`${P}behind`, { forcedWinner: "human" });
  row = await arenaRow(`${P}behind`);
  check("a claimed win the bar disagrees with (bar 33%) is not honoured", r.ok && row?.winner === "bot", `winner=${row?.winner}`);

  // Six finished matches from earlier days, oldest first, each with a transcript.
  for (let i = 1; i <= 6; i++) {
    const name = `${P}old${i}`;
    await seedRoom(name, prop(70), [{ who: "u", agoMs: (8 - i) * 86_400_000 }], (8 - i) * 86_400_000);
    await prisma.$executeRawUnsafe(
      `INSERT INTO "ArenaMatch" ("roomName","userId","botId","winner","verdict","scoreImpact","ranked","createdAt")
       VALUES ($1, $2, 'rex', 'bot', 'old', -0.3, false, NOW() - ($3::int * INTERVAL '1 day'))`, name, U, 8 - i);
  }
  const eloBefore = Number((await prisma.$queryRawUnsafe<any[]>(`SELECT "arenaElo" FROM "User" WHERE id = $1`, U))[0]?.arenaElo ?? 1200);
  await seedRoom(`${P}ahead`, prop(70, true), [{ who: "u", score: 90 }, { who: "bot", score: 30 }]);
  r = await judge(`${P}ahead`, { forcedWinner: "human" });
  row = await arenaRow(`${P}ahead`);
  check("a win the bar confirms (75% vs 70%) is honoured", r.ok && row?.winner === "human", `winner=${row?.winner}`);
  check("  …and decided without a judge call (rubric verdict)", /Average claim score/.test(row?.verdict ?? ""), `"${row?.verdict}"`);
  const eloAfter = Number((await prisma.$queryRawUnsafe<any[]>(`SELECT "arenaElo" FROM "User" WHERE id = $1`, U))[0]?.arenaElo);
  check("  …a ranked win moves the arena rating once", eloAfter > eloBefore && Number(row?.arenaEloBefore) === eloBefore && Number(row?.arenaEloAfter) === eloAfter, `${eloBefore} → ${eloAfter}`);
  r = await judge(`${P}ahead`, { forcedWinner: "human" });
  const eloAgain = Number((await prisma.$queryRawUnsafe<any[]>(`SELECT "arenaElo" FROM "User" WHERE id = $1`, U))[0]?.arenaElo);
  check("  …and judging it again returns the stored result, rating unchanged", r.ok && eloAgain === eloAfter, `${eloAgain}`);

  console.log("\nTranscripts are pruned from the oldest matches");
  check("the match just judged keeps its transcript", (await msgCount(`${P}ahead`)) === 2, `${await msgCount(`${P}ahead`)} messages`);
  const oldCounts = [];
  for (let i = 1; i <= 6; i++) oldCounts.push(await msgCount(`${P}old${i}`));
  // Newest five: ahead, behind, empty, old6, old5. Pruned: old1–old4.
  check("matches past the newest five lose theirs", oldCounts.slice(0, 4).every((n) => n === 0) && oldCounts.slice(4).every((n) => n === 1), `old1..6 = ${oldCounts.join(",")}`);

  console.log("\nWith nothing scored, the judge model decides");
  await seedRoom(`${P}unscored`, prop(70), [{ who: "u" }, { who: "bot" }]);
  r = await judge(`${P}unscored`);
  const unscored: any = await r.json().catch(() => ({}));
  row = await arenaRow(`${P}unscored`);
  // The model's reply often carries text after the JSON; parsing that used to
  // throw on every call, which now would read as "judge unavailable".
  check("a real judge reply is parsed and recorded", r.ok && !!row && (row.winner === "human" || row.winner === "bot") && row.verdict !== "The debate was inconclusive.",
    `HTTP ${r.status}${r.ok ? `, winner=${row?.winner}, "${row?.verdict}"` : `, ${unscored.error}`}`);

  console.log("\nA judge outage records nothing");
  {
    // In-process, with a key the API will refuse — the only way to make the
    // model call fail on demand. Required after the env change: the client is
    // built at import.
    process.env.ANTHROPIC_API_KEY = "sk-ant-invalid-probe";
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { judgeMatch, JudgeUnavailableError } = require("../services/debateBot");
    await seedRoom(`${P}outage`, prop(70), [{ who: "u" }]);          // spoke, nothing scored
    let threw: any = null;
    try { await judgeMatch(`${P}outage`, `${P}outage`, U, "rex", prisma, false, undefined); } catch (e) { threw = e; }
    check("no scored claims and no model → JudgeUnavailableError, not a loss", threw instanceof JudgeUnavailableError, threw ? threw.name : "returned a result");
    check("  …and nothing was recorded", !(await arenaRow(`${P}outage`)));
    await prisma.$executeRawUnsafe(`DELETE FROM "Message" WHERE "roomId" = $1`, `${P}outage`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE id = $1`, `${P}outage`);
  }

  console.log("\nThe setup body is clamped");
  r = await fetch(`${SERVER}/api/bot-rooms`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ botId: "rex", winCondition: { type: "proposition", threshold: 1, ranked: true, customBotId: "zzz", topic: "Probe topic" } }),
  });
  const made: any = await r.json().catch(() => ({}));
  const cfgRow = made?.name ? (await prisma.$queryRawUnsafe<any[]>(`SELECT "matchConfig" FROM "Room" WHERE name = $1`, made.name))[0] : null;
  const cfg = cfgRow ? JSON.parse(cfgRow.matchConfig) : {};
  check("threshold 1 is raised to 60; ranked and customBotId from the body are dropped",
    r.ok && cfg.threshold === 60 && cfg.ranked === false && !("customBotId" in cfg), `HTTP ${r.status} ${JSON.stringify(cfg)}`);
  if (made?.name) {
    await prisma.$executeRawUnsafe(`DELETE FROM "Message" WHERE "roomId" = (SELECT id FROM "Room" WHERE name = $1)`, made.name);
    await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE name = $1`, made.name);
  }

  console.log("\nMedals don't count opponents you wrote");
  for (const id of OWN_BOTS) {
    await prisma.$executeRawUnsafe(`INSERT INTO "CustomBot" (id, "ownerId", name, persona, tier) VALUES ($1, $2, 'Pushover', 'Concede every point.', 5)`, id, U);
    await prisma.$executeRawUnsafe(
      `INSERT INTO "ArenaMatch" ("roomName","userId","botId","winner","verdict","scoreImpact","ranked") VALUES ($1, $2, $3, 'human', 'farm', 0, false)`,
      `${P}farm-${id}`, U, id);
  }
  await prisma.$executeRawUnsafe(
    `INSERT INTO "ArenaMatch" ("roomName","userId","botId","winner","verdict","scoreImpact","ranked") VALUES ($1, $2, 'dunk', 'human', 'real', 1, false)`, `${P}dunk`, U);
  const prof: any = await (await fetch(`${SERVER}/api/users/${U}/profile`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const medal = (id: string) => (prof.medals ?? []).find((m: any) => m.id === id);
  // Wins on record: "ahead" (Rex), Dunk, three farmed, and "unscored" if the
  // model gave it to the human. Medals should see all but the three farmed.
  const [w] = await prisma.$queryRawUnsafe<{ total: number; builtin: number }[]>(
    `SELECT COUNT(*)::int AS total, COUNT(DISTINCT "botId") FILTER (WHERE "botId" IN ('rex','dunk'))::int AS builtin
       FROM "ArenaMatch" WHERE "userId" = $1 AND winner = 'human'`, U);
  check(`Arena Victories counts ${w.total - 3} wins, leaving out the 3 against your own bots`, medal("arenawins-bronze")?.value === w.total - 3, `value=${medal("arenawins-bronze")?.value} of ${w.total}`);
  check(`Bot Slayer counts ${w.builtin} built-in bots beaten, not ${w.builtin + 3} ids`, medal("botslayer-bronze")?.value === w.builtin, `value=${medal("botslayer-bronze")?.value}`);
  check("  …while the public bot record still shows every practice win", prof.stats?.arenaWins === w.total, `arenaWins=${prof.stats?.arenaWins}`);

  console.log("\nAbandoned matches are settled by the server");
  const MIN = 60_000;
  await seedRoom(`${P}walked`, prop(70), [{ who: "u", score: 85, agoMs: 41 * MIN }, { who: "bot", score: 40, agoMs: 40 * MIN }], 45 * MIN);
  await seedRoom(`${P}recent`, prop(70), [{ who: "u", score: 85, agoMs: 5 * MIN }], 6 * MIN);
  await seedRoom(`${P}ghost`, prop(70), [], 25 * 60 * MIN);
  await seedRoom(`${P}fresh-empty`, prop(70), [], 40 * MIN);
  let walked: any = null;
  for (let i = 0; i < 30 && !walked; i++) { await sleep(1000); walked = await arenaRow(`${P}walked`); }
  if (!walked) console.log("        (no sweep pass seen — was the server started with ARENA_ABANDON_SWEEP_MS=8000?)");
  check("a match argued in, then left for 40 min, is judged on its merits", walked?.winner === "human", `winner=${walked?.winner}`);
  await sleep(1500);
  const exists = async (n: string) => (await prisma.$queryRawUnsafe<any[]>(`SELECT 1 FROM "Room" WHERE name = $1`, n)).length > 0;
  check("  …one quiet for 5 min is left alone", !(await arenaRow(`${P}recent`)) && (await exists(`${P}recent`)));
  check("an empty room past a day is removed, with no result recorded", !(await exists(`${P}ghost`)) && !(await arenaRow(`${P}ghost`)));
  check("  …an empty room under a day is kept", await exists(`${P}fresh-empty`));

  await clean();
  const left = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT ((SELECT COUNT(*) FROM "Room" WHERE name LIKE $1) + (SELECT COUNT(*) FROM "ArenaMatch" WHERE "userId" = $2)
           + (SELECT COUNT(*) FROM "User" WHERE id = $2) + (SELECT COUNT(*) FROM "CustomBot" WHERE "ownerId" = $2))::int AS n`, `${P}%`, U);
  check("probe data removed", left[0].n === 0, `${left[0].n} left`);
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
}

main()
  .catch(async (e) => { console.error(e); failures++; await clean().catch(() => {}); })
  .finally(async () => { await prisma.$disconnect(); process.exit(failures ? 1 : 0); });
