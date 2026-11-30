// Do fishbowl spectators only watch?
//
// A spectator in a fishbowl room can't send messages, and that was the only
// thing enforced. This checks the rest against the running server, over real
// sockets with real session tokens:
//   - a spectator can't take a side, claim the floor, vote to pass a turn,
//     create or vote in polls, challenge a claim, or branch sub-debates/side chats
//   - losing a seat takes the side, and the floor if held, with it
//   - a poll vote must be one of the poll's options
//   - seats can't be over-filled by simultaneous joins or grants
//
// No AI calls. Needs the server running and Postgres/Redis up.
//
//   npm run fishbowl:verify

import { PrismaClient } from "@prisma/client";
import { createClient } from "redis";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: connect } = require("../client/node_modules/socket.io-client");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const P = "fb-probe-";
const OWNER = `${P}owner`, ANA = `${P}ana`, BEN = `${P}ben`, OUTSIDER = `${P}outsider`;
const CROWD = Array.from({ length: 5 }, (_, i) => `${P}crowd${i}`);
const USERS = [OWNER, ANA, BEN, OUTSIDER, ...CROWD];
const ROOM = `${P}room`;
const CH = `${P}general`;
const SPECTATING = /spectating/i;

const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uname = (id: string) => id.replace(/-/g, "_");
const tokens: Record<string, string> = {};

async function clean() {
  await prisma.$executeRawUnsafe(`DELETE FROM "PollVote" WHERE "pollId" IN (SELECT id FROM "Poll" WHERE "roomId" = $1)`, ROOM).catch(() => {});
  for (const t of ["Poll", "Claim", "Message", "RoomMember", "UserPosition"]) {
    await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "roomId" = $1`, ROOM).catch(() => {});
  }
  await prisma.$executeRawUnsafe(`DELETE FROM "ChannelPosition" WHERE "channelId" IN (SELECT id FROM "Channel" WHERE "roomId" = $1)`, ROOM).catch(() => {});
  const chans = await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "Channel" WHERE "roomId" = $1`, ROOM).catch(() => []);
  await prisma.$executeRawUnsafe(`DELETE FROM "Channel" WHERE "roomId" = $1`, ROOM).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE id = $1`, ROOM).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1::text[])`, USERS).catch(() => {});
  const redis = createClient({ url: process.env.REDIS_URL });
  await redis.connect().then(async () => {
    for (const c of [CH, ...chans.map((x) => x.id)]) await redis.del(`debate:turn:ch:${c}`);
    await redis.quit();
  }).catch(() => {});
}

async function sock(u: string): Promise<any> {
  const s = connect(SERVER, { auth: { token: tokens[u] }, transports: ["websocket"], forceNew: true });
  await new Promise<void>((res, rej) => { s.once("connect", () => res()); s.once("connect_error", rej); });
  s.emit("joinRoom", { roomId: ROOM, roomName: ROOM });
  await sleep(300);
  s.emit("joinChannel", { channelId: CH });
  await sleep(300);
  return s;
}
function next(s: any, event: string, ms = 3000, pred: (x: any) => boolean = () => true): Promise<any> {
  return new Promise((res) => {
    const t = setTimeout(() => { s.off(event, h); res(null); }, ms);
    const h = (x: any) => { if (pred(x)) { clearTimeout(t); s.off(event, h); res(x); } };
    s.on(event, h);
  });
}
const role = async (u: string) =>
  (await prisma.$queryRawUnsafe<{ role: string }[]>(`SELECT role FROM "RoomMember" WHERE "userId" = $1 AND "roomId" = $2`, u, ROOM))[0]?.role ?? null;
const seated = async () =>
  (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "RoomMember" WHERE "roomId" = $1 AND role = 'PARTICIPANT'`, ROOM))[0].n;
const rest = (u: string, method: string, path: string, body?: unknown) => fetch(`${SERVER}${path}`, {
  method, headers: { Authorization: `Bearer ${tokens[u]}`, "Content-Type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

async function main() {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET not set");
  for (const u of USERS) tokens[u] = await encode({ token: { id: u, username: uname(u), isAdmin: false }, secret, maxAge: 900 });
  await clean();
  for (const u of USERS) {
    await prisma.$executeRawUnsafe(`INSERT INTO "User" (id, username, email, password, "emailVerified") VALUES ($1, $2, $3, 'x', NOW())`, u, uname(u), `${u}@probe.local`);
  }
  // Three seats: the owner, Ana and Ben start seated.
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Room" (id, name, "isPrivate", "creatorId", "isFishbowl", "fishbowlSeats", proposition) VALUES ($1, $1, false, $2, true, 3, 'Probe proposition')`, ROOM, OWNER);
  await prisma.$executeRawUnsafe(`INSERT INTO "Channel" (id, name, "roomId", "order") VALUES ($1, 'general', $2, 0)`, CH, ROOM);
  for (const u of [OWNER, ANA, BEN]) {
    await prisma.$executeRawUnsafe(`INSERT INTO "RoomMember" (id, "userId", "roomId", role) VALUES ($1, $2, $3, 'PARTICIPANT')`, `${ROOM}-${u}`, u, ROOM);
  }

  const owner = await sock(OWNER), ana = await sock(ANA), ben = await sock(BEN);
  const structured = next(owner, "debateTurnUpdate", 3000, (t) => t?.mode === "structured");
  owner.emit("setDebateMode", { roomId: ROOM, mode: "structured", channelId: CH });
  const turn0 = await structured;
  check("setup: the channel is structured, FOR to speak", turn0?.currentSide === "FOR", JSON.stringify(turn0 && { side: turn0.currentSide }));

  console.log("\nLosing a seat takes the side and the floor with it");
  ana.emit("setPosition", { roomId: ROOM, position: "FOR" });
  ben.emit("setPosition", { roomId: ROOM, position: "FOR" });
  await sleep(400);
  const claimed = next(owner, "debateTurnUpdate", 3000, (t) => t?.currentSpeakerId === BEN);
  ben.emit("claimFloor", { roomId: ROOM, channelId: CH });
  check("setup: Ben (seated, FOR) holds the floor", !!(await claimed));

  const cleared = next(owner, "positionCleared", 3000, (x) => x?.userId === BEN);
  const released = next(owner, "debateTurnUpdate", 3000, (t) => t?.currentSpeakerId === null && t?.channelId === CH);
  const told = next(ben, "fishbowlRole", 3000);
  owner.emit("revokeSeat", { roomId: ROOM, targetUserId: BEN });
  check("revoking Ben's seat makes him a spectator", (await told) === "SPECTATOR" && (await role(BEN)) === "SPECTATOR");
  check("  …clears his side for everyone", !!(await cleared));
  const posRows = await prisma.$queryRawUnsafe<any[]>(`SELECT 1 FROM "UserPosition" WHERE "userId" = $1 AND "roomId" = $2`, BEN, ROOM);
  check("  …and in the database", posRows.length === 0, `${posRows.length} rows`);
  check("  …and frees the floor he held (he could no longer speak from it)", !!(await released));

  console.log("\nA spectator watches");
  let err = next(ben, "error");
  ben.emit("setPosition", { roomId: ROOM, position: "AGAINST" });
  check("can't take a side", SPECTATING.test((await err)?.message ?? ""), (await err)?.message);
  err = next(ben, "error");
  const stolen = next(owner, "debateTurnUpdate", 1500, (t) => t?.currentSpeakerId === BEN);
  ben.emit("claimFloor", { roomId: ROOM, channelId: CH });
  check("can't claim the floor", SPECTATING.test((await err)?.message ?? "") && !(await stolen));
  err = next(ben, "error");
  ben.emit("passTurn", { roomId: ROOM, channelId: CH });
  check("can't vote to pass a side's turn", SPECTATING.test((await err)?.message ?? ""), (await err)?.message);
  const passed = next(owner, "debateTurnUpdate", 3000, (t) => t?.currentSide === "AGAINST");
  ana.emit("passTurn", { roomId: ROOM, channelId: CH });
  check("  …and isn't counted: Ana alone is FOR's majority and passes it", !!(await passed));

  console.log("\nPolls");
  const made = next(owner, "pollCreated");
  owner.emit("createPoll", { roomId: ROOM, channelId: CH, question: "Should this debate be structured?", options: ["Structured", "Open"] });
  const poll = await made;
  check("setup: the owner opens a poll", !!poll?.id);
  err = next(ben, "error");
  ben.emit("votePoll", { pollId: poll?.id, option: "Open" });
  check("a spectator can't vote", SPECTATING.test((await err)?.message ?? ""));
  ana.emit("votePoll", { pollId: poll?.id, option: "Maybe later" });
  await sleep(500);
  ana.emit("votePoll", { pollId: poll?.id, option: "Structured" });
  await sleep(500);
  const votes = await prisma.$queryRawUnsafe<{ userId: string; option: string }[]>(`SELECT "userId", option FROM "PollVote" WHERE "pollId" = $1`, poll?.id);
  check("a vote must be one of the poll's options; a seated vote counts", votes.length === 1 && votes[0].userId === ANA && votes[0].option === "Structured", JSON.stringify(votes));
  err = next(ben, "error");
  ben.emit("createPoll", { roomId: ROOM, channelId: CH, question: "Spectator poll?", options: ["a", "b"] });
  await err;
  const polls = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "Poll" WHERE "roomId" = $1`, ROOM);
  check("a spectator can't create a poll", polls[0].n === 1, `${polls[0].n} polls`);

  console.log("\nClaims and branching");
  await prisma.$executeRawUnsafe(`INSERT INTO "Message" (id, content, "senderType", "roomId", "channelId", "userId") VALUES ('fb-m1', 'A claim.', 'HUMAN', $1, $2, $3)`, ROOM, CH, ANA);
  await prisma.$executeRawUnsafe(`INSERT INTO "Claim" (id, "messageId", "roomId", "channelId", "claimantId", text, status, score, "updatedAt") VALUES ('fb-c1', 'fb-m1', $1, $2, $3, 'A claim.', 'SUPPORTED', 70, NOW())`, ROOM, CH, ANA);
  err = next(ben, "error");
  ben.emit("challengeClaim", { claimId: "fb-c1", roomId: ROOM, channelId: CH });
  const chErr = await err;
  const challenges = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "ClaimChallenge" WHERE "claimId" = 'fb-c1'`);
  check("a spectator can't challenge a debater's claim", SPECTATING.test(chErr?.message ?? "") && challenges[0].n === 0, chErr?.message);
  let r = await rest(BEN, "POST", `/api/rooms/${ROOM}/sub-debates`, { proposition: "A spectator's branch" });
  check("a spectator can't branch a sub-debate", r.status === 403, `HTTP ${r.status}`);
  r = await rest(BEN, "POST", `/api/rooms/${ROOM}/channels/${CH}/sidebar`, {});
  check("  …or open a side chat", r.status === 403, `HTTP ${r.status}`);
  r = await rest(ANA, "POST", `/api/rooms/${ROOM}/channels/${CH}/sidebar`, {});
  check("  …which a seated debater still can (control)", r.ok, `HTTP ${r.status}`);

  console.log("\nSeats can't be over-filled");
  // Seated now: owner, Ana — one of three seats free. Five join at once.
  const joins = await Promise.all(CROWD.map((u) => rest(u, "POST", `/api/rooms/${ROOM}/join`, {}).then((x) => x.json())));
  const gotSeat = joins.filter((j: any) => j?.role === "PARTICIPANT").length;
  check("five simultaneous joins for one free seat: one is seated", gotSeat === 1 && (await seated()) === 3, `${gotSeat} seated, ${await seated()} total`);
  err = next(owner, "error");
  owner.emit("grantSeat", { roomId: ROOM, targetUserId: BEN });
  check("granting a seat when full is refused", /No seats/.test((await err)?.message ?? ""));
  const crowdSeat = CROWD[joins.findIndex((j: any) => j?.role === "PARTICIPANT")];
  owner.emit("revokeSeat", { roomId: ROOM, targetUserId: crowdSeat });
  await sleep(500);
  err = next(owner, "error");
  owner.emit("grantSeat", { roomId: ROOM, targetUserId: OUTSIDER });
  check("granting a seat to someone who isn't a spectator here is refused", /isn't a spectator/.test((await err)?.message ?? "") && (await role(OUTSIDER)) === null);
  const spectators = CROWD.filter((u) => u !== crowdSeat);
  owner.emit("grantSeat", { roomId: ROOM, targetUserId: spectators[0] });
  owner.emit("grantSeat", { roomId: ROOM, targetUserId: spectators[1] });
  await sleep(1500);
  check("two grants for one free seat: one lands", (await seated()) === 3, `${await seated()} seated`);

  for (const s of [owner, ana, ben]) s.disconnect();
  await clean();
  const left = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT ((SELECT COUNT(*) FROM "User" WHERE id = ANY($1::text[])) + (SELECT COUNT(*) FROM "Room" WHERE id = $2)
           + (SELECT COUNT(*) FROM "Channel" WHERE "roomId" = $2))::int AS n`, USERS, ROOM);
  check("probe data removed", left[0].n === 0, `${left[0].n} left`);
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
}

main()
  .catch(async (e) => { console.error(e); failures++; await clean().catch(() => {}); })
  .finally(async () => { await prisma.$disconnect(); process.exit(failures ? 1 : 0); });
