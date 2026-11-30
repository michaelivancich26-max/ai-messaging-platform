// The audit's last few:
//   - no AI summary inside a match
//   - the match tape says which tournament a bracket match belongs to, and
//     names both sides by id (the review page reads both for spectators)
//   - a room's member limit holds: /join, /auth, invites and the socket, under
//     simultaneous joins; /auth can't seat someone past a fishbowl's seats;
//     PATCH validates the limit
//   - deleting an account removes the user's DM messages (and only theirs)
//   - a Training Grounds room tells the client a custom opponent's name
//
// No AI calls. Needs the server running and Postgres up.
//
//   npm run leftovers:verify

import { PrismaClient } from "@prisma/client";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: connect } = require("../client/node_modules/socket.io-client");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const P = "lo-probe-";
const OWNER = `${P}owner`, U1 = `${P}u1`, U2 = `${P}u2`, U3 = `${P}u3`, // Fresh each run: the server remembers deleted ids for the life of the process.
  GONE = `${P}gone-${Date.now().toString(36)}`, PAL = `${P}pal`;
const CROWD = Array.from({ length: 4 }, (_, i) => `${P}crowd${i}`);
const USERS = [OWNER, U1, U2, U3, GONE, PAL, ...CROWD];
const SMALL = `${P}small`, RACE = `${P}race`, FISH = `${P}fish`, GROUP = `${P}group`;
const DM = `dm-${GONE}-${PAL}`, BG = "comp-loprb1-x", TRN = "trn-loprb1-r1s0", ARENA = "arena-custom-loprb-1";
const ROOMS = [SMALL, RACE, FISH, GROUP, DM, BG, TRN, ARENA];
const BOT = `${P}bot`;

const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokens: Record<string, string> = {};
const call = (u: string, method: string, path: string, body?: unknown) => fetch(`${SERVER}${path}`, {
  method, headers: { Authorization: `Bearer ${tokens[u]}`, "Content-Type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
async function sock(u: string): Promise<any> {
  const s = connect(SERVER, { auth: { token: tokens[u] }, transports: ["websocket"], forceNew: true });
  await new Promise<void>((res, rej) => { s.once("connect", () => res()); s.once("connect_error", rej); });
  return s;
}
const next = (s: any, ev: string, ms = 3000): Promise<any> => new Promise((res) => {
  const t = setTimeout(() => { s.off(ev, h); res(null); }, ms);
  const h = (x: any) => { clearTimeout(t); s.off(ev, h); res(x ?? true); };
  s.on(ev, h);
});
const members = async (room: string) => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "RoomMember" WHERE "roomId" = $1`, room))[0].n;
const roleOf = async (u: string, room: string) => (await prisma.$queryRawUnsafe<{ role: string }[]>(`SELECT role FROM "RoomMember" WHERE "userId" = $1 AND "roomId" = $2`, u, room))[0]?.role ?? null;

async function clean() {
  await prisma.$executeRawUnsafe(`DELETE FROM "Message" WHERE "roomId" = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Notification" WHERE "userId" = ANY($1::text[]) OR "fromUserId" = ANY($1::text[])`, USERS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "RoomMember" WHERE "roomId" = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "CompetitiveMatch" WHERE "roomName" = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Channel" WHERE "roomId" = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE id = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "CustomBot" WHERE id = $1`, BOT).catch(() => {});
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
  const room = async (name: string, extra: string, vals: unknown[] = []) => {
    await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate", "creatorId"${extra ? ", " + extra.split("=")[0] : ""}) VALUES ($1, $1, false, $2${extra ? ", $3" : ""})`, name, OWNER, ...vals);
    await prisma.$executeRawUnsafe(`INSERT INTO "RoomMember" (id, "userId", "roomId") VALUES ($1, $2, $3)`, `${name}-${OWNER}`, OWNER, name);
  };

  console.log("\nMember limit");
  await room(SMALL, `"maxMembers"=`, [2]);
  let r = await call(U1, "POST", `/api/rooms/${SMALL}/join`, {});
  check("setup: the second member gets in (limit 2)", r.ok && (await members(SMALL)) === 2, `HTTP ${r.status}`);
  r = await call(U2, "POST", `/api/rooms/${SMALL}/join`, {});
  const body: any = await r.json().catch(() => ({}));
  check("a third is refused by /join", r.status === 409 && body.code === "room_full" && (await members(SMALL)) === 2, `HTTP ${r.status} ${body.error ?? ""}`);
  r = await call(U2, "POST", `/api/rooms/${SMALL}/auth`, { password: "anything" });
  check("  …and by /auth", r.status === 409 && (await members(SMALL)) === 2, `HTTP ${r.status}`);
  const s2 = await sock(U2);
  const full = next(s2, "roomFull");
  s2.emit("joinRoom", { roomId: SMALL, roomName: SMALL });
  check("  …and by the socket join", !!(await full));
  s2.disconnect();
  const notif = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `INSERT INTO "Notification" (id, "userId", type, "roomId", "roomName", "fromUserId", "fromUsername") VALUES (gen_random_uuid()::text, $1, 'invite', $2, $2, $3, 'owner') RETURNING id`, U3, SMALL, OWNER);
  const s3 = await sock(U3);
  const err = next(s3, "error");
  s3.emit("respondInvite", { notifId: notif[0].id, accepted: true });
  const e3 = await err;
  check("  …and an invite doesn't add a seat to a full room", /full/i.test(e3?.message ?? "") && (await roleOf(U3, SMALL)) === null, e3?.message);
  s3.disconnect();
  const s1 = await sock(U1);
  const meta = next(s1, "roomMeta");
  s1.emit("joinRoom", { roomId: SMALL, roomName: SMALL });
  check("a member still gets in when it's full", !!(await meta));
  s1.disconnect();

  await room(RACE, `"maxMembers"=`, [3]);
  const joins = await Promise.all(CROWD.map((u) => call(u, "POST", `/api/rooms/${RACE}/join`, {}).then((x) => x.status)));
  check("four simultaneous joins for two free places: two get in", joins.filter((s) => s === 200).length === 2 && (await members(RACE)) === 3, `statuses ${joins.join(",")}, ${await members(RACE)} members`);
  r = await call(OWNER, "PATCH", `/api/rooms/${RACE}`, { maxMembers: 1 });
  check("PATCH refuses a limit below 2", r.status === 400, `HTTP ${r.status}`);

  await room(FISH, `"isFishbowl"=`, [true]);
  await prisma.$executeRawUnsafe(`UPDATE "Room" SET "fishbowlSeats" = 1 WHERE id = $1`, FISH);
  await prisma.$executeRawUnsafe(`UPDATE "RoomMember" SET role = 'PARTICIPANT' WHERE "roomId" = $1`, FISH);
  r = await call(U1, "POST", `/api/rooms/${FISH}/auth`, { password: "anything" });
  check("/auth into a full fishbowl makes a spectator, not a seat", r.ok && (await roleOf(U1, FISH)) === "SPECTATOR", `HTTP ${r.status}, role=${await roleOf(U1, FISH)}`);

  console.log("\nAccount deletion");
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate", "isDM", "participant1Id", "participant2Id") VALUES ($1, $1, false, true, $2, $3)`, DM, GONE, PAL);
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate") VALUES ($1, $1, false)`, GROUP);
  for (const [id, who, room_] of [["lo-m1", GONE, DM], ["lo-m2", PAL, DM], ["lo-m3", GONE, GROUP]] as const) {
    await prisma.$executeRawUnsafe(`INSERT INTO "Message" (id, content, "senderType", "roomId", "userId") VALUES ($1, 'hi', 'HUMAN', $2, $3)`, id, room_, who);
  }
  r = await call(GONE, "POST", `/api/me/delete`, {});
  const left = (await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "Message" WHERE id IN ('lo-m1','lo-m2','lo-m3') ORDER BY id`)).map((x) => x.id);
  check("deleting an account removes its DM messages", r.ok && !left.includes("lo-m1"), `HTTP ${r.status}, left: ${left.join(",")}`);
  check("  …but not the other person's, nor its group-debate messages", left.includes("lo-m2") && left.includes("lo-m3"));

  console.log("\nMatches");
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate") VALUES ($1, $1, false)`, BG);
  const sb = await sock(U1);
  sb.emit("joinRoom", { roomId: BG, roomName: BG });
  await sleep(300);
  let summarised = false;
  sb.on("summaryChunk", () => { summarised = true; }); sb.on("summary", () => { summarised = true; });
  const done = next(sb, "summarizeDone");
  sb.emit("summarize", { roomId: BG, since: null, channelId: null });
  check("no AI summary inside a match", !!(await done) && !summarised);
  sb.disconnect();

  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate") VALUES ($1, $1, false)`, TRN);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CompetitiveMatch" ("challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName",status,"winnerId","challengerEloBefore","challengedEloBefore","challengerEloAfter","challengedEloAfter","tournamentId","completedAt")
     VALUES (NULL,$1,$2,'affirmative','negative',$3,'complete',$1,1200,1200,1200,1200,'probe-cup',NOW())`, U1, U2, TRN);
  const tape: any = await (await call(U3, "GET", `/api/match/${TRN}/tape`)).json();
  check("the tape names a bracket match's tournament, and both sides by id",
    tape?.match?.tournamentId === "probe-cup" && tape?.sideA?.userId && tape?.sideB?.userId, JSON.stringify({ t: tape?.match?.tournamentId, a: tape?.sideA?.userId, b: tape?.sideB?.userId, err: tape?.error }));

  await prisma.$executeRawUnsafe(`INSERT INTO "CustomBot" (id, "ownerId", name, persona, tier) VALUES ($1, $2, 'Captain Counterpoint', 'Argues.', 3)`, BOT, OWNER);
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate", "creatorId", "isBotRoom", "botId") VALUES ($1, $1, false, $2, true, $3)`, ARENA, OWNER, BOT);
  const sa = await sock(OWNER);
  const am = next(sa, "roomMeta");
  sa.emit("joinRoom", { roomId: ARENA, roomName: ARENA });
  const amv = await am;
  check("a custom opponent's room carries its name (no more \"vs Bot\")", amv?.botName === "Captain Counterpoint", `botName=${amv?.botName}`);
  sa.disconnect();

  await clean();
  const rest = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT ((SELECT COUNT(*) FROM "User" WHERE id = ANY($1::text[])) + (SELECT COUNT(*) FROM "Room" WHERE id = ANY($2::text[])))::int AS n`, USERS, ROOMS);
  check("probe data removed", rest[0].n === 0, `${rest[0].n} left`);
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
}

main()
  .catch(async (e) => { console.error(e); failures++; await clean().catch(() => {}); })
  .finally(async () => { await prisma.$disconnect(); process.exit(failures ? 1 : 0); });
