// Are a Rapid round's named moments worked out right when it settles?
//
// Plays seeded rounds to their end the real way — both debaters move on, so
// the server settles on the bar — and reads back what it decided:
//   - a round won from 25% down, taking the lead on the last exchange, by the
//     lower-rated player, with every claim supported → Comeback, Clutch,
//     Upset, Flawless (in that order)
//   - a one-sided round → Landslide only
//   - a forfeit → nothing (walking out isn't a comeback)
// and that the moments reach the room live (matchComplete) and the tape.
//
// No AI calls: claims are seeded already scored, and nothing is pending.
//
//   npm run moments:verify

import { PrismaClient } from "@prisma/client";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: connect } = require("../client/node_modules/socket.io-client");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const P = "mom-probe-";
const A = `${P}a`, B = `${P}b`;
const USERS = [A, B];
const R1 = "comp-qmomprb-come", R2 = "comp-qmomprb-land", R3 = "comp-qmomprb-quit";
const ROOMS = [R1, R2, R3];

const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokens: Record<string, string> = {};

async function clean() {
  for (const t of ["Claim", "Message", "RoomMember"]) await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "roomId" = ANY($1::text[])`, ROOMS).catch(() => {});
  for (const t of ["CompetitiveMatch", "MatchProposition", "MatchPropositionPoint", "UserBelief"]) {
    await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "roomName" = ANY($1::text[])`, ROOMS).catch(() => {});
  }
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE id = ANY($1::text[])`, ROOMS).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1::text[])`, USERS).catch(() => {});
}

// A live Rapid round, A arguing FOR. `tape` is side A's share at each exchange;
// claims are three each, already scored.
async function round(room: string, opts: { eloA: number; eloB: number; tape: number[]; scoreA: number; scoreB: number; statusA: string; statusB: string }) {
  const cfg = JSON.stringify({ isCompetitive: true, isRapid: true, challengerId: A, challengedId: B, challengerStance: "affirmative", challengedStance: "negative", topic: "Probe topic", type: "manual" });
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate", "matchConfig") VALUES ($1, $1, false, $2)`, room, cfg);
  for (const u of USERS) await prisma.$executeRawUnsafe(`INSERT INTO "RoomMember" (id, "userId", "roomId") VALUES ($1,$2,$3)`, `${room}-${u}`, u, room);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CompetitiveMatch" ("challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName",status,"challengerEloBefore","challengedEloBefore","isRapid")
     VALUES (NULL,$1,$2,'affirmative','negative',$3,'active',$4,$5,TRUE)`, A, B, room, opts.eloA, opts.eloB);
  await prisma.$executeRawUnsafe(
    `INSERT INTO "MatchProposition" (id,"roomName","matchType","sideA","sideB","labelA","labelB","priceA",status) VALUES ($1,$1,'1v1',$2,$3,'a','b',$4,'open')`,
    room, JSON.stringify([A]), JSON.stringify([B]), opts.tape[opts.tape.length - 1]);
  for (let i = 0; i < opts.tape.length; i++) {
    await prisma.$executeRawUnsafe(`INSERT INTO "MatchPropositionPoint" ("roomName", exchange, "priceA") VALUES ($1,$2,$3)`, room, i + 1, opts.tape[i]);
  }
  for (let i = 0; i < 6; i++) {
    const who = i % 2 === 0 ? A : B;
    const id = `${room}-m${i}`;
    await prisma.$executeRawUnsafe(`INSERT INTO "Message" (id, content, "senderType", "roomId", "userId", "createdAt") VALUES ($1,'A point.','HUMAN',$2,$3, NOW() - ($4::int * INTERVAL '1 second'))`, id, room, who, 60 - i * 5);
    await prisma.$executeRawUnsafe(`INSERT INTO "Claim" (id, "messageId", "roomId", "claimantId", text, status, score, "updatedAt") VALUES ($1,$2,$3,$4,'A point.',$5::"ClaimStatus",$6,NOW())`,
      `${id}-c`, id, room, who, who === A ? opts.statusA : opts.statusB, who === A ? opts.scoreA : opts.scoreB);
  }
}

async function sock(u: string, room: string): Promise<any> {
  const s = connect(SERVER, { auth: { token: tokens[u] }, transports: ["websocket"], forceNew: true });
  await new Promise<void>((res, rej) => { s.once("connect", () => res()); s.once("connect_error", rej); });
  s.emit("joinRoom", { roomId: room, roomName: room });
  await sleep(300);
  return s;
}
const momentsOf = async (room: string) => {
  const [m] = await prisma.$queryRawUnsafe<{ moments: string | null; winnerId: string | null; status: string }[]>(`SELECT moments, "winnerId", status FROM "CompetitiveMatch" WHERE "roomName" = $1`, room);
  return { ...m, list: m?.moments ? (JSON.parse(m.moments) as { key: string; title: string }[]) : [] };
};

async function settle(room: string): Promise<any> {
  const a = await sock(A, room), b = await sock(B, room);
  const done = new Promise<any>((res) => { const t = setTimeout(() => res(null), 15000); a.once("matchComplete", (x: any) => { clearTimeout(t); res(x); }); });
  a.emit("rapidMoveOn", { roomName: room });
  await sleep(200);
  b.emit("rapidMoveOn", { roomName: room });
  const payload = await done;
  a.disconnect(); b.disconnect();
  return payload;
}

async function main() {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET not set");
  for (const u of USERS) tokens[u] = await encode({ token: { id: u, username: u.replace(/-/g, "_"), isAdmin: false }, secret, maxAge: 900 });
  await clean();
  for (const u of USERS) await prisma.$executeRawUnsafe(`INSERT INTO "User" (id, username, email, password, "emailVerified") VALUES ($1,$2,$3,'x',NOW())`, u, u.replace(/-/g, "_"), `${u}@probe.local`);

  console.log("\nA comeback");
  // A: down to 25%, still behind going into the last exchange, ahead after it.
  // Rated 150 below B. Every claim supported, and better (90 vs 50).
  await round(R1, { eloA: 1100, eloB: 1250, tape: [0.42, 0.25, 0.44, 0.58], scoreA: 90, scoreB: 50, statusA: "SUPPORTED", statusB: "CONTESTED" });
  const live = await settle(R1);
  const m1 = await momentsOf(R1);
  const keys1 = m1.list.map((m) => m.key);
  check("the round settles on the bar, for A", m1.status === "complete" && m1.winnerId === A, `${m1.status}, winner=${m1.winnerId}`);
  check("Comeback, Clutch, Upset, Flawless — in that order", JSON.stringify(keys1) === JSON.stringify(["comeback", "clutch", "upset", "flawless"]), JSON.stringify(keys1));
  check("  …Comeback names the low point", m1.list[0]?.title === "Comeback from 25%", m1.list[0]?.title);
  check("  …and no Landslide alongside a comeback", !keys1.includes("landslide"));
  check("the room gets them live with the result", JSON.stringify((live?.moments ?? []).map((m: any) => m.key)) === JSON.stringify(keys1), JSON.stringify(live?.moments?.map((m: any) => m.key)));
  const tape: any = await (await fetch(`${SERVER}/api/match/${R1}/tape`, { headers: { Authorization: `Bearer ${tokens[B]}` } })).json();
  check("the tape carries them", (tape?.match?.moments ?? []).length === keys1.length, `${(tape?.match?.moments ?? []).length} on the tape`);

  console.log("\nA rout");
  // B ahead throughout, far ahead at the end; nothing flawless (contested), no rating gap.
  await round(R2, { eloA: 1200, eloB: 1200, tape: [0.4, 0.32, 0.27], scoreA: 5, scoreB: 95, statusA: "REFUTED", statusB: "CONTESTED" });
  await settle(R2);
  const m2 = await momentsOf(R2);
  check("a one-sided round is a Landslide, and only that", m2.winnerId === B && JSON.stringify(m2.list.map((m) => m.key)) === JSON.stringify(["landslide"]), `${m2.winnerId} ${JSON.stringify(m2.list.map((m) => m.title))}`);

  console.log("\nA walkout");
  await round(R3, { eloA: 1100, eloB: 1250, tape: [0.3, 0.2], scoreA: 90, scoreB: 50, statusA: "SUPPORTED", statusB: "CONTESTED" });
  const b = await sock(B, R3);
  b.emit("rapidLeave", { roomName: R3 });
  await sleep(2500);
  b.disconnect();
  const m3 = await momentsOf(R3);
  check("a forfeit has no moments", m3.status === "complete" && m3.winnerId === A && m3.list.length === 0, `${m3.status}, winner=${m3.winnerId}, ${m3.list.length} moments`);

  await clean();
  const left = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT ((SELECT COUNT(*) FROM "User" WHERE id = ANY($1::text[])) + (SELECT COUNT(*) FROM "CompetitiveMatch" WHERE "roomName" = ANY($2::text[])))::int AS n`, USERS, ROOMS);
  check("probe data removed", left[0].n === 0, `${left[0].n} left`);
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
}

main()
  .catch(async (e) => { console.error(e); failures++; await clean().catch(() => {}); })
  .finally(async () => { await prisma.$disconnect(); process.exit(failures ? 1 : 0); });
