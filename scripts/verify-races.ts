// Do simultaneous joins, leaves and accepts settle cleanly, and can progress
// only be earned once?
//
//   - a bracket's last seat goes to exactly one of several simultaneous joiners
//   - leaving after the host's draw empties that seat, and the start seats only
//     current entrants
//   - bracket passwords have an attempt limit
//   - a 1v1 challenge can't be team-accepted, a team challenge can't be
//     1v1-accepted, and an expired challenge can't be taken by id
//   - two people accepting one challenge make one match
//   - only real lessons and puzzles count, and only a first completion bumps
//     the streak
//
// No AI calls. Needs the server running and Postgres up.
//
//   npm run races:verify

import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { SERIES } from "../client/app/learn/content";
import { PUZZLES } from "../client/app/learn/puzzles/content";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const P = "race-probe-";
const HOST = `${P}host`, A = `${P}a`, B = `${P}b`, X = `${P}x`;
const LATE = Array.from({ length: 4 }, (_, i) => `${P}late${i}`);
const ACC = [`${P}acc0`, `${P}acc1`];
const USERS = [HOST, A, B, X, ...LATE, ...ACC];
const T = `${P}tournament`;
const C_1V1 = `${P}c1v1`, C_TEAM = `${P}cteam`, C_OLD = `${P}cold`, C_RACE = `${P}crace`;
const CHALLENGES = [C_1V1, C_TEAM, C_OLD, C_RACE];

const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const tokens: Record<string, string> = {};
const post = (u: string, path: string, body: unknown = {}) => fetch(`${SERVER}${path}`, {
  method: "POST", headers: { Authorization: `Bearer ${tokens[u]}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const entrants = async () => (await prisma.$queryRawUnsafe<{ userId: string }[]>(
  `SELECT "userId" FROM "TournamentEntrant" WHERE "tournamentId" = $1`, T)).map((r) => r.userId);

async function clean() {
  const rooms = await prisma.$queryRawUnsafe<{ roomName: string }[]>(
    `SELECT "roomName" FROM "CompetitiveMatch" WHERE "challengerId" = ANY($1::text[]) OR "challengedId" = ANY($1::text[]) OR "tournamentId" = $2`, USERS, T).catch(() => []);
  const names = rooms.map((r) => r.roomName);
  for (const t of ["MatchProposition", "MatchPropositionPoint", "JudgeShadow"]) {
    await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "roomName" = ANY($1::text[])`, names).catch(() => {});
  }
  await prisma.$executeRawUnsafe(`DELETE FROM "CompetitiveMatch" WHERE "roomName" = ANY($1::text[])`, names).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "RoomMember" WHERE "roomId" = ANY($1::text[]) OR "userId" = ANY($2::text[])`, names, USERS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE name = ANY($1::text[])`, names).catch(() => {});
  for (const t of ["TournamentEntrant", "TournamentMatch"]) {
    await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "tournamentId" = $1`, T).catch(() => {});
  }
  await prisma.$executeRawUnsafe(`DELETE FROM "Tournament" WHERE id = $1`, T).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "ChallengeMember" WHERE "challengeId" = ANY($1::text[])`, CHALLENGES).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Challenge" WHERE id = ANY($1::text[])`, CHALLENGES).catch(() => {});
  for (const t of ["ArenaMatch", "UserLessonProgress", "UserPuzzleProgress", "Notification"]) {
    await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "userId" = ANY($1::text[])`, USERS).catch(() => {});
  }
  await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1::text[])`, USERS).catch(() => {});
}

async function main() {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET not set");
  for (const u of USERS) tokens[u] = await encode({ token: { id: u, username: u.replace(/-/g, "_"), isAdmin: false }, secret, maxAge: 900 });
  await clean();
  for (const u of USERS) {
    await prisma.$executeRawUnsafe(`INSERT INTO "User" (id, username, email, password, "emailVerified") VALUES ($1, $2, $3, 'x', NOW())`, u, u.replace(/-/g, "_"), `${u}@probe.local`);
  }

  // A private 4-player bracket (the password is the invitation, so no
  // Battle Grounds eligibility is needed to join). The host and two others in.
  const hash = await bcrypt.hash("let-me-in", 4);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Tournament" (id, "hostId", name, claim, size, "winCondition", status, "isPrivate", password)
     VALUES ($1, $2, 'Race probe cup', 'Probe claim', 4, '{"type":"exchanges","limit":3}', 'open', TRUE, $3)`, T, HOST, hash);
  for (const [round, slot] of [[1, 0], [1, 1], [2, 0]]) {
    await prisma.$executeRawUnsafe(`INSERT INTO "TournamentMatch" ("tournamentId", round, slot) VALUES ($1, $2, $3)`, T, round, slot);
  }
  for (const u of [HOST, A, B]) await prisma.$executeRawUnsafe(`INSERT INTO "TournamentEntrant" ("tournamentId","userId") VALUES ($1,$2)`, T, u);

  console.log("\nTournament seats");
  const joins = await Promise.all(LATE.map((u) => post(u, `/api/tournaments/${T}/join`, { password: "let-me-in" }).then((r) => r.status)));
  check("four simultaneous joins for the last seat: one gets it", joins.filter((s) => s === 200).length === 1 && (await entrants()).length === 4, `statuses ${joins.join(",")}, ${(await entrants()).length} entrants`);
  const lateIn = LATE[joins.indexOf(200)];

  // The host draws the four who are entered.
  let r = await post(HOST, `/api/tournaments/${T}/bracket`, { pairings: [{ a: HOST, b: A }, { a: B, b: lateIn }] });
  check("setup: the host draws the bracket", r.ok, `HTTP ${r.status}`);
  r = await post(lateIn, `/api/tournaments/${T}/leave`);
  const seats = await prisma.$queryRawUnsafe<any[]>(`SELECT "playerA","playerB" FROM "TournamentMatch" WHERE "tournamentId" = $1 AND round = 1`, T);
  const stillSeated = seats.some((s) => s.playerA === lateIn || s.playerB === lateIn);
  check("leaving after the draw empties that seat", r.ok && !stillSeated, `HTTP ${r.status}, still seated=${stillSeated}`);
  r = await post(HOST, `/api/tournaments/${T}/start`);
  const t1 = (await prisma.$queryRawUnsafe<any[]>(`SELECT status FROM "Tournament" WHERE id = $1`, T))[0];
  check("a start one short is refused and the bracket stays open", r.status === 409 && t1.status === "open", `HTTP ${r.status}, status=${t1.status}`);

  for (let i = 0; i < 6; i++) await post(X, `/api/tournaments/${T}/join`, { password: "wrong" });
  r = await post(X, `/api/tournaments/${T}/join`, { password: "let-me-in" });
  check("bracket passwords have an attempt limit", r.status === 429, `HTTP ${r.status} after 6 wrong guesses`);

  const other = LATE.find((u) => u !== lateIn)!;
  r = await post(other, `/api/tournaments/${T}/join`, { password: "let-me-in" });
  check("setup: someone else takes the freed seat", r.ok, `HTTP ${r.status}`);
  r = await post(HOST, `/api/tournaments/${T}/start`);
  const players = await prisma.$queryRawUnsafe<any[]>(`SELECT "playerA","playerB" FROM "TournamentMatch" WHERE "tournamentId" = $1 AND round = 1`, T);
  const seated = players.flatMap((p) => [p.playerA, p.playerB]).sort();
  const expected = (await entrants()).sort();
  check("the start seats exactly the current entrants (not the one who left)",
    r.ok && JSON.stringify(seated) === JSON.stringify(expected) && !seated.includes(lateIn), `HTTP ${r.status}, seated ${seated.length}, left-player seated=${seated.includes(lateIn)}`);

  console.log("\nChallenges");
  // Eligible to accept: three rated claims and a ranked Training Grounds win.
  for (const u of ACC) {
    await prisma.$executeRawUnsafe(`UPDATE "User" SET "claimsRated" = 3 WHERE id = $1`, u);
    await prisma.$executeRawUnsafe(`INSERT INTO "ArenaMatch" ("roomName","userId","botId","winner","verdict","scoreImpact","ranked") VALUES ($1,$2,'rex','human','v',1,TRUE)`, `arena-${u}`, u);
  }
  const challenge = (id: string, hoursAgo = 0) => prisma.$executeRawUnsafe(
    `INSERT INTO "Challenge" (id, "userId", claim, stance, "winCondition", status, "createdAt")
     VALUES ($1, $2, 'Probe claim', 'affirmative', '{"type":"exchanges","limit":3}', 'open', NOW() - ($3::int * INTERVAL '1 hour'))`, id, HOST, hoursAgo);
  await challenge(C_1V1); await challenge(C_TEAM); await challenge(C_OLD, 30); await challenge(C_RACE);
  await prisma.$executeRawUnsafe(`UPDATE "Challenge" SET "teamSize" = 1 WHERE id = $1`, C_TEAM).catch(() => {});
  await prisma.$executeRawUnsafe(`INSERT INTO "ChallengeMember" ("challengeId","userId",side,role,status) VALUES ($1,$2,'A','captain','accepted')`, C_TEAM, HOST);
  const status = async (id: string) => (await prisma.$queryRawUnsafe<any[]>(`SELECT status FROM "Challenge" WHERE id = $1`, id))[0]?.status;

  r = await post(ACC[0], `/api/team/challenges/${C_1V1}/accept`);
  check("a 1v1 challenge can't be team-accepted", r.status === 404 && (await status(C_1V1)) === "open", `HTTP ${r.status}, status=${await status(C_1V1)}`);
  r = await post(ACC[0], `/api/challenges/${C_TEAM}/accept`);
  check("a team challenge can't be 1v1-accepted", r.status === 404 && (await status(C_TEAM)) === "open", `HTTP ${r.status}, status=${await status(C_TEAM)}`);
  r = await post(ACC[0], `/api/challenges/${C_OLD}/accept`);
  check("an expired challenge can't be taken by id", r.status === 404 && (await status(C_OLD)) === "open", `HTTP ${r.status}`);
  const both = await Promise.all(ACC.map((u) => post(u, `/api/challenges/${C_RACE}/accept`).then((x) => x.status)));
  const made = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "CompetitiveMatch" WHERE "challengerId" = $1 AND "tournamentId" IS NULL`, HOST))[0].n;
  check("two simultaneous accepts make one match", both.filter((s) => s === 200).length === 1 && made === 1, `statuses ${both.join(",")}, ${made} matches`);

  console.log("\nLessons and puzzles");
  const [s0] = SERIES;
  const [l0, l1] = s0.lessons;
  r = await post(A, `/api/lessons/complete`, { seriesSlug: s0.slug, lessonSlug: "not-a-lesson" });
  check("a made-up lesson is refused", r.status === 404, `HTTP ${r.status}`);
  r = await post(A, `/api/puzzles/complete`, { puzzleId: "p-made-up" });
  check("a made-up puzzle is refused", r.status === 404, `HTTP ${r.status}`);
  // Yesterday's streak of 5, with lesson 0 already done.
  await prisma.$executeRawUnsafe(`UPDATE "User" SET "dailyStreak" = 5, "lastActiveDay" = CURRENT_DATE - 1 WHERE id = $1`, A);
  await prisma.$executeRawUnsafe(`INSERT INTO "UserLessonProgress" ("userId","seriesSlug","lessonSlug") VALUES ($1,$2,$3)`, A, s0.slug, l0.slug);
  await prisma.$executeRawUnsafe(`INSERT INTO "UserPuzzleProgress" ("userId","puzzleId") VALUES ($1,$2)`, A, PUZZLES[0].id);
  await post(A, `/api/lessons/complete`, { seriesSlug: s0.slug, lessonSlug: l0.slug });
  await post(A, `/api/puzzles/complete`, { puzzleId: PUZZLES[0].id });
  await new Promise((res) => setTimeout(res, 300));
  let streak = (await prisma.$queryRawUnsafe<any[]>(`SELECT "dailyStreak" FROM "User" WHERE id = $1`, A))[0].dailyStreak;
  check("re-sending a finished lesson or puzzle doesn't extend the streak", Number(streak) === 5, `streak=${streak}`);
  r = await post(A, `/api/lessons/complete`, { seriesSlug: s0.slug, lessonSlug: l1.slug });
  await new Promise((res) => setTimeout(res, 300));
  streak = (await prisma.$queryRawUnsafe<any[]>(`SELECT "dailyStreak" FROM "User" WHERE id = $1`, A))[0].dailyStreak;
  check("  …while finishing a new one does", r.ok && Number(streak) === 6, `streak=${streak}`);

  await clean();
  const left = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT ((SELECT COUNT(*) FROM "User" WHERE id = ANY($1::text[])) + (SELECT COUNT(*) FROM "Tournament" WHERE id = $2)
           + (SELECT COUNT(*) FROM "Challenge" WHERE id = ANY($3::text[])) + (SELECT COUNT(*) FROM "TournamentMatch" WHERE "tournamentId" = $2))::int AS n`,
    USERS, T, CHALLENGES);
  check("probe data removed", left[0].n === 0, `${left[0].n} left`);
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
}

main()
  .catch(async (e) => { console.error(e); failures++; await clean().catch(() => {}); })
  .finally(async () => { await prisma.$disconnect(); process.exit(failures ? 1 : 0); });
