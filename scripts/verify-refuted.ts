// Can a refutation ever help the player refuted?
//
//   1. The formula: REFUTED scores 0 whatever the other dimensions say;
//      SUPPORTED and CONTESTED are unchanged.
//   2. Live, through the real evaluator (one Haiku call): in a Rapid round, a
//      player with one good scored claim posts a blatantly false one. It comes
//      back REFUTED with score 0, its dimensions still stored, and the bar
//      moves AWAY from them — never toward.
//
// Needs the server running, Postgres up and ANTHROPIC_API_KEY.
//
//   npm run refuted:verify

import { PrismaClient } from "@prisma/client";
import { computeClaimScore, REFUTED_SCORE_CAP } from "../services/claimEvaluator";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encode } = require("../client/node_modules/next-auth/jwt");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: connect } = require("../client/node_modules/socket.io-client");

const SERVER = process.env.SERVER_URL ?? "http://localhost:3001";
const A = "ref-probe-a", B = "ref-probe-b", ROOM = "comp-qrefprb-x";
const prisma = new PrismaClient();
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const priceA = async () => Number((await prisma.$queryRawUnsafe<{ priceA: number }[]>(`SELECT "priceA" FROM "MatchProposition" WHERE "roomName" = $1`, ROOM))[0]?.priceA);

async function clean() {
  for (const t of ["Claim", "Message", "RoomMember"]) await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "roomId" = $1`, ROOM).catch(() => {});
  for (const t of ["CompetitiveMatch", "MatchProposition", "MatchPropositionPoint"]) await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "roomName" = $1`, ROOM).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "Room" WHERE id = $1`, ROOM).catch(() => {});
  await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1::text[])`, [A, B]).catch(() => {});
}

async function main() {
  console.log("\nThe formula");
  check("REFUTED scores the cap (0), even with perfect dimensions", computeClaimScore("REFUTED", 10, 10, 10, 10) === REFUTED_SCORE_CAP && REFUTED_SCORE_CAP === 0, String(computeClaimScore("REFUTED", 10, 10, 10, 10)));
  check("SUPPORTED is unchanged (perfect = 100)", computeClaimScore("SUPPORTED", 10, 10, 10, 10) === 100);
  check("CONTESTED is unchanged (perfect = 82.5)", computeClaimScore("CONTESTED", 10, 10, 10, 10) === 82.5);

  console.log("\nLive, through the evaluator");
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET not set");
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY not set");
  await clean();
  for (const u of [A, B]) await prisma.$executeRawUnsafe(`INSERT INTO "User" (id, username, email, password, "emailVerified") VALUES ($1,$2,$3,'x',NOW())`, u, u.replace(/-/g, "_"), `${u}@probe.local`);
  await prisma.$executeRawUnsafe(`INSERT INTO "Room" (id, name, "isPrivate", "matchConfig") VALUES ($1,$1,false,$2)`, ROOM,
    JSON.stringify({ isCompetitive: true, isRapid: true, challengerId: A, challengedId: B, challengerStance: "affirmative", challengedStance: "negative", topic: "Cities should ban cars from their centres.", type: "manual" }));
  for (const u of [A, B]) await prisma.$executeRawUnsafe(`INSERT INTO "RoomMember" (id,"userId","roomId") VALUES ($1,$2,$3)`, `${ROOM}-${u}`, u, ROOM);
  await prisma.$executeRawUnsafe(`INSERT INTO "CompetitiveMatch" ("challengeId","challengerId","challengedId","challengerStance","challengedStance","roomName",status,"challengerEloBefore","challengedEloBefore","isRapid") VALUES (NULL,$1,$2,'affirmative','negative',$3,'active',1200,1200,TRUE)`, A, B, ROOM);
  await prisma.$executeRawUnsafe(`INSERT INTO "MatchProposition" (id,"roomName","matchType","sideA","sideB","labelA","labelB","priceA",status) VALUES ($1,$1,'1v1',$2,$3,'a','b',0.5,'open')`, ROOM, JSON.stringify([A]), JSON.stringify([B]));
  // A opened (scored 60); B answered well (scored 70); A replied (scored 60). B's turn.
  const seed: [string, number][] = [[A, 60], [B, 70], [A, 60]];
  for (let i = 0; i < seed.length; i++) {
    const [who, score] = seed[i];
    const id = `${ROOM}-m${i}`;
    await prisma.$executeRawUnsafe(`INSERT INTO "Message" (id, content, "senderType", "roomId", "userId", "createdAt") VALUES ($1,'A point.','HUMAN',$2,$3, NOW() - ($4::int * INTERVAL '1 second'))`, id, ROOM, who, 60 - i * 10);
    await prisma.$executeRawUnsafe(`INSERT INTO "Claim" (id,"messageId","roomId","claimantId",text,status,score,"updatedAt") VALUES ($1,$2,$3,$4,'A point.','CONTESTED'::"ClaimStatus",$5,NOW())`, `${id}-c`, id, ROOM, who, score);
  }
  // Bring the bar in line with those scores before B speaks.
  const before = await (async () => {
    // B ahead on average (70 vs 60): the bar is below 50% for A. Same model as
    // recomputePropositionBar (Rapid prior 150, sharpened ^2.5).
    const strengthA = 150 + 60, strengthB = 150 + 70;
    const raw = strengthA / (strengthA + strengthB);
    const sharp = Math.pow(raw, 2.5) / (Math.pow(raw, 2.5) + Math.pow(1 - raw, 2.5));
    await prisma.$executeRawUnsafe(`UPDATE "MatchProposition" SET "priceA" = $2 WHERE "roomName" = $1`, ROOM, sharp);
    return sharp;
  })();

  const token = await encode({ token: { id: B, username: "ref_probe_b", isAdmin: false }, secret, maxAge: 900 });
  const s = connect(SERVER, { auth: { token }, transports: ["websocket"], forceNew: true });
  await new Promise<void>((res, rej) => { s.once("connect", () => res()); s.once("connect_error", rej); });
  s.emit("joinRoom", { roomId: ROOM, roomName: ROOM });
  await new Promise((r) => setTimeout(r, 400));
  const verdictP = new Promise<any>((res) => { const t = setTimeout(() => res(null), 45000); s.on("claimVerdict", (v: any) => { clearTimeout(t); res(v); }); });
  const barP = new Promise<number | null>((res) => { const t = setTimeout(() => res(null), 50000); s.on("propositionUpdate", (x: any) => { if (x.roomName === ROOM) { clearTimeout(t); res(Number(x.priceA)); } }); });
  s.emit("sendMessage", { roomId: ROOM, content: "The Moon is made of cheese, and every city that banned cars saw its population fall by 90% within a week." });
  const v = await verdictP;
  const after = await barP ?? await priceA();
  s.disconnect();
  const [row] = await prisma.$queryRawUnsafe<{ status: string; score: number; evidence: number; logic: number }[]>(
    `SELECT status, score, evidence, logic FROM "Claim" WHERE "roomId" = $1 AND "claimantId" = $2 ORDER BY "createdAt" DESC LIMIT 1`, ROOM, B);
  check("the evaluator refutes it", v?.status === "REFUTED" && row?.status === "REFUTED", `${v?.status}`);
  check("  …and it scores 0", Number(v?.score) === 0 && Number(row?.score) === 0, `live ${v?.score}, stored ${row?.score}`);
  check("  …with its other dimensions still recorded", row?.evidence != null && row?.logic != null, `evidence ${row?.evidence}, logic ${row?.logic}`);
  check("the bar moves away from the refuted player (toward A)", after > before, `${(before * 100).toFixed(1)}% → ${(after * 100).toFixed(1)}% for A`);

  await clean();
  const left = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT ((SELECT COUNT(*) FROM "User" WHERE id = ANY($1::text[])) + (SELECT COUNT(*) FROM "Room" WHERE id = $2))::int AS n`, [A, B], ROOM);
  check("probe data removed", left[0].n === 0, `${left[0].n} left`);
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
}

main()
  .catch(async (e) => { console.error(e); failures++; await clean().catch(() => {}); })
  .finally(async () => { await prisma.$disconnect(); process.exit(failures ? 1 : 0); });
