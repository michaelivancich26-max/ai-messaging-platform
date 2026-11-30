// When the judge model fails, does a ranked match still end honestly?
//
// Battle Grounds and team matches used to settle a failed judge call on a
// default — the challenger, or Team A — ratings and all. Now the scored claims
// decide when both sides have some, and otherwise nothing is settled: the
// match reopens and the players are told to try again.
//
// Run against a server whose judge calls are guaranteed to fail:
//
//   ANTHROPIC_API_KEY=sk-ant-invalid PORT=3011 node … server.ts
//   SERVER_URL=http://localhost:3011 npm run judge:outage:verify

import { PrismaClient } from "@prisma/client";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const P = "judge-probe-";
const A = `${P}a`, B = `${P}b`, C = `${P}c`, D = `${P}d`;
const USERS = [A, B, C, D];
const BG_SCORED = "comp-jprobe-scored", BG_BLANK = "comp-jprobe-blank";
const TEAM_SCORED = "comp-tjprobe-scored", TEAM_BLANK = "comp-tjprobe-blank";
const ROOMS = [BG_SCORED, BG_BLANK, TEAM_SCORED, TEAM_BLANK];
const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const tokens: Record<string, string> = {};

async function clean() {
  await prisma.$executeRawUnsafe(`DELETE FROM "Message" WHERE "roomId" = ANY($1::text[])`, ROOMS).catch(() => {});
  for (const t of ["CompetitiveMatch", "TeamMatch", "JudgeShadow", "MatchProposition", "MatchPropositionPoint"]) {
    await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "roomName" = ANY($1::text[])`, ROOMS).catch(() => {});
  }
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE id = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1::text[])`, USERS).catch(() => {});
}

async function say(room: string, who: string, score?: number) {
  const id = `${room}-${who}-${Math.random().toString(36).slice(2, 8)}`;
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Message" (id, content, "senderType", "roomId", "userId") VALUES ($1, 'A point on the topic.', 'HUMAN', $2, $3)`, id, room, who);
  if (score != null) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Claim" (id, "messageId", "roomId", "claimantId", text, status, score, "updatedAt")
       VALUES ($1, $2, $3, $4, 'probe', 'SUPPORTED', $5, NOW())`, `${id}-c`, id, room, who, score);
  }
}
async function bg(room: string) {
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate", "matchConfig") VALUES ($1, $1, false, $2)`,
    room, JSON.stringify({ isCompetitive: true, challengerId: A, challengedId: B, topic: "Probe topic", type: "exchanges", limit: 3 }));
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CompetitiveMatch" ("challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName","status","challengerEloBefore","challengedEloBefore","isRapid")
     VALUES (NULL, $1, $2, 'affirmative', 'negative', $3, 'active', 1200, 1200, FALSE)`, A, B, room);
}
async function team(room: string) {
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate", "matchConfig") VALUES ($1, $1, false, $2)`,
    room, JSON.stringify({ isCompetitive: true, isTeam: true, teamA: [A, B], teamB: [C, D], topic: "Probe topic" }));
  await prisma.$executeRawUnsafe(
    `INSERT INTO "TeamMatch" ("challengeId","roomName","topic","teamSize","sideAStance","teamA","teamB","status","eloBefore")
     VALUES ('probe', $1, 'Probe topic', 2, 'affirmative', $2, $3, 'active', $4)`,
    room, JSON.stringify([A, B]), JSON.stringify([C, D]), JSON.stringify({ [A]: 1200, [B]: 1200, [C]: 1200, [D]: 1200 }));
}
const post = (u: string, path: string, body: unknown) => fetch(`${SERVER}${path}`, {
  method: "POST", headers: { Authorization: `Bearer ${tokens[u]}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const elos = async () => Object.fromEntries((await prisma.$queryRawUnsafe<{ id: string; elo: number }[]>(
  `SELECT id, elo FROM "User" WHERE id = ANY($1::text[])`, USERS)).map((r) => [r.id, Number(r.elo)]));

async function main() {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET not set");
  for (const u of USERS) tokens[u] = await encode({ token: { id: u, username: u.replace(/-/g, "_"), isAdmin: false }, secret, maxAge: 900 });
  await clean();
  for (const u of USERS) {
    await prisma.$executeRawUnsafe(`INSERT INTO "User" (id, username, email, password, "emailVerified") VALUES ($1, $2, $3, 'x', NOW())`, u, u.replace(/-/g, "_"), `${u}@probe.local`);
  }

  console.log("\nBattle Grounds");
  await bg(BG_BLANK);
  await say(BG_BLANK, A); await say(BG_BLANK, B);
  let r = await post(A, "/api/competitive/complete", { roomName: BG_BLANK });
  let m = (await prisma.$queryRawUnsafe<any[]>(`SELECT status, "winnerId" FROM "CompetitiveMatch" WHERE "roomName"=$1`, BG_BLANK))[0];
  let e = await elos();
  check("judge down, nothing scored → 503, match reopened, no winner", r.status === 503 && m.status === "active" && !m.winnerId, `HTTP ${r.status}, status=${m.status}, winner=${m.winnerId}`);
  check("  …and no rating moved (the challenger used to take it)", e[A] === 1200 && e[B] === 1200, `A=${e[A]} B=${e[B]}`);

  await bg(BG_SCORED);
  await say(BG_SCORED, A, 55); await say(BG_SCORED, B, 82);
  r = await post(A, "/api/competitive/complete", { roomName: BG_SCORED });
  const body: any = await r.json().catch(() => ({}));
  e = await elos();
  check("judge down, both sides scored → the scored claims decide (the challenged, 82 vs 55)", r.ok && body.winnerId === B && /scored claims/.test(body.verdict ?? ""), `HTTP ${r.status}, winner=${body.winnerId}, "${body.verdict}"`);
  check("  …and the ratings follow that result", e[B] > 1200 && e[A] < 1200, `A=${e[A]} B=${e[B]}`);

  console.log("\nTeam matches");
  await prisma.$executeRawUnsafe(`UPDATE "User" SET elo = 1200 WHERE id = ANY($1::text[])`, USERS);
  await team(TEAM_BLANK);
  for (const u of USERS) await say(TEAM_BLANK, u);
  r = await post(A, "/api/team/complete", { roomName: TEAM_BLANK });
  let t = (await prisma.$queryRawUnsafe<any[]>(`SELECT status, "winningSide" FROM "TeamMatch" WHERE "roomName"=$1`, TEAM_BLANK))[0];
  e = await elos();
  check("judge down, nothing scored → 503, match reopened, no winner", r.status === 503 && t.status === "active" && !t.winningSide, `HTTP ${r.status}, status=${t.status}, side=${t.winningSide}`);
  check("  …and no rating moved (Team A used to take it)", USERS.every((u) => e[u] === 1200), JSON.stringify(e));

  await team(TEAM_SCORED);
  await say(TEAM_SCORED, A, 50); await say(TEAM_SCORED, B, 60); await say(TEAM_SCORED, C, 85); await say(TEAM_SCORED, D, 75);
  r = await post(C, "/api/team/complete", { roomName: TEAM_SCORED });
  const tb: any = await r.json().catch(() => ({}));
  t = (await prisma.$queryRawUnsafe<any[]>(`SELECT status, "winningSide" FROM "TeamMatch" WHERE "roomName"=$1`, TEAM_SCORED))[0];
  check("judge down, both teams scored → the scored claims decide (Team B, 80 vs 55)", r.ok && tb.winningSide === "B" && t.status === "complete", `HTTP ${r.status}, side=${tb.winningSide}, "${tb.verdict}"`);

  await clean();
  const left = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT ((SELECT COUNT(*) FROM "User" WHERE id = ANY($1::text[])) + (SELECT COUNT(*) FROM "Room" WHERE id = ANY($2::text[])))::int AS n`, USERS, ROOMS);
  check("probe data removed", left[0].n === 0, `${left[0].n} left`);
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
}

main()
  .catch(async (err) => { console.error(err); failures++; await clean().catch(() => {}); })
  .finally(async () => { await prisma.$disconnect(); process.exit(failures ? 1 : 0); });
