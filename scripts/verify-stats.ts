// Does each stat count only its own mode?
//
//   - team matches move a team rating, not the Battle Grounds (1v1) rating
//   - tournament matches stay off the Battle Grounds W/L and rating curve, and
//     are labelled as tournaments in history and live cards
//   - Duelist counts Battle Grounds wins; Rapid wins have their own medal
//   - the Ranked Ladder medal isn't earned at signup
//   - "Debates joined" leaves out match rooms; "Bot matches" counts matches
//     played, not rooms visited
//   - a custom bot shows by name in analytics
//
// No AI calls. Needs the server running and Postgres/Redis up.
//
//   npm run stats:verify

import { PrismaClient } from "@prisma/client";
import { createClient } from "redis";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const P = "stats-probe-";
const U = `${P}u`, OPP = `${P}opp`, MATE = `${P}mate`, NEW = `${P}new`;
const USERS = [U, OPP, MATE, NEW];
const GROUP = `${P}group`, ARENA_OTHER = `arena-${P}other`, TEAM_NEW = `comp-t${P}new`, TEAM_OLD = `comp-t${P}old`, TRN_LIVE = `trn-${P}live`;
const ROOMS = [GROUP, ARENA_OTHER, TEAM_NEW, TEAM_OLD, TRN_LIVE];
const CUSTOM_BOT = `${P}bot`;

const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const tokens: Record<string, string> = {};
const get = async (u: string, path: string) => (await fetch(`${SERVER}${path}`, { headers: { Authorization: `Bearer ${tokens[u]}` } })).json();

async function clean() {
  await prisma.$executeRawUnsafe(`DELETE FROM "CompetitiveMatch" WHERE "challengerId" = ANY($1::text[]) OR "challengedId" = ANY($1::text[])`, USERS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "TeamMatch" WHERE "roomName" = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "ArenaMatch" WHERE "userId" = ANY($1::text[])`, USERS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "CustomBot" WHERE id = $1`, CUSTOM_BOT).catch(() => {});
  for (const t of ["MatchProposition", "MatchPropositionPoint", "JudgeShadow"]) {
    await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "roomName" = ANY($1::text[])`, ROOMS).catch(() => {});
  }
  await prisma.$executeRawUnsafe(`DELETE FROM "Message" WHERE "roomId" = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "RoomMember" WHERE "userId" = ANY($1::text[]) OR "roomId" = ANY($2::text[])`, USERS, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE id = ANY($1::text[]) OR id LIKE $2`, ROOMS, `comp-${P}%`).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1::text[])`, USERS).catch(() => {});
  const redis = createClient({ url: process.env.REDIS_URL });
  await redis.connect().then(async () => { await redis.del(`analytics:${U}`); await redis.quit(); }).catch(() => {});
}

// A finished 1v1. `kind` picks the ladder; tournaments store a frozen snapshot.
let n = 0;
async function match(kind: "battle" | "rapid" | "tournament", won: boolean, before: number, after: number, daysAgo: number) {
  const room = `comp-${P}${kind}${n++}`;
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate") VALUES ($1, $1, false)`, room);
  await prisma.$executeRawUnsafe(`INSERT INTO "RoomMember" (id, "userId", "roomId") VALUES ($1, $2, $3)`, `${room}-${U}`, U, room);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CompetitiveMatch" ("challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName",status,"winnerId",
       "challengerEloBefore","challengedEloBefore","challengerEloAfter","challengedEloAfter","isRapid","tournamentId","completedAt")
     VALUES (NULL,$1,$2,'affirmative','negative',$3,'complete',$4,$5,1200,$6,1200,$7,$8, NOW() - ($9::int * INTERVAL '1 day'))`,
    U, OPP, room, won ? U : OPP, before, after, kind === "rapid", kind === "tournament" ? "probe-tournament" : null, daysAgo);
}

async function main() {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET not set");
  for (const u of USERS) tokens[u] = await encode({ token: { id: u, username: u.replace(/-/g, "_"), isAdmin: false }, secret, maxAge: 900 });
  await clean();
  for (const u of USERS) {
    await prisma.$executeRawUnsafe(`INSERT INTO "User" (id, username, email, password, "emailVerified") VALUES ($1, $2, $3, 'x', NOW())`, u, u.replace(/-/g, "_"), `${u}@probe.local`);
  }
  await prisma.$executeRawUnsafe(`UPDATE "User" SET elo = 1232, "rapidElo" = 1240, "isPro" = TRUE WHERE id = $1`, U);

  // Two Battle Grounds wins, three Rapid wins, two bracket wins (a frozen 1200 snapshot).
  await match("battle", true, 1200, 1216, 9);
  await match("battle", true, 1216, 1232, 8);
  for (let i = 0; i < 3; i++) await match("rapid", true, 1200 + i * 13, 1213 + i * 13, 7 - i);
  await match("tournament", true, 1200, 1200, 3);
  await match("tournament", true, 1200, 1200, 2);
  // One group debate, and a visit to someone else's bot room.
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate") VALUES ($1, $1, false)`, GROUP);
  await prisma.$executeRawUnsafe(`INSERT INTO "RoomMember" (id, "userId", "roomId") VALUES ($1, $2, $3)`, `${GROUP}-${U}`, U, GROUP);
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate", "creatorId", "isBotRoom") VALUES ($1, $1, false, $2, true)`, ARENA_OTHER, OPP);
  await prisma.$executeRawUnsafe(`INSERT INTO "RoomMember" (id, "userId", "roomId") VALUES ($1, $2, $3)`, `${ARENA_OTHER}-${U}`, U, ARENA_OTHER);
  // Two bot matches played, one against another user's custom opponent.
  await prisma.$executeRawUnsafe(`INSERT INTO "CustomBot" (id, "ownerId", name, persona, tier) VALUES ($1, $2, 'Professor Probe', 'Argues carefully.', 3)`, CUSTOM_BOT, OPP);
  await prisma.$executeRawUnsafe(`INSERT INTO "ArenaMatch" ("roomName","userId","botId","winner","verdict","scoreImpact","ranked") VALUES ($1,$2,'rex','human','v',0,false)`, `arena-${P}a1`, U);
  await prisma.$executeRawUnsafe(`INSERT INTO "ArenaMatch" ("roomName","userId","botId","winner","verdict","scoreImpact","ranked") VALUES ($1,$2,$3,'bot','v',0,false)`, `arena-${P}a2`, U, CUSTOM_BOT);

  console.log("\nProfile stats and medals");
  const prof: any = await get(U, `/api/users/${U}/profile`);
  const medal = (id: string, p = prof) => (p.medals ?? []).find((m: any) => m.id === id);
  check("Duelist counts the 2 Battle Grounds wins, not Rapid or bracket wins (7)", medal("duelist-bronze")?.value === 2, `value=${medal("duelist-bronze")?.value}`);
  check("Rapid wins (3) earn their own medal", medal("rapid-bronze")?.value === 3 && medal("rapid-bronze")?.earned === true, `value=${medal("rapid-bronze")?.value}`);
  check("Debates joined counts the group debate, not the 7 match rooms", prof.stats?.debateCount === 1, `debateCount=${prof.stats?.debateCount}`);
  check("Bot matches counts the 2 played, not the bot room visited", prof.stats?.arenaMatchCount === 2, `arenaMatchCount=${prof.stats?.arenaMatchCount}`);
  check("the Ranked Ladder counts for someone who has played it", medal("elo-bronze")?.earned === true, `value=${medal("elo-bronze")?.value}`);
  const fresh: any = await get(NEW, `/api/users/${NEW}/profile`);
  check("  …but Contender isn't awarded at signup", medal("elo-bronze", fresh)?.earned === false, `value=${medal("elo-bronze", fresh)?.value}`);
  check("the profile carries a team rating", prof.teamElo === 1200, `teamElo=${prof.teamElo}`);

  console.log("\nMatch history and live cards");
  const hist: any[] = await get(U, `/api/users/${U}/matches`);
  const trn = hist.filter((m) => m.isTournament);
  check("bracket matches are flagged as tournaments in history", trn.length === 2 && trn.every((m) => !m.isRapid), `${trn.length} flagged`);
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate") VALUES ($1, $1, false)`, TRN_LIVE);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CompetitiveMatch" ("challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName",status,"challengerEloBefore","challengedEloBefore","tournamentId")
     VALUES (NULL,$1,$2,'affirmative','negative',$3,'active',1200,1200,'probe-tournament')`, U, OPP, TRN_LIVE);
  const live: any[] = await get(U, `/api/live-matches`);
  const card = live.find((m) => m.roomName === TRN_LIVE);
  check("a live bracket match is labelled a tournament, with no rating shown", !!card && card.isTournament === true && card.sideA[0].elo === null, JSON.stringify(card && { isTournament: card.isTournament, elo: card.sideA[0]?.elo }));

  console.log("\nTeam play has its own ladder");
  for (const [room, ladder] of [[TEAM_NEW, "team"], [TEAM_OLD, null]] as const) {
    await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate", "matchConfig") VALUES ($1, $1, false, $2)`,
      room, JSON.stringify({ isCompetitive: true, isTeam: true, teamA: [U, MATE], teamB: [OPP, NEW], topic: "Probe" }));
    const eloSnap = ladder === "team" ? 1200 : 1232;
    await prisma.$executeRawUnsafe(
      `INSERT INTO "TeamMatch" ("challengeId","roomName","topic","teamSize","sideAStance","teamA","teamB",status,"eloBefore",ladder)
       VALUES ('probe',$1,'Probe',2,'affirmative',$2,$3,'active',$4,$5)`,
      room, JSON.stringify([U, MATE]), JSON.stringify([OPP, NEW]),
      JSON.stringify({ [U]: eloSnap, [MATE]: 1200, [OPP]: 1200, [NEW]: 1200 }), ladder);
  }
  const before = (await prisma.$queryRawUnsafe<any[]>(`SELECT elo, "teamElo" FROM "User" WHERE id = $1`, U))[0];
  // The other team concedes: decided without the judge.
  let r = await fetch(`${SERVER}/api/team/complete`, { method: "POST", headers: { Authorization: `Bearer ${tokens[OPP]}`, "Content-Type": "application/json" }, body: JSON.stringify({ roomName: TEAM_NEW, forfeitUserId: OPP }) });
  const mid = (await prisma.$queryRawUnsafe<any[]>(`SELECT elo, "teamElo" FROM "User" WHERE id = $1`, U))[0];
  check("a team win moves the team rating, not the Battle Grounds rating", r.ok && mid.teamElo > before.teamElo && mid.elo === before.elo, `elo ${before.elo}→${mid.elo}, team ${before.teamElo}→${mid.teamElo}`);
  r = await fetch(`${SERVER}/api/team/complete`, { method: "POST", headers: { Authorization: `Bearer ${tokens[OPP]}`, "Content-Type": "application/json" }, body: JSON.stringify({ roomName: TEAM_OLD, forfeitUserId: OPP }) });
  const after = (await prisma.$queryRawUnsafe<any[]>(`SELECT elo, "teamElo" FROM "User" WHERE id = $1`, U))[0];
  check("  …while a match started before the change settles where it began (Battle Grounds)", r.ok && after.elo > mid.elo && after.teamElo === mid.teamElo, `elo ${mid.elo}→${after.elo}`);

  console.log("\nAnalytics");
  const a: any = await get(U, `/api/analytics/me?refresh=1`);
  const fmt = (k: string) => (a.formats ?? []).find((f: any) => f.format === k);
  check("Battle Grounds W/L leaves out the bracket matches", fmt("battle")?.played === 2 && fmt("tournament")?.played === 2, `battle=${fmt("battle")?.played}, tournament=${fmt("tournament")?.played}`);
  const battlePts = a.ratings?.battle?.points ?? [];
  check("the Battle Grounds curve has no frozen bracket points, and includes the pre-change team match",
    battlePts.length === 3 && battlePts.every((p: any) => p.elo !== 1200), `${battlePts.length} points: ${battlePts.map((p: any) => p.elo).join(",")}`);
  check("the team curve has the team match", (a.ratings?.team?.points ?? []).length === 1 && a.ratings.team.current === after.teamElo, `${(a.ratings?.team?.points ?? []).length} points, current=${a.ratings?.team?.current}`);
  const bot = (a.bots ?? []).find((b: any) => b.botId === CUSTOM_BOT);
  check("a custom opponent shows by name, not its id", bot?.name === "Professor Probe", `name=${bot?.name}`);

  await clean();
  const left = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT ((SELECT COUNT(*) FROM "User" WHERE id = ANY($1::text[])) + (SELECT COUNT(*) FROM "CompetitiveMatch" WHERE "challengerId" = ANY($1::text[]))
           + (SELECT COUNT(*) FROM "Room" WHERE id = ANY($2::text[]) OR id LIKE $3))::int AS n`, USERS, ROOMS, `comp-${P}%`);
  check("probe data removed", left[0].n === 0, `${left[0].n} left`);
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
}

main()
  .catch(async (e) => { console.error(e); failures++; await clean().catch(() => {}); })
  .finally(async () => { await prisma.$disconnect(); process.exit(failures ? 1 : 0); });
