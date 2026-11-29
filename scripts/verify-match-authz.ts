// Can a signed-in user settle, edit, or read what isn't theirs?
//
// Commit 67eae10 proved WHO the caller is. verify-impersonation proves the
// body can't relabel them. Neither stops an authenticated caller from acting on
// someone ELSE's match or profile — the /api gate only asks "are you somebody",
// never "are you somebody in THIS match". This asserts the authorization half:
//
//   1. A non-participant cannot complete a 1v1 competitive match.
//   2. A participant cannot forcedWinner themselves (forfeit is to the opponent).
//   3. A non-participant cannot complete a team match.
//   4. A stranger cannot PATCH another user's profile.
//   5. A stranger's GET of another profile omits email / emailVerified,
//      while the owner's own GET still includes them.
//
// Needs the server running (npm run dev, port 3001) and Postgres up.
//
//   npm run auth:matchauthz

import { PrismaClient } from "@prisma/client";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";

// Distinct probe ids so a stray row is obvious and never collides with a real
// user. Everything these touch is torn down in clean().
const ALICE = "authz-probe-alice";     // challenger / team A / profile owner
const BOB = "authz-probe-bob";         // challenged / team B
const MALLORY = "authz-probe-mallory"; // the outsider who should be refused

const ROOM_1V1 = "authz-probe-room-1v1";
const ROOM_TEAM = "authz-probe-room-team";

const prisma = new PrismaClient();

async function clean() {
  await prisma.$executeRawUnsafe(`DELETE FROM "CompetitiveMatch" WHERE "roomName" = $1`, ROOM_1V1);
  await prisma.$executeRawUnsafe(`DELETE FROM "TeamMatch" WHERE "roomName" = $1`, ROOM_TEAM);
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE name = ANY($1::text[])`, [ROOM_1V1, ROOM_TEAM]);
  await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1::text[])`, [ALICE, BOB, MALLORY]);
}

async function seed() {
  // Three real users. email is UNIQUE and NOT NULL, so give each its own.
  for (const [id, name] of [[ALICE, "authzAlice"], [BOB, "authzBob"], [MALLORY, "authzMallory"]] as const) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "User" (id, username, email, password, "emailVerified")
       VALUES ($1, $2, $3, 'x', NOW())`,
      id, name, `${id}@probe.local`,
    );
  }

  // A real Room so the ALLOWED control (Alice forfeits to Bob) can run all the
  // way through completeCompetitiveMatch, which reads Room.id for the
  // transcript. The refusal cases never reach this far — they 403 first — but
  // the happy path needs the room to prove the win actually lands.
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Room" (id, name) VALUES ($1, $1) ON CONFLICT (name) DO NOTHING`, ROOM_1V1);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Room" (id, name) VALUES ($1, $1) ON CONFLICT (name) DO NOTHING`, ROOM_TEAM);

  // A live 1v1 between Alice (challenger) and Bob (challenged).
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CompetitiveMatch"
       ("challengeId","challengerId","challengedId","challengerStance","challengedStance",
        "roomName","status","challengerEloBefore","challengedEloBefore")
     VALUES ('authz-ch-1', $1, $2, 'for', 'against', $3, 'active', 1200, 1200)`,
    ALICE, BOB, ROOM_1V1,
  );

  // A live team match: side A = Alice, side B = Bob. Mallory is on neither.
  await prisma.$executeRawUnsafe(
    `INSERT INTO "TeamMatch"
       ("challengeId","roomName","topic","teamSize","sideAStance","teamA","teamB","status","eloBefore")
     VALUES ('authz-ch-2', $1, 'Probe topic', 1, 'for', $2, $3, 'active', $4)`,
    ROOM_TEAM, JSON.stringify([ALICE]), JSON.stringify([BOB]), JSON.stringify({ [ALICE]: 1200, [BOB]: 1200 }),
  );
}

async function tokenFor(id: string, username: string, secret: string): Promise<string> {
  return encode({ token: { id, username, isAdmin: false }, secret, maxAge: 300 });
}

async function main() {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) { console.error("FAIL: NEXTAUTH_SECRET not set"); process.exit(1); }

  await clean();
  await seed();

  let failures = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
    if (!ok) failures++;
  };

  const hdr = (t: string) => ({ Authorization: `Bearer ${t}`, "Content-Type": "application/json" });
  const aliceT = await tokenFor(ALICE, "authzAlice", secret);
  const malloryT = await tokenFor(MALLORY, "authzMallory", secret);

  const stillActive = async (roomName: string, table: "CompetitiveMatch" | "TeamMatch") => {
    const rows = await prisma.$queryRawUnsafe<{ status: string }[]>(
      `SELECT status FROM "${table}" WHERE "roomName" = $1 LIMIT 1`, roomName);
    return rows[0]?.status === "active";
  };

  // ── 1. Outsider cannot settle a 1v1 ──────────────────────────────────────
  const a1 = await fetch(`${SERVER}/api/competitive/complete`, {
    method: "POST", headers: hdr(malloryT),
    body: JSON.stringify({ roomName: ROOM_1V1, forcedWinner: MALLORY }),
  });
  check("outsider settling a 1v1 is refused", a1.status === 403, `HTTP ${a1.status}`);
  check("  …and the 1v1 is still active", await stillActive(ROOM_1V1, "CompetitiveMatch"));

  // ── 2. Participant cannot award the win to THEMSELVES ─────────────────────
  const a2 = await fetch(`${SERVER}/api/competitive/complete`, {
    method: "POST", headers: hdr(aliceT),
    body: JSON.stringify({ roomName: ROOM_1V1, forcedWinner: ALICE }),
  });
  check("participant naming self as forcedWinner is refused", a2.status === 403, `HTTP ${a2.status}`);
  check("  …and the 1v1 is still active", await stillActive(ROOM_1V1, "CompetitiveMatch"));

  // ── 3. Outsider cannot settle a team match ────────────────────────────────
  const a3 = await fetch(`${SERVER}/api/team/complete`, {
    method: "POST", headers: hdr(malloryT),
    body: JSON.stringify({ roomName: ROOM_TEAM, forfeitUserId: ALICE }),
  });
  check("outsider settling a team match is refused", a3.status === 403, `HTTP ${a3.status}`);
  check("  …and the team match is still active", await stillActive(ROOM_TEAM, "TeamMatch"));

  // ── 4. Stranger cannot edit another user's profile ────────────────────────
  const a4 = await fetch(`${SERVER}/api/users/${ALICE}/profile`, {
    method: "PATCH", headers: hdr(malloryT),
    body: JSON.stringify({ bio: "owned by mallory" }),
  });
  check("stranger PATCHing another profile is refused", a4.status === 403, `HTTP ${a4.status}`);
  const bioRows = await prisma.$queryRawUnsafe<{ bio: string | null }[]>(
    `SELECT bio FROM "User" WHERE id = $1`, ALICE);
  check("  …and Alice's bio is untouched", (bioRows[0]?.bio ?? null) === null, `bio=${bioRows[0]?.bio}`);

  // ── 5. GET narrows account fields for strangers, keeps them for the owner ──
  const stranger = await (await fetch(`${SERVER}/api/users/${ALICE}/profile`, { headers: hdr(malloryT) })).json();
  check("stranger's profile view omits email", stranger.email === undefined, `email=${stranger.email}`);
  check("stranger's profile view omits emailVerified", stranger.emailVerified === undefined);
  check("  …but still returns public fields", stranger.username === "authzAlice", `username=${stranger.username}`);

  const owner = await (await fetch(`${SERVER}/api/users/${ALICE}/profile`, { headers: hdr(aliceT) })).json();
  check("owner's own profile view includes email", owner.email === `${ALICE}@probe.local`, `email=${owner.email}`);

  // A control: the legitimate forfeit (Alice hands the round to Bob) is allowed.
  // Proves the check gates on identity, not on the presence of forcedWinner.
  const ok = await fetch(`${SERVER}/api/competitive/complete`, {
    method: "POST", headers: hdr(aliceT),
    body: JSON.stringify({ roomName: ROOM_1V1, forcedWinner: BOB }),
  });
  check("participant forfeiting to opponent is allowed", ok.status === 200, `HTTP ${ok.status}`);
  const won = await prisma.$queryRawUnsafe<{ winnerId: string | null; status: string }[]>(
    `SELECT "winnerId", status FROM "CompetitiveMatch" WHERE "roomName" = $1`, ROOM_1V1);
  check("  …and the win landed on the opponent", won[0]?.winnerId === BOB && won[0]?.status === "complete",
    `winner=${won[0]?.winnerId}, status=${won[0]?.status}`);

  await clean();
  const leftUsers = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT COUNT(*)::int AS n FROM "User" WHERE id = ANY($1::text[])`, [ALICE, BOB, MALLORY]);
  check("probe data removed", leftUsers[0].n === 0, `${leftUsers[0].n} users left`);
  await prisma.$disconnect();

  console.log(failures ? `\n${failures} FAILED` : "\nall passed — only participants settle, only owners edit, strangers don't see account fields");
  process.exit(failures ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await clean().catch(() => {});
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
