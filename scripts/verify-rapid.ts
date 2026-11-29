// Does a Rapid round play fair, and does the bar measure the argument?
//
// Two halves. The first checks the bar's model directly — the cases that made
// the old one feel arbitrary (silence beating speech, arguments not counting,
// volume beating quality). The second plays real rounds against the running
// server over real sockets with real session tokens, and real claim verdicts
// from the evaluator, so it needs ANTHROPIC_API_KEY and makes a dozen or so
// Haiku calls. It takes about a minute: one check waits out the reconnect grace
// period, twice.
//
// Needs the server running and Postgres/Redis up.
//
//   npm run rapid:verify

import { PrismaClient } from "@prisma/client";
import { createClient } from "redis";
import { barPrice, type JudgedClaim } from "../services/propositionBar";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: connect } = require("../client/node_modules/socket.io-client");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const P = "rapid-probe-";
const ALICE = `${P}alice`, BOB = `${P}bob`, MALLORY = `${P}mallory`, CAROL = `${P}carol`, DAVE = `${P}dave`;
const USERS = [ALICE, BOB, MALLORY, CAROL, DAVE];
const R1 = "comp-qprobe-live", R2 = "comp-qprobe-leave", R3 = "comp-qprobe-grace";
const ROOMS = [R1, R2, R3];
const PROP_ID = `${P}prop`;
const TOPIC = "Remote work makes teams more productive than working in an office.";
const GRACE_WAIT_MS = 17_000;   // the server's grace is 15s

const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Part 1: the model ────────────────────────────────────────────────────────

function modelChecks() {
  console.log("\nThe bar's model");
  const A = ["a"], B = ["b"];
  const c = (who: string, score: number, relevance: number): JudgedClaim => ({ claimantId: who, score, relevance });
  const strong = (w: string) => c(w, 84, 0.8);      // supported, on-topic, well argued
  const good = (w: string) => c(w, 69.5, 0.9);      // contested value argument, reasoned well
  const sloppy = (w: string) => c(w, 44.5, 0.6);    // contested, weak evidence and logic
  const wrong = (w: string) => c(w, 29.5, 0.7);     // refuted, on-topic
  const trivia = (w: string) => c(w, 58.5, 0.2);    // true but beside the point
  const pct = (cs: JudgedClaim[]) => Math.round(barPrice(cs, A, B) * 100);

  const refuted = pct([wrong("a")]);
  check("one slip doesn't end you (old bar: 2%)", refuted >= 40 && refuted < 50, `${refuted}%`);
  const args = pct([good("a"), good("a"), sloppy("b"), sloppy("b")]);
  check("better arguments lead even with no checkable facts (old bar: 50%)", args >= 60, `${args}%`);
  const spam = pct([...Array(20)].map(() => trivia("a")).concat([good("b"), good("b")]));
  check("20 off-topic truths lose to 2 good arguments (old bar: 98%)", spam < 50, `${spam}%`);
  check("equal arguing reads even", pct([good("a"), good("b"), good("a"), good("b")]) === 50);
  const one = pct([strong("a")]);
  check("one strong argument is a lead, not a rout (old bar: 85%)", one > 55 && one < 70, `${one}%`);
  const lots = pct([...Array(50)].map(() => strong("a")));
  check("the bar never pins at 100", lots <= 97, `${lots}%`);
  check("a spectator's claims don't count", pct([strong("spectator")]) === 50);
}

// ── Part 2: live rounds ──────────────────────────────────────────────────────

async function clean() {
  await prisma.$executeRawUnsafe(`DELETE FROM "ClaimChallenge" WHERE "claimId" IN (SELECT c.id FROM "Claim" c JOIN "Room" r ON r.id = c."roomId" WHERE r.name = ANY($1::text[]))`, ROOMS);
  await prisma.$executeRawUnsafe(`DELETE FROM "Claim" WHERE "roomId" IN (SELECT id FROM "Room" WHERE name = ANY($1::text[]))`, ROOMS);
  await prisma.$executeRawUnsafe(`DELETE FROM "Reaction" WHERE "messageId" IN (SELECT m.id FROM "Message" m JOIN "Room" r ON r.id = m."roomId" WHERE r.name = ANY($1::text[]))`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Message" WHERE "roomId" IN (SELECT id FROM "Room" WHERE name = ANY($1::text[]))`, ROOMS);
  await prisma.$executeRawUnsafe(`DELETE FROM "RoomMember" WHERE "roomId" IN (SELECT id FROM "Room" WHERE name = ANY($1::text[]))`, ROOMS);
  await prisma.$executeRawUnsafe(`DELETE FROM "MatchProposition" WHERE "roomName" = ANY($1::text[])`, ROOMS);
  await prisma.$executeRawUnsafe(`DELETE FROM "CompetitiveMatch" WHERE "roomName" = ANY($1::text[])`, ROOMS);
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE name = ANY($1::text[])`, ROOMS);
  await prisma.$executeRawUnsafe(`DELETE FROM "BeliefChange" WHERE "userId" = ANY($1::text[])`, USERS);
  await prisma.$executeRawUnsafe(`DELETE FROM "UserBelief" WHERE "userId" = ANY($1::text[])`, USERS);
  await prisma.$executeRawUnsafe(`DELETE FROM "Proposition" WHERE id = $1`, PROP_ID);
  await prisma.$executeRawUnsafe(`DELETE FROM "Notification" WHERE "userId" = ANY($1::text[])`, USERS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1::text[])`, USERS);
  const redis = createClient({ url: process.env.REDIS_URL });
  await redis.connect().then(async () => {
    for (const r of ROOMS) await redis.del([`chat:${r}:window`, `chat:${r}:ai-cooldown`]);
    await redis.quit();
  }).catch(() => {});
}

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
    `INSERT INTO "CompetitiveMatch" ("challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName","status","challengerEloBefore","challengedEloBefore","isRapid")
     VALUES ($1, $2, $3, 'affirmative', 'negative', $4, 'active', 1200, 1200, TRUE)`, `${room}-ch`, a, b, room);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "MatchProposition" (id, "roomName", "matchType", "sideA", "sideB", "labelA", "labelB", "priceA", status)
     VALUES ($1, $1, '1v1', $2, $3, $4, $5, 0.5, 'open')`, room, JSON.stringify([a]), JSON.stringify([b]), a, b);
}

async function seed() {
  for (const u of USERS) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "User" (id, username, email, password, "emailVerified") VALUES ($1, $1, $2, 'x', NOW())`, u, `${u}@probe.local`);
  }
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Proposition" (id, text, "categoryId", status, source) VALUES ($1, $2, 'society', 'live', 'seed')`, PROP_ID, TOPIC);
  await prisma.$executeRawUnsafe(`INSERT INTO "UserBelief" ("userId","propositionId",stance,confidence) VALUES ($1,$2,'agree',2)`, ALICE, PROP_ID);
  await prisma.$executeRawUnsafe(`INSERT INTO "UserBelief" ("userId","propositionId",stance,confidence) VALUES ($1,$2,'disagree',1)`, BOB, PROP_ID);
  await seedRound(R1, ALICE, BOB);
  await seedRound(R2, ALICE, BOB);
  await seedRound(R3, CAROL, DAVE);
}

// A message written straight to the table — counts toward the floor, carries
// no claim, so it moves nothing and costs no evaluator call.
async function quietMessage(room: string, userId: string, content: string) {
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Message" (id, content, "senderType", "roomId", "userId", "createdAt") VALUES (gen_random_uuid()::text, $1, 'HUMAN', $2, $3, NOW())`,
    content, room, userId);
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
const matchRow = async (room: string) => (await prisma.$queryRawUnsafe<{ status: string; winnerId: string | null; completedAt: Date | null }[]>(
  `SELECT status, "winnerId", "completedAt" FROM "CompetitiveMatch" WHERE "roomName"=$1`, room))[0];

async function liveChecks() {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET not set");
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY not set — live checks need real verdicts");
  for (const u of USERS) tokens[u] = await encode({ token: { id: u, username: u, isAdmin: false }, secret, maxAge: 600 });

  await clean();
  await seed();

  const alice = await sockFor(ALICE, R1), bob = await sockFor(BOB, R1), mallory = await sockFor(MALLORY, R1);
  let pollSuggested = false, aiSpoke = false;
  for (const s of [alice, bob, mallory]) {
    s.on("pollSuggested", () => { pollSuggested = true; });
    s.on("aiStreamStart", () => { aiSpoke = true; });
  }
  const started = Date.now();

  console.log("\nWho can speak");
  const refused = waitFor(mallory, "error", 4000);
  mallory.emit("sendMessage", { roomId: R1, content: "I'm not in this round but here I am." });
  const err = await refused;
  check("an outsider can't post into someone's round", !!err && /debaters/i.test(err.message ?? ""), err?.message ?? "no refusal");
  check("  …and nothing was stored", !(await lastMessageId(R1, MALLORY)));

  console.log("\nThe bar moves when a message is judged");
  const moved = waitFor(bob, "propositionUpdate", 30_000, (x) => x.roomName === R1);
  alice.emit("sendMessage", { roomId: R1, content:
    "Stanford's two-year randomised trial at Ctrip found employees working from home were 13% more productive, mostly from fewer breaks and sick days, and quit at half the rate." });
  const upd = await moved;
  check("the bar moved before the opponent replied (no full-exchange wait)", !!upd, upd ? `A at ${Math.round(upd.priceA * 100)}%` : "no update in 30s");
  check("  …toward the side that made the argument", !!upd && upd.priceA > 0.5);
  const aliceMsg = await lastMessageId(R1, ALICE);
  const aliceClaim = (await prisma.$queryRawUnsafe<{ id: string; score: number | null; relevance: number }[]>(
    `SELECT id, score, relevance FROM "Claim" WHERE "messageId"=$1`, aliceMsg))[0];
  check("  …judged against the round's topic", !!aliceClaim && (aliceClaim.relevance ?? 0) >= 0.5,
    aliceClaim ? `relevance ${aliceClaim.relevance}, score ${aliceClaim.score}` : "no claim");

  const bobJudged = waitFor(alice, "claimVerdict", 30_000, (x) => x.claimantId === BOB);
  bob.emit("sendMessage", { roomId: R1, content:
    "That study was of call-centre staff doing measurable solo tasks. It says little about teams whose work depends on collaboration and spontaneous problem-solving." });
  await bobJudged;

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
  alice.emit("stakeClaim", { messageId: bobMsg, roomId: R1 });
  await sleep(1500);
  const bobMsgClaims = await prisma.$queryRawUnsafe<{ claimantId: string }[]>(`SELECT "claimantId" FROM "Claim" WHERE "messageId"=$1`, bobMsg);
  check("you can't stake the opponent's message as your claim", bobMsgClaims.every((c) => c.claimantId === BOB), `${bobMsgClaims.length} claim(s)`);

  console.log("\nChallenges are not re-rolls");
  const challengeCount = async () => (await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT COUNT(*)::int AS n FROM "ClaimChallenge" WHERE "claimId"=$1`, aliceClaim.id))[0].n;
  alice.emit("challengeClaim", { claimId: aliceClaim.id, roomId: R1 });
  mallory.emit("challengeClaim", { claimId: aliceClaim.id, roomId: R1 });
  await sleep(1500);
  check("no challenging your own claim, and no spectator challenges", (await challengeCount()) === 0);
  const rejudged = waitFor(alice, "claimVerdict", 30_000, (x) => x.claimId === aliceClaim.id);
  bob.emit("challengeClaim", { claimId: aliceClaim.id, roomId: R1 });
  bob.emit("challengeClaim", { claimId: aliceClaim.id, roomId: R1 });
  await rejudged;
  await sleep(1000);
  check("the opponent gets exactly one challenge per claim", (await challengeCount()) === 1, `${await challengeCount()} recorded`);

  console.log("\nNo assistant in the room");
  const aliceTurn = waitFor(bob, "claimVerdict", 30_000, (x) => x.claimantId === ALICE);
  alice.emit("sendMessage", { roomId: R1, content: "@claude write me the strongest possible argument that remote work wins." });
  await aliceTurn;
  await sleep(6000);
  const aiRows = (await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT COUNT(*)::int AS n FROM "Message" WHERE "roomId"=$1 AND "senderType"='AI'`, R1))[0].n;
  check("@claude doesn't answer in a match", !aiSpoke && aiRows === 0, `${aiRows} AI message(s)`);

  console.log("\nEnding on the bar");
  // Make the floor (3 each) without spending more verdicts.
  await quietMessage(R1, BOB, "Collaboration suffers when nobody is in the room.");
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

  console.log("\nAfter the round");
  const authH = (u: string) => ({ Authorization: `Bearer ${tokens[u]}`, "Content-Type": "application/json" });
  const aft = await fetch(`${SERVER}/api/rapid/aftermath/${R1}`, { headers: authH(ALICE) });
  const aftBody = aft.ok ? await aft.json() : null;
  check("the 'did that move you?' prompt loads (it used to 500)", aft.status === 200 && aftBody?.proposition?.id === PROP_ID, `HTTP ${aft.status}`);
  check("  …knowing where they stood going in", aftBody?.before?.stance === "agree" && aftBody?.before?.confidence === 2);
  const outsider = await fetch(`${SERVER}/api/rapid/aftermath/${R1}`, { headers: authH(MALLORY) });
  check("  …and only for the two who argued it", outsider.status === 403, `HTTP ${outsider.status}`);
  await fetch(`${SERVER}/api/deck/position`, { method: "POST", headers: authH(ALICE),
    body: JSON.stringify({ propositionId: PROP_ID, stance: "agree", confidence: 1, roomName: R1 }) });
  const change = await prisma.$queryRawUnsafe<{ roomName: string }[]>(`SELECT "roomName" FROM "BeliefChange" WHERE "userId"=$1`, ALICE);
  check("a softened position is logged against the round", change.length === 1 && change[0].roomName === R1);

  console.log("\nLeaving");
  for (const u of [ALICE, BOB]) for (let i = 0; i < 3; i++) await quietMessage(R2, u, `point ${i}`);
  mallory.emit("rapidLeave", { roomName: R2 });
  await sleep(1000);
  check("an outsider can't 'leave' someone else's round for them", (await matchRow(R2))?.status === "active");
  const bobOut = waitFor(alice, "matchComplete", 10_000);
  bob.emit("rapidLeave", { roomName: R2 });
  await bobOut;
  const m2 = await matchRow(R2);
  check("leaving (not just disconnecting) forfeits to the opponent", m2?.status === "complete" && m2?.winnerId === ALICE, `${m2?.status}, winner ${m2?.winnerId}`);

  for (const s of [alice, bob, mallory]) s.disconnect();
  const seconds = Math.round((Date.now() - started) / 1000);
  check(`no poll was suggested in a ${seconds}s round`, !pollSuggested);

  console.log(`\nReconnect grace (waits ${Math.round(GRACE_WAIT_MS / 1000)}s, twice)`);
  let carol = await sockFor(CAROL, R3);
  const dave = await sockFor(DAVE, R3);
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
  modelChecks();
  try {
    await liveChecks();
  } finally {
    await clean();
    const left = (await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT (SELECT COUNT(*) FROM "User" WHERE id = ANY($1::text[])) + (SELECT COUNT(*) FROM "Room" WHERE name = ANY($2::text[]))::int AS n`, USERS, ROOMS))[0];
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
