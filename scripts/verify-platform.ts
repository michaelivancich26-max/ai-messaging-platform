// Do owner powers, room ids and match rules hold across the rest of the platform?
//
// The Rapid audit found handlers that trusted a bare id (a channel, a section)
// after checking ownership of a different room, treated a match's recorded
// creator as its owner, or left match rules to Rapid alone. This replays each
// fix against the running server with real session tokens and real sockets:
//
//   - a room owner can't rename, move or delete another room's channel/section
//   - a match's "creator" (the challenger) can't delete, edit, kick in, or add
//     channels to it
//   - every match is text only, not just Rapid
//   - a message can't be posted into one room under another room's channel
//   - trn-… names are reserved
//   - a DM's details aren't readable by outsiders, and /auth doesn't make an
//     outsider a member of one
//   - a private room's polls and claims aren't readable by non-members
//   - a Training Grounds result isn't handed to someone who didn't play it
//
// No AI calls. Needs the server running and Postgres up.
//
//   npm run platform:verify

import { PrismaClient } from "@prisma/client";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: connect } = require("../client/node_modules/socket.io-client");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const P = "plat-probe-";
const ALICE = `${P}alice`, BOB = `${P}bob`, MALLORY = `${P}mallory`;
const USERS = [ALICE, BOB, MALLORY];
const uname = (id: string) => id.replace(/-/g, "_");
const ROOM_A = `${P}a`;                    // Alice's group room
const ROOM_B = `${P}b`;                    // Bob's group room
const ROOM_PRIV = `${P}priv`;              // Bob's private room
const BG = "comp-pprobe-bg";               // a Battle Grounds match Alice challenged
const DM = `dm-${ALICE}-${BOB}`;
const ARENA = "arena-pprobe-x";            // Alice's Training Grounds match, already judged
const TRN = "trn-pprobe-squat";
const ROOMS = [ROOM_A, ROOM_B, ROOM_PRIV, BG, DM, ARENA, TRN];

const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function clean() {
  const rooms = await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "Room" WHERE name = ANY($1::text[])`, ROOMS);
  const ids = rooms.map((r) => r.id);
  for (const t of ["Message", "RoomMember", "Poll", "Claim"]) {
    await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "roomId" = ANY($1::text[])`, ids).catch(() => {});
  }
  await prisma.$executeRawUnsafe(`DELETE FROM "Channel" WHERE "roomId" = ANY($1::text[])`, ids).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Section" WHERE "roomId" = ANY($1::text[])`, ids).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "CompetitiveMatch" WHERE "roomName" = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "ArenaMatch" WHERE "roomName" = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Notification" WHERE "userId" = ANY($1::text[]) OR "fromUserId" = ANY($1::text[])`, USERS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE id = ANY($1::text[]) OR name = ANY($2::text[])`, ids, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1::text[])`, USERS).catch(() => {});
}

async function room(name: string, opts: { creatorId?: string | null; isPrivate?: boolean; isDM?: boolean; matchConfig?: string } = {}) {
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Room" (id, name, "isPrivate", "creatorId", "isDM", password, "matchConfig") VALUES ($1, $1, $2, $3, $4, $5, $6)`,
    name, !!opts.isPrivate, opts.creatorId ?? null, !!opts.isDM, opts.isPrivate ? "not-a-real-hash" : null, opts.matchConfig ?? null);
  return prisma.channel.create({ data: { name: "general", roomId: name, order: 0 } });
}
const member = (u: string, r: string) =>
  prisma.$executeRawUnsafe(`INSERT INTO "RoomMember" (id, "userId", "roomId") VALUES ($1, $2, $3)`, `${r}-${u}`, u, r);

const tokens: Record<string, string> = {};
const authH = (u: string) => ({ Authorization: `Bearer ${tokens[u]}`, "Content-Type": "application/json" });
const call = (u: string, method: string, path: string, body?: unknown) =>
  fetch(`${SERVER}${path}`, { method, headers: authH(u), body: body === undefined ? undefined : JSON.stringify(body) });

async function sockFor(userId: string, roomName?: string): Promise<any> {
  const s = connect(SERVER, { auth: { token: tokens[userId] }, transports: ["websocket"], forceNew: true });
  await new Promise<void>((res, rej) => { s.once("connect", () => res()); s.once("connect_error", rej); });
  if (roomName) { s.emit("joinRoom", { roomId: roomName, roomName }); await sleep(400); }
  return s;
}
const nextError = (s: any, ms = 4000): Promise<string | null> => new Promise((res) => {
  const t = setTimeout(() => { s.off("error", h); res(null); }, ms);
  const h = (e: any) => { clearTimeout(t); s.off("error", h); res(e?.message ?? ""); };
  s.on("error", h);
});

async function main() {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET not set");
  for (const u of USERS) tokens[u] = await encode({ token: { id: u, username: uname(u), isAdmin: false }, secret, maxAge: 900 });

  await clean();
  for (const u of USERS) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "User" (id, username, email, password, "emailVerified") VALUES ($1, $2, $3, 'x', NOW())`, u, uname(u), `${u}@probe.local`);
  }
  await room(ROOM_A, { creatorId: ALICE });
  const bobChannel = await room(ROOM_B, { creatorId: BOB });
  const bobSection = await prisma.section.create({ data: { name: "bobs-section", roomId: ROOM_B, order: 0 } });
  const privChannel = await room(ROOM_PRIV, { creatorId: BOB, isPrivate: true });
  await member(BOB, ROOM_PRIV);
  const bgCfg = JSON.stringify({ isCompetitive: true, challengerId: ALICE, challengedId: BOB, challengerStance: "affirmative", challengedStance: "negative", topic: "Probe topic", winCondition: { type: "exchanges", limit: 5 } });
  await room(BG, { creatorId: ALICE, matchConfig: bgCfg });
  for (const u of [ALICE, BOB]) await member(u, BG);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CompetitiveMatch" ("challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName","status","challengerEloBefore","challengedEloBefore","isRapid")
     VALUES (NULL, $1, $2, 'affirmative', 'negative', $3, 'active', 1200, 1200, FALSE)`, ALICE, BOB, BG);
  await room(DM, { isDM: true });
  for (const u of [ALICE, BOB]) await member(u, DM);
  // A DM's two people are its participant columns, which is what access reads.
  await prisma.$executeRawUnsafe(`UPDATE "Room" SET "participant1Id" = $2, "participant2Id" = $3 WHERE id = $1`, DM, ALICE, BOB);
  await room(ARENA, { creatorId: ALICE });
  await prisma.$executeRawUnsafe(
    `INSERT INTO "ArenaMatch" ("id","roomName","userId","botId","winner","verdict","scoreImpact","ranked")
     VALUES (gen_random_uuid()::text, $1, $2, 'probe-bot', 'human', 'Alice argued well.', 12, false)`, ARENA, ALICE);

  console.log("\nA room's owner reaches only that room's channels and sections");
  let r = await call(ALICE, "PATCH", `/api/rooms/${ROOM_A}/channels/${bobChannel.id}`, { name: "hijacked" });
  const afterRename = await prisma.channel.findUnique({ where: { id: bobChannel.id } });
  check("renaming another room's channel is refused", r.status === 404 && afterRename?.name === "general", `HTTP ${r.status}, name=${afterRename?.name}`);
  r = await call(ALICE, "DELETE", `/api/rooms/${ROOM_A}/channels/${bobChannel.id}`);
  check("deleting another room's channel is refused", r.status === 404 && !!(await prisma.channel.findUnique({ where: { id: bobChannel.id } })), `HTTP ${r.status}`);
  r = await call(ALICE, "PATCH", `/api/rooms/${ROOM_A}/sections/${bobSection.id}`, { name: "hijacked" });
  const secAfter = await prisma.section.findUnique({ where: { id: bobSection.id } });
  check("renaming another room's section is refused", r.status === 404 && secAfter?.name === "bobs-section", `HTTP ${r.status}, name=${secAfter?.name}`);
  r = await call(ALICE, "DELETE", `/api/rooms/${ROOM_A}/sections/${bobSection.id}`);
  check("deleting another room's section is refused", r.status === 404 && !!(await prisma.section.findUnique({ where: { id: bobSection.id } })), `HTTP ${r.status}`);
  r = await call(ALICE, "POST", `/api/rooms/${ROOM_A}/channels/${bobChannel.id}/sidebar`, {});
  check("opening a side chat off another room's channel is refused", r.status === 404, `HTTP ${r.status}`);
  const ownChannel = (await prisma.channel.findFirst({ where: { roomId: ROOM_A } }))!;
  r = await call(ALICE, "PATCH", `/api/rooms/${ROOM_A}/channels/${ownChannel.id}`, { sectionId: bobSection.id });
  check("moving your channel into another room's section is refused", r.status === 400, `HTTP ${r.status}`);
  r = await call(ALICE, "PATCH", `/api/rooms/${ROOM_A}/channels/${ownChannel.id}`, { name: "renamed" });
  check("  …while renaming your own channel still works (control)", r.ok, `HTTP ${r.status}`);

  console.log("\nA match's challenger is a debater in it, not its owner");
  r = await call(ALICE, "DELETE", `/api/rooms/${BG}`);
  const bgStill = await prisma.$queryRawUnsafe<{ status: string }[]>(`SELECT status FROM "CompetitiveMatch" WHERE "roomName"=$1`, BG);
  check("the challenger can't delete the match room (it voided the match)", r.status === 403 && bgStill[0]?.status === "active", `HTTP ${r.status}, match ${bgStill[0]?.status}`);
  r = await call(ALICE, "PATCH", `/api/rooms/${BG}`, { isPrivate: true, password: "lockout" });
  check("  …nor set a password on it", r.status === 403, `HTTP ${r.status}`);
  r = await call(ALICE, "POST", `/api/rooms/${BG}/channels`, { name: "extra" });
  check("  …nor add channels to it", r.status === 403, `HTTP ${r.status}`);
  const aliceS = await sockFor(ALICE, BG);
  let err = nextError(aliceS);
  aliceS.emit("kick", { roomId: BG, targetUserId: BOB });
  let msg = await err;
  check("  …nor kick the opponent", !!msg && /kicked from a match/i.test(msg), msg ?? "no refusal");
  const bobKept = await prisma.roomMember.findFirst({ where: { roomId: BG, userId: BOB } });
  check("  …who is still a member", !!bobKept);

  console.log("\nEvery match is text only");
  err = nextError(aliceS);
  aliceS.emit("sendMessage", { roomId: BG, content: JSON.stringify({ type: "image", url: "data:image/png;base64,iVBORw0KGgo=" }) });
  msg = await err;
  check("an image in a Battle Grounds match is refused", !!msg && /text only/i.test(msg), msg ?? "no refusal");
  const bgMsgs = await prisma.message.count({ where: { roomId: BG } });
  check("  …and nothing was stored", bgMsgs === 0, `${bgMsgs} rows`);
  aliceS.disconnect();

  console.log("\nA message lands only under its own room's channel");
  const aliceA = await sockFor(ALICE, ROOM_A);
  err = nextError(aliceA);
  aliceA.emit("sendMessage", { roomId: ROOM_A, channelId: privChannel.id, content: "Posted into Bob's private room through my own." });
  msg = await err;
  check("posting under a private room's channel id is refused", !!msg && /isn't part of this room/i.test(msg), msg ?? "no refusal");
  const leaked = await prisma.message.count({ where: { channelId: privChannel.id } });
  check("  …and nothing landed in that channel", leaked === 0, `${leaked} rows`);
  aliceA.disconnect();

  console.log("\nReserved names");
  r = await call(MALLORY, "POST", `/api/rooms`, { name: TRN, isPrivate: false });
  const squatted = await prisma.room.findUnique({ where: { name: TRN } });
  check("a group room can't take a tournament bracket name (trn-…)", r.status === 400 && !squatted, `HTTP ${r.status}`);

  console.log("\nDMs and private rooms stay with their members");
  r = await call(MALLORY, "GET", `/api/rooms/${DM}`);
  check("an outsider can't read a DM's details", r.status === 404, `HTTP ${r.status}`);
  r = await call(ALICE, "GET", `/api/rooms/${DM}`);
  check("  …a participant can (control)", r.ok, `HTTP ${r.status}`);
  r = await call(MALLORY, "POST", `/api/rooms/${DM}/auth`, { password: "anything" });
  const joinedDm = await prisma.roomMember.findFirst({ where: { roomId: DM, userId: MALLORY } });
  check("/auth with any password doesn't make an outsider a DM member", !joinedDm, `HTTP ${r.status}, member=${!!joinedDm}`);
  r = await call(MALLORY, "POST", `/api/rooms/${DM}/sub-debates`, { proposition: "Injected into someone's DM" });
  const sdErr: any = await r.json().catch(() => ({}));
  const dmChannels = await prisma.channel.count({ where: { roomId: DM } });
  check("nobody can branch channels into a DM", r.status === 400 && /doesn't have sub-debates/i.test(sdErr.error ?? "") && dmChannels === 1, `HTTP ${r.status} ${sdErr.error ?? ""}, ${dmChannels} channels`);
  r = await call(MALLORY, "GET", `/api/channels/${privChannel.id}/polls`);
  check("a private room's polls aren't readable by a non-member", r.status === 403, `HTTP ${r.status}`);
  r = await call(MALLORY, "GET", `/api/channels/${privChannel.id}/claims`);
  check("  …nor its claims", r.status === 403, `HTTP ${r.status}`);
  r = await call(BOB, "GET", `/api/channels/${privChannel.id}/claims`);
  check("  …a member can (control)", r.ok, `HTTP ${r.status}`);

  console.log("\nTraining Grounds results belong to the player");
  r = await call(MALLORY, "POST", `/api/arena-judge`, { roomName: ARENA });
  const body: any = await r.json().catch(() => ({}));
  check("a visitor doesn't get someone's stored verdict", r.status === 403 && !body.verdict, `HTTP ${r.status}${body.verdict ? `, verdict leaked` : ""}`);
  r = await call(ALICE, "POST", `/api/arena-judge`, { roomName: ARENA });
  const own: any = await r.json().catch(() => ({}));
  check("  …the player still does (control)", r.ok && own.verdict === "Alice argued well.", `HTTP ${r.status}`);
  const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "ArenaMatch" WHERE "roomName"=$1`, ARENA);
  check("  …and the match is still settled once", rows[0].n === 1, `${rows[0].n} rows`);

  await clean();
  const left = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT (SELECT COUNT(*) FROM "User" WHERE id = ANY($1::text[])) + (SELECT COUNT(*) FROM "Room" WHERE name = ANY($2::text[]))::int AS n`, USERS, ROOMS);
  check("probe data removed", Number(left[0].n) === 0, `${left[0].n} left`);

  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
}

main()
  .catch(async (e) => { console.error(e); failures++; await clean().catch(() => {}); })
  .finally(async () => { await prisma.$disconnect(); process.exit(failures ? 1 : 0); });
