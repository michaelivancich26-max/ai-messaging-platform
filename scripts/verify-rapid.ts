// Does a Rapid round work the way it's meant to?
//
//   Queue -> paired with someone who disagrees -> a thread of alternating
//   replies (FOR opens) -> scored live -> ended when both agree, or by one side
//   alone within limits -> and nothing of it leaks into the rest of the site.
//
// Plays real rounds against the running server over real sockets with real
// session tokens and real claim verdicts from the evaluator, so it needs
// ANTHROPIC_API_KEY and makes a dozen or so Haiku calls. About two minutes:
// one check waits out the reconnect grace period, twice.
//
// Needs the server running and Postgres/Redis up.
//
//   npm run rapid:verify

import { PrismaClient } from "@prisma/client";
import { createClient } from "redis";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: connect } = require("../client/node_modules/socket.io-client");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const P = "rapid-probe-";
const ALICE = `${P}alice`, BOB = `${P}bob`, MALLORY = `${P}mallory`, CAROL = `${P}carol`, DAVE = `${P}dave`;
const USERS = [ALICE, BOB, MALLORY, CAROL, DAVE];
// Usernames are word characters only, so "@name" parses as a mention.
const uname = (id: string) => id.replace(/-/g, "_");
const R1 = "comp-qprobe-live", R2 = "comp-qprobe-leave", R3 = "comp-qprobe-grace";
const R4 = "comp-qprobe-turns", R5 = "comp-qprobe-cap", R6 = "comp-qprobe-quiet";
const ROOMS = [R1, R2, R3, R4, R5, R6];        // plus whatever room the queue deals us
const PROP_ID = `${P}prop`;
const TOPIC = "Remote work makes teams more productive than working in an office.";
const GRACE_WAIT_MS = 17_000;                  // the server's grace is 15s

const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Every table that can hold a probe row, found from the schema rather than
// listed by hand — main writes match side-effects to more tables than any list
// here would keep up with. Several passes, because foreign keys decide the
// order and it isn't worth encoding.
async function clean() {
  const cols = await prisma.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public'
        AND column_name IN ('userId','roomName','challengerId','challengedId','claimantId','fromUserId','opponentId','createdBy','forcedEndBy')`);
  const rooms = await prisma.$queryRawUnsafe<{ id: string; name: string }[]>(
    `SELECT id, name FROM "Room" WHERE name = ANY($1::text[]) OR name IN
       (SELECT "roomName" FROM "CompetitiveMatch" WHERE "challengerId" = ANY($2::text[]) OR "challengedId" = ANY($2::text[]))`,
    ROOMS, USERS);
  const roomNames = rooms.map((r) => r.name), roomIds = rooms.map((r) => r.id);
  for (let pass = 0; pass < 4; pass++) {
    await prisma.$executeRawUnsafe(`DELETE FROM "ClaimChallenge" WHERE "claimId" IN (SELECT id FROM "Claim" WHERE "roomId" = ANY($1::text[]))`, roomIds).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "Claim" WHERE "roomId" = ANY($1::text[])`, roomIds).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "Reaction" WHERE "messageId" IN (SELECT id FROM "Message" WHERE "roomId" = ANY($1::text[]))`, roomIds).catch(() => {});
    for (const t of ["Message", "RoomMember", "Poll", "Channel"]) {
      await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "roomId" = ANY($1::text[])`, roomIds).catch(() => {});
    }
    for (const { table_name: t, column_name: c } of cols) {
      if (t === "User") continue;
      const ids = c === "roomName" ? roomNames : USERS;
      await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "${c}" = ANY($1::text[])`, ids).catch(() => {});
    }
    await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE id = ANY($1::text[]) OR name LIKE 'comp-qhack%'`, roomIds).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "Proposition" WHERE id = $1`, PROP_ID).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1::text[])`, USERS).catch(() => {});
  }
  const redis = createClient({ url: process.env.REDIS_URL });
  await redis.connect().then(async () => {
    for (const r of roomNames) await redis.del([`chat:${r}:window`, `chat:${r}:ai-cooldown`]);
    await redis.quit();
  }).catch(() => {});
}

// `a` is the challenger and argues FOR, so `a` opens.
async function seedRound(room: string, a: string, b: string) {
  const cfg = JSON.stringify({
    isCompetitive: true, isRapid: true, challengerId: a, challengedId: b,
    challengerStance: "affirmative", challengedStance: "negative",
    topic: TOPIC, propositionId: PROP_ID, type: "manual",
  });
  // Ownerless, as startRapidMatch now creates them.
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate", "matchConfig") VALUES ($1, $1, false, $2)`, room, cfg);
  for (const u of [a, b]) {
    await prisma.$executeRawUnsafe(`INSERT INTO "RoomMember" (id, "userId", "roomId") VALUES ($1, $2, $3)`, `${room}-${u}`, u, room);
  }
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CompetitiveMatch" ("challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName","status","challengerEloBefore","challengedEloBefore","isRapid","propositionId")
     VALUES (NULL, $1, $2, 'affirmative', 'negative', $3, 'active', 1200, 1200, TRUE, $4)`, a, b, room, PROP_ID);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "MatchProposition" (id, "roomName", "matchType", "sideA", "sideB", "labelA", "labelB", "priceA", status)
     VALUES ($1, $1, '1v1', $2, $3, $4, $5, 0.5, 'open')`, room, JSON.stringify([a]), JSON.stringify([b]), uname(a), uname(b));
}

async function seed() {
  for (const u of USERS) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "User" (id, username, email, password, "emailVerified") VALUES ($1, $2, $3, 'x', NOW())`, u, uname(u), `${u}@probe.local`);
  }
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Proposition" (id, text, "categoryId", status, source) VALUES ($1, $2, 'society', 'live', 'seed')`, PROP_ID, TOPIC);
  await seedRound(R1, ALICE, BOB);
  await seedRound(R2, ALICE, BOB);
  await seedRound(R3, CAROL, DAVE);
  await seedRound(R4, ALICE, BOB);
  await seedRound(R5, CAROL, DAVE);
  await seedRound(R6, ALICE, BOB);
}

// A message written straight to the table — counts toward the floor and the
// turn order, carries no claim, so it moves nothing and costs no evaluator call.
async function quietMessage(room: string, userId: string, content: string, agoMs = 0) {
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Message" (id, content, "senderType", "roomId", "userId", "createdAt")
     VALUES (gen_random_uuid()::text, $1, 'HUMAN', $2, $3, clock_timestamp() - ($4::int * INTERVAL '1 millisecond'))`,
    content, room, userId, agoMs);
}

type Sock = any;
const tokens: Record<string, string> = {};
async function sockFor(userId: string, room?: string): Promise<Sock> {
  const s = connect(SERVER, { auth: { token: tokens[userId] }, transports: ["websocket"], forceNew: true });
  await new Promise<void>((res, rej) => { s.once("connect", () => res()); s.once("connect_error", rej); });
  if (room) { s.emit("joinRoom", { roomId: room, roomName: room }); await sleep(300); }
  return s;
}

// Resolve with the first payload of `event` that matches, or null on timeout.
function waitFor(s: Sock, event: string, ms: number, pred: (x: any) => boolean = () => true): Promise<any> {
  return new Promise((res) => {
    const t = setTimeout(() => { s.off(event, h); res(null); }, ms);
    const h = (x: any) => { if (pred(x)) { clearTimeout(t); s.off(event, h); res(x); } };
    s.on(event, h);
  });
}

async function lastMessageId(room: string, userId: string): Promise<string | null> {
  const r = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `SELECT id FROM "Message" WHERE "roomId"=$1 AND "userId"=$2 ORDER BY "createdAt" DESC LIMIT 1`, room, userId);
  return r[0]?.id ?? null;
}
const countMessages = async (room: string, userId: string) => (await prisma.$queryRawUnsafe<{ n: number }[]>(
  `SELECT COUNT(*)::int AS n FROM "Message" WHERE "roomId"=$1 AND "userId"=$2`, room, userId))[0].n;
const matchRow = async (room: string) => (await prisma.$queryRawUnsafe<{ status: string; winnerId: string | null; completedAt: Date | null; forcedEndBy: string | null; forcedEndReason: string | null }[]>(
  `SELECT status, "winnerId", "completedAt", "forcedEndBy", "forcedEndReason" FROM "CompetitiveMatch" WHERE "roomName"=$1`, room))[0];
const tapePoints = async (room: string) => (await prisma.$queryRawUnsafe<{ n: number }[]>(
  `SELECT COUNT(*)::int AS n FROM "MatchPropositionPoint" WHERE "roomName"=$1`, room))[0].n;
const authH = (u: string) => ({ Authorization: `Bearer ${tokens[u]}`, "Content-Type": "application/json" });
const remainingEnds = async (u: string) => (await (await fetch(`${SERVER}/api/rapid/force-ends`, { headers: authH(u) })).json()).remaining;

async function liveChecks() {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET not set");
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY not set — live checks need real verdicts");
  for (const u of USERS) tokens[u] = await encode({ token: { id: u, username: uname(u), isAdmin: false }, secret, maxAge: 900 });

  await clean();
  await seed();

  const alice = await sockFor(ALICE, R1), bob = await sockFor(BOB, R1), mallory = await sockFor(MALLORY, R1);
  let pollSuggested = false, aiSpoke = false;
  for (const s of [alice, bob, mallory]) {
    s.on("pollSuggested", () => { pollSuggested = true; });
    s.on("aiStreamStart", () => { aiSpoke = true; });
  }
  const started = Date.now();

  console.log("\nWho can speak, and when");
  const refused = waitFor(mallory, "error", 4000);
  mallory.emit("sendMessage", { roomId: R1, content: "I'm not in this round but here I am." });
  const err = await refused;
  check("an outsider can't post into someone's round", !!err && /debaters/i.test(err.message ?? ""), err?.message ?? "no refusal");
  check("  …and nothing was stored", !(await lastMessageId(R1, MALLORY)));
  const bobFirst = waitFor(bob, "error", 4000);
  bob.emit("sendMessage", { roomId: R1, content: "Let me start instead." });
  const bf = await bobFirst;
  check("the side arguing FOR opens — AGAINST can't post first", !!bf && /turn/i.test(bf.message ?? "") && (await countMessages(R1, BOB)) === 0, bf?.message ?? "no refusal");

  console.log("\nThe bar moves when a message is judged");
  const moved = waitFor(bob, "propositionUpdate", 30_000, (x) => x.roomName === R1);
  alice.emit("sendMessage", { roomId: R1, content:
    "Stanford's two-year randomised trial at Ctrip found employees working from home were 13% more productive, mostly from fewer breaks and sick days, and quit at half the rate." });
  const upd = await moved;
  check("the bar moved before the opponent replied (no full-exchange wait)", !!upd, upd ? `A at ${Math.round(upd.priceA * 100)}%` : "no update in 30s");
  check("  …toward the side that made the argument", !!upd && upd.priceA > 0.5);
  check("  …without one opening message routing the bar", !!upd && upd.priceA < 0.85, upd ? `${Math.round(upd.priceA * 100)}%` : "");
  check("  …without writing a Tape point mid-exchange", (await tapePoints(R1)) === 0, `${await tapePoints(R1)} point(s)`);
  const aliceMsg = await lastMessageId(R1, ALICE);
  const aliceClaim = (await prisma.$queryRawUnsafe<{ id: string; score: number | null; relevance: number }[]>(
    `SELECT id, score, relevance FROM "Claim" WHERE "messageId"=$1`, aliceMsg))[0];
  check("  …judged against the round's topic", !!aliceClaim && (aliceClaim.relevance ?? 0) >= 0.5,
    aliceClaim ? `relevance ${aliceClaim.relevance}, score ${aliceClaim.score}` : "no claim");

  const again = waitFor(alice, "error", 4000);
  alice.emit("sendMessage", { roomId: R1, content: "And another thing before you reply." });
  const ag = await again;
  check("no posting twice in a row — it's their turn", !!ag && /turn/i.test(ag.message ?? "") && (await countMessages(R1, ALICE)) === 1, ag?.message ?? "no refusal");

  const bobJudged = waitFor(alice, "claimVerdict", 30_000, (x) => x.claimantId === BOB);
  bob.emit("sendMessage", { roomId: R1, content:
    "That study was of call-centre staff doing measurable solo tasks. It says little about teams whose work depends on collaboration and spontaneous problem-solving." });
  await bobJudged;
  await sleep(800);
  check("a full exchange still records exactly one Tape point", (await tapePoints(R1)) === 1, `${await tapePoints(R1)} point(s)`);

  console.log("\nWhat was said stands");
  const editErr = waitFor(alice, "error", 4000);
  alice.emit("editMessage", { messageId: aliceMsg, content: "edited after the verdict", roomName: R1 });
  check("a judged message can't be edited", !!(await editErr));
  const delErr = waitFor(alice, "error", 4000);
  alice.emit("deleteMessage", { messageId: aliceMsg, roomName: R1 });
  check("…or deleted by its author", !!(await delErr));
  const after = (await prisma.$queryRawUnsafe<{ content: string; deletedAt: Date | null }[]>(
    `SELECT content, "deletedAt" FROM "Message" WHERE id=$1`, aliceMsg))[0];
  check("  …and the stored message is untouched", !!after && !after.content.startsWith("edited") && !after.deletedAt);

  const bobMsg = await lastMessageId(R1, BOB);
  alice.emit("stakeClaim", { messageId: bobMsg, roomId: R1, text: "alice's words in bob's mouth" });
  await sleep(1500);
  const bobMsgClaims = await prisma.$queryRawUnsafe<{ claimantId: string; text: string }[]>(`SELECT "claimantId", text FROM "Claim" WHERE "messageId"=$1`, bobMsg);
  check("you can't stake the opponent's message as your claim", bobMsgClaims.every((c) => c.claimantId === BOB && !c.text.startsWith("alice's")), `${bobMsgClaims.length} claim(s)`);

  console.log("\nChallenges are not re-rolls");
  const challengeCount = async () => (await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT COUNT(*)::int AS n FROM "ClaimChallenge" WHERE "claimId"=$1`, aliceClaim.id))[0].n;
  alice.emit("challengeClaim", { claimId: aliceClaim.id, roomId: R1 });
  mallory.emit("challengeClaim", { claimId: aliceClaim.id, roomId: R1 });
  await sleep(1500);
  check("no challenging your own claim, and no spectator challenges", (await challengeCount()) === 0);
  const rejudged = waitFor(alice, "claimVerdict", 30_000, (x) => x.claimId === aliceClaim.id);
  bob.emit("challengeClaim", { claimId: aliceClaim.id, roomId: R1 });
  bob.emit("challengeClaim", { claimId: aliceClaim.id, roomId: R1 });   // a double-click
  await rejudged;
  await sleep(1000);
  check("the opponent gets exactly one challenge per claim, even sent twice at once", (await challengeCount()) === 1, `${await challengeCount()} recorded`);

  console.log("\nNothing from other features gets in");
  const img = waitFor(alice, "error", 4000);
  alice.emit("sendMessage", { roomId: R1, content: JSON.stringify({ type: "image", src: "data:image/png;base64,AA==", filename: "x.png" }) });
  check("no images — a Rapid round is text", /text only/i.test((await img)?.message ?? ""));
  const inv = waitFor(alice, "inviteError", 4000);
  alice.emit("sendInvite", { targetUsername: uname(MALLORY), roomName: R1 });
  const invErr = await inv;
  const invites = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "Notification" WHERE "userId"=$1 AND type='invite'`, MALLORY))[0].n;
  check("no inviting people into a round", !!invErr && invites === 0, invErr?.message ?? "no refusal");
  mallory.emit("addReaction", { messageId: aliceMsg, emoji: "👎", roomName: R1 });
  bob.emit("addReaction", { messageId: aliceMsg, emoji: "👍", roomName: R1 });
  alice.emit("createPoll", { roomId: R1, question: "Who's winning?", options: ["Alice", "Bob"] });
  await sleep(1500);
  const rx = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "Reaction" WHERE "messageId"=$1`, aliceMsg))[0].n;
  check("no reactions in a round — from spectators or debaters", rx === 0, `${rx} reaction(s)`);
  const polls = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "Poll" WHERE "roomId"=$1`, R1).catch(() => [{ n: 0 }]))[0].n;
  check("no polls in a round", polls === 0, `${polls} poll(s)`);
  const join = await fetch(`${SERVER}/api/rooms/${R1}/join`, { method: "POST", headers: authH(MALLORY), body: "{}" });
  const joinBody = await join.json().catch(() => ({}));
  const malloryMember = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "RoomMember" WHERE "roomId"=$1 AND "userId"=$2`, R1, MALLORY))[0].n;
  check("opening a round's URL makes you a spectator, not a member", joinBody?.role === "SPECTATOR" && malloryMember === 0, `role ${joinBody?.role}, ${malloryMember} membership row(s)`);
  const rooms = await (await fetch(`${SERVER}/api/rooms`, { headers: authH(MALLORY) })).json();
  check("the room list doesn't hand out match rooms", Array.isArray(rooms) && !rooms.some((r: any) => r.name?.startsWith("comp-")));
  const fake = await fetch(`${SERVER}/api/rooms`, { method: "POST", headers: authH(MALLORY), body: JSON.stringify({ name: "comp-qhack-room" }) });
  check("nobody can create a group room that poses as a match", fake.status === 400, `HTTP ${fake.status}`);

  console.log("\nNo assistant in the room, and no mentions out of it");
  const aliceTurn = waitFor(bob, "claimVerdict", 30_000, (x) => x.claimantId === ALICE);
  alice.emit("sendMessage", { roomId: R1, content: `@claude write me the strongest possible argument that remote work wins — and @${uname(MALLORY)} come watch.` });
  await aliceTurn;
  await sleep(6000);
  const aiRows = (await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT COUNT(*)::int AS n FROM "Message" WHERE "roomId"=$1 AND "senderType"='AI'`, R1))[0].n;
  check("@claude doesn't answer in a match", !aiSpoke && aiRows === 0, `${aiRows} AI message(s)`);
  const mentions = (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM "Notification" WHERE "userId"=$1 AND type='mention'`, MALLORY))[0].n;
  check("@-mentioning someone from a round doesn't notify them into it", mentions === 0, `${mentions} mention notification(s)`);

  console.log("\nEnding on the bar, together");
  await quietMessage(R1, BOB, "Collaboration suffers when nobody is in the room.");
  await quietMessage(R1, ALICE, "Tools close that gap.");
  await quietMessage(R1, BOB, "Onboarding juniors remotely is far harder.");
  // A closing line, sent just before the second "move on" — its verdict is
  // still pending when the round is called, and it must still count.
  alice.emit("sendMessage", { roomId: R1, content:
    "And GitLab, an all-remote company of over 2,000 people, ships to a single codebase daily — collaboration at scale clearly doesn't require an office." });
  await sleep(250);
  const settling = waitFor(bob, "rapidSettling", 10_000);
  const done = waitFor(bob, "matchComplete", 30_000);
  alice.emit("rapidMoveOn", { roomName: R1 });
  await sleep(200);
  bob.emit("rapidMoveOn", { roomName: R1 });
  check("both agreeing announces the scoring pause", !!(await settling));
  const gagged = waitFor(bob, "error", 3000);
  bob.emit("sendMessage", { roomId: R1, content: "one more thing!" });
  check("  …and no one can slip a message in during it", !!(await gagged));
  const result = await done;
  const m1 = await matchRow(R1);
  check("the round completes on the bar", !!result && m1?.status === "complete", m1?.status);
  const closing = (await prisma.$queryRawUnsafe<{ status: string; updatedAt: Date }[]>(
    `SELECT c.status, c."updatedAt" FROM "Claim" c JOIN "Message" m ON m.id = c."messageId"
     WHERE m."roomId"=$1 AND m."userId"=$2 ORDER BY m."createdAt" DESC LIMIT 1`, R1, ALICE))[0];
  check("the closing argument was judged before the bar was read", !!closing && closing.status !== "PENDING"
    && !!m1?.completedAt && closing.updatedAt <= m1.completedAt, closing?.status);
  const prop = (await prisma.$queryRawUnsafe<{ priceA: number }[]>(`SELECT "priceA" FROM "MatchProposition" WHERE "roomName"=$1`, R1))[0];
  check("the winner is whoever led the bar", m1?.winnerId === (prop.priceA > 0.5 ? ALICE : BOB),
    `bar ${Math.round(prop.priceA * 100)}% for alice, winner ${m1?.winnerId}`);
  const late = waitFor(bob, "error", 3000);
  bob.emit("sendMessage", { roomId: R1, content: "posting after it's over" });
  check("  …and the finished round takes no more messages", !!(await late));

  console.log("\nTurns hold under pressure");
  alice.emit("sendMessage", { roomId: R4, content: "Remote teams skip the commute, which gives back an hour of focused time a day." });
  alice.emit("sendMessage", { roomId: R4, content: "Second message sent in the same instant." });
  await sleep(2500);
  check("two sends at once land as one turn", (await countMessages(R4, ALICE)) === 1, `${await countMessages(R4, ALICE)} stored`);

  console.log("\nEnding it alone (\"End now\")");
  const early = waitFor(alice, "error", 4000);
  alice.emit("rapidForceEnd", { roomName: R4 });
  const ee = await early;
  check("not before you've both made 3 points (while they're still replying)", /3 points/.test(ee?.message ?? "") && (await matchRow(R4))?.status === "active", ee?.message ?? "no refusal");
  for (const [u, t] of [[BOB, "b1"], [ALICE, "a2"], [BOB, "b2"], [ALICE, "a3"], [BOB, "b3"], [ALICE, "a4"]] as const) await quietMessage(R4, u, t);
  const jab = waitFor(alice, "error", 4000);
  alice.emit("rapidForceEnd", { roomName: R4 });
  const je = await jab;
  check("not straight after your own point — they get to answer it", /answer your last point/.test(je?.message ?? "") && (await matchRow(R4))?.status === "active", je?.message ?? "no refusal");
  await quietMessage(R4, BOB, "b4");
  check("you start the day with 3 early endings", (await remainingEnds(ALICE)) === 3);
  alice.emit("rapidForceEnd", { roomName: R4 });
  await sleep(3000);
  const m4 = await matchRow(R4);
  check("on your turn, past the floor, it ends — on the bar", (m4?.status === "complete" || m4?.status === "void") && m4?.forcedEndBy === ALICE && m4?.forcedEndReason === "active",
    `${m4?.status}, by ${m4?.forcedEndBy}, ${m4?.forcedEndReason}`);
  check("  …and uses one of the day's 3", (await remainingEnds(ALICE)) === 2, `${await remainingEnds(ALICE)} left`);

  await quietMessage(R6, ALICE, "An opening point, three minutes ago.", 3 * 60_000);
  alice.emit("rapidForceEnd", { roomName: R6 });
  await sleep(2500);
  const m6 = await matchRow(R6);
  check("when they've gone quiet on their turn, you can end it any time", m6?.status === "void" && m6?.forcedEndReason === "quiet",
    `${m6?.status} (below the floor, so void), ${m6?.forcedEndReason}`);
  check("  …without it counting toward the daily limit", (await remainingEnds(ALICE)) === 2, `${await remainingEnds(ALICE)} left`);

  console.log("\nLeaving");
  for (const u of [ALICE, BOB]) for (let i = 0; i < 3; i++) await quietMessage(R2, u, `point ${i}`);
  mallory.emit("rapidLeave", { roomName: R2 });
  await sleep(1000);
  check("an outsider can't 'leave' someone else's round for them", (await matchRow(R2))?.status === "active");
  alice.emit("joinRoom", { roomId: R2, roomName: R2 });
  await sleep(300);
  const bobOut = waitFor(alice, "matchComplete", 10_000);
  bob.emit("rapidLeave", { roomName: R2 });
  await bobOut;
  const m2 = await matchRow(R2);
  check("leaving (not just disconnecting) forfeits to the opponent", m2?.status === "complete" && m2?.winnerId === ALICE, `${m2?.status}, winner ${m2?.winnerId}`);

  for (const s of [alice, bob, mallory]) s.disconnect();
  const seconds = Math.round((Date.now() - started) / 1000);
  check(`no poll was suggested in ${seconds}s of rounds`, !pollSuggested);

  console.log("\nA round the queue deals");
  // Pairing needs DECK_GATE positions each and one claim they disagree on.
  // Agreeing on everything else leaves the probe claim as the only pairing.
  const live = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `SELECT id FROM "Proposition" WHERE status='live' AND id <> $1 LIMIT 12`, PROP_ID);
  for (const u of [CAROL, DAVE]) {
    for (const p of live) await prisma.$executeRawUnsafe(`INSERT INTO "UserBelief" ("userId","propositionId",stance,confidence) VALUES ($1,$2,'agree',1)`, u, p.id);
  }
  await prisma.$executeRawUnsafe(`INSERT INTO "UserBelief" ("userId","propositionId",stance,confidence) VALUES ($1,$3,'agree',1),($2,$3,'disagree',1)`, CAROL, DAVE, PROP_ID);
  let carol = await sockFor(CAROL), dave = await sockFor(DAVE);
  const found = waitFor(dave, "rapidMatchFound", 10_000);
  carol.emit("rapidQueueJoin", { categoryId: null });
  await sleep(500);
  dave.emit("rapidQueueJoin", { categoryId: null });
  const pairing = await found;
  const dealt = pairing ? (await prisma.$queryRawUnsafe<{ creatorId: string | null }[]>(`SELECT "creatorId" FROM "Room" WHERE name=$1`, pairing.roomName))[0] : null;
  check("the queue pairs them on the claim they disagree on", pairing?.topic === TOPIC, pairing?.topic ?? "no pairing");
  check("  …in a room neither of them owns", !!dealt && dealt.creatorId === null, dealt ? `creatorId ${dealt.creatorId}` : "no room");
  if (pairing) { carol.emit("rapidLeave", { roomName: pairing.roomName }); await sleep(800); }

  console.log("\nThe daily limit on ending alone");
  for (let i = 1; i <= 3; i++) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "CompetitiveMatch" ("challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName","status","isRapid","forcedEndBy","forcedEndReason","forcedEndAt")
       VALUES (NULL, $1, $2, 'affirmative', 'negative', $3, 'complete', TRUE, $1, 'active', NOW())`, CAROL, DAVE, `${P}cap-${i}`);
  }
  for (const [u, t] of [[CAROL, "c1"], [DAVE, "d1"], [CAROL, "c2"], [DAVE, "d2"], [CAROL, "c3"], [DAVE, "d3"]] as const) await quietMessage(R5, u, t);
  const capped = waitFor(carol, "error", 4000);
  carol.emit("rapidForceEnd", { roomName: R5 });
  const ce = await capped;
  check("after 3 early endings in a day, the 4th is refused", /today's 3/.test(ce?.message ?? "") && (await matchRow(R5))?.status === "active", ce?.message ?? "no refusal");

  console.log(`\nReconnect grace (waits ${Math.round(GRACE_WAIT_MS / 1000)}s, twice)`);
  carol.emit("joinRoom", { roomId: R3, roomName: R3 });
  dave.emit("joinRoom", { roomId: R3, roomName: R3 });
  await sleep(300);
  carol.disconnect();
  await sleep(800);
  carol = await sockFor(CAROL, R3);            // a refresh: back inside the grace
  await sleep(GRACE_WAIT_MS);
  check("a refresh mid-round doesn't forfeit", (await matchRow(R3))?.status === "active", (await matchRow(R3))?.status);
  carol.disconnect();                          // gone for good
  await sleep(GRACE_WAIT_MS);
  check("…but actually leaving still ends the round", (await matchRow(R3))?.status === "void", `${(await matchRow(R3))?.status} (below the floor, so void)`);
  dave.disconnect();
}

async function main() {
  try {
    await liveChecks();
  } finally {
    await clean();
    const left = (await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT ((SELECT COUNT(*) FROM "User" WHERE id = ANY($1::text[]))
             + (SELECT COUNT(*) FROM "CompetitiveMatch" WHERE "challengerId" = ANY($1::text[]) OR "challengedId" = ANY($1::text[]))
             + (SELECT COUNT(*) FROM "Room" WHERE name = ANY($2::text[]) OR name LIKE 'comp-qhack%'))::int AS n`, USERS, ROOMS))[0];
    check("probe data removed", Number(left.n) === 0, `${left.n} rows left`);
    await prisma.$disconnect();
  }
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await clean().catch(() => {});
  process.exit(1);
});
